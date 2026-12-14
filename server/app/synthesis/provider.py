from __future__ import annotations

import asyncio
import base64
import io
import logging
import wave
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import httpx
import numpy as np

from app.chunking.estimate import estimated_speech_seconds
from app.jobs.models import ChunkRecord
from app.synthesis.catalog import ModelDefinition, require_model
from app.telemetry.memory import MemoryStats, system_memory_stats
from app.voices.prompt import VoicePrompt

logger = logging.getLogger(__name__)

# Qwen3-TTS streams a codec checkpoint called "12Hz", but its frame is 80 ms
# (1920 samples at 24 kHz), i.e. 12.5 frames per second. Measured against
# audio.cpp: a request capped at `max_tokens=N` comes back at exactly N-1 frames
# (51.12 s for 640), and the POC's 655.28 s runaway ceiling was 8192 frames, the
# checkpoint's own default cap. Using 12 here makes every capped take look ~4%
# short of its budget, which is why budget hits were invisible.
CODEC_TOKENS_PER_SECOND = 12.5
# A repair may extend a clipped take, but a retry that talks for far longer than
# the text can possibly take is a degenerate sample (no end token), not a slow
# reading. The POC measured runaways at many times the expected duration.
MAX_REPAIR_DURATION_RATIO = 2.5
MIN_SYNTHESIS_TOKENS = 600
MAX_SYNTHESIS_TOKENS = 2048
DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024
REFERENCE_CACHE_MAX_ENTRIES = 8


class SynthesisTimeoutError(RuntimeError):
    """The result is ambiguous: the upstream request may still be running."""


class SynthesisUnavailableError(RuntimeError):
    """The inference service cannot safely accept another request yet."""


class SynthesisRequestError(RuntimeError):
    """The request is invalid and retrying it unchanged cannot help."""


class SynthesisBadAudioError(RuntimeError):
    """The inference service returned an unusable or implausible WAV."""


@dataclass(slots=True)
class RawSynthesisResult:
    wav_bytes: bytes
    truncated: bool = False
    audio_seconds: float | None = None
    remote_rtf: float | None = None


class SynthesisProvider(Protocol):
    def validate_environment(self) -> None: ...
    async def reset(self) -> None: ...
    async def load_model(self, model_id: str) -> None: ...
    async def synthesize_batch(
        self, model_id: str, chunks: list[ChunkRecord], prompts: list[VoicePrompt]
    ) -> list[RawSynthesisResult]: ...
    async def memory_stats(self) -> MemoryStats: ...
    async def aclose(self) -> None: ...


def generation_budget(
    text: str,
    *,
    estimated_chars_per_second: float,
    headroom: float,
) -> int:
    expected_seconds = estimated_speech_seconds(
        len(text), chars_per_second=estimated_chars_per_second
    )
    estimate = int(expected_seconds * CODEC_TOKENS_PER_SECOND * headroom)
    return max(MIN_SYNTHESIS_TOKENS, min(MAX_SYNTHESIS_TOKENS, estimate))


def hit_token_budget(duration_seconds: float, budget: int) -> bool:
    """Whether generation stopped at `budget` instead of emitting an end token.

    audio.cpp reports neither truncation nor degeneration, so the only observable
    signature is audio length: a take that used the whole budget comes back one
    frame short of it. The two-frame allowance absorbs that trailer frame and
    keeps a take that stopped just before the limit from being repaired for no
    reason.
    """
    return round(duration_seconds * CODEC_TOKENS_PER_SECOND) >= budget - 2


def _language_code(language: str) -> str:
    aliases = {
        "chinese": "zh",
        "english": "en",
        "japanese": "ja",
        "korean": "ko",
        "german": "de",
        "french": "fr",
        "russian": "ru",
        "portuguese": "pt",
        "spanish": "es",
        "italian": "it",
    }
    normalized = language.strip().lower()
    if len(normalized) == 2:
        return normalized
    try:
        return aliases[normalized]
    except KeyError as exc:
        raise SynthesisRequestError(f"Unsupported synthesis language: {language}") from exc


@dataclass(frozen=True, slots=True)
class WavInfo:
    duration_seconds: float
    sample_rate: int
    channels: int


def validate_wav_bytes(data: bytes) -> WavInfo:
    if not data:
        raise SynthesisBadAudioError("Inference returned an empty audio response")
    try:
        with wave.open(io.BytesIO(data), "rb") as wav_file:
            channels = wav_file.getnchannels()
            sample_rate = wav_file.getframerate()
            frames = wav_file.getnframes()
            sample_width = wav_file.getsampwidth()
            compression = wav_file.getcomptype()
    except (EOFError, wave.Error) as exc:
        raise SynthesisBadAudioError("Inference returned an invalid WAV response") from exc
    if compression != "NONE" or sample_width not in {1, 2, 3, 4}:
        raise SynthesisBadAudioError("Inference returned a WAV format that is not PCM")
    if channels not in {1, 2} or not 8_000 <= sample_rate <= 96_000 or frames <= 0:
        raise SynthesisBadAudioError("Inference returned WAV metadata outside supported bounds")
    return WavInfo(frames / sample_rate, sample_rate, channels)


class AudioCppProvider:
    """Small async adapter around audio.cpp's OpenAI-compatible speech API.

    Readflow dispatches exactly one chunk at a time. audio.cpp owns model loading,
    CUDA memory, and idle eviction; this class never imports torch and never
    presents remote GPU state as local state.
    """

    def __init__(
        self,
        *,
        base_url: str,
        estimated_chars_per_second: float = 18.0,
        synthesis_token_headroom: float = 1.4,
        reference_max_bytes: int = 5 * 1024 * 1024,
        max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._estimated_chars_per_second = estimated_chars_per_second
        self._synthesis_token_headroom = synthesis_token_headroom
        self._reference_max_bytes = reference_max_bytes
        self._max_response_bytes = max_response_bytes
        self._client = client
        self._owns_client = client is None
        self._reference_cache: OrderedDict[tuple[str, str], str] = OrderedDict()

    def validate_environment(self) -> None:
        if not self._base_url.startswith(("http://", "https://")):
            raise RuntimeError("READFLOW_AUDIO_CPP_URL must be an http:// or https:// URL")

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                base_url=self._base_url,
                timeout=httpx.Timeout(connect=5.0, read=None, write=30.0, pool=5.0),
                limits=httpx.Limits(max_connections=2, max_keepalive_connections=1),
            )
            self._owns_client = True
        return self._client

    async def reset(self) -> None:
        # Closing our connection is the only safe local reset. It deliberately
        # does not claim to cancel an ambiguous request still running upstream.
        if self._client is not None and self._owns_client:
            await self._client.aclose()
            self._client = None
        self._reference_cache.clear()

    async def aclose(self) -> None:
        if self._client is not None and self._owns_client:
            await self._client.aclose()
            self._client = None
        self._reference_cache.clear()

    async def load_model(self, model_id: str) -> None:
        # Lazy loading belongs to audio.cpp; resolving the catalog locally is an
        # honest capability check without triggering inference as a probe.
        require_model(model_id)

    async def synthesize_batch(
        self,
        model_id: str,
        chunks: list[ChunkRecord],
        prompts: list[VoicePrompt],
    ) -> list[RawSynthesisResult]:
        if len(chunks) != len(prompts):
            raise SynthesisRequestError("Each chunk must have one voice reference")
        if len(chunks) > 1:
            raise SynthesisRequestError("audio.cpp dispatch accepts exactly one chunk per request")
        model = require_model(model_id)
        results: list[RawSynthesisResult] = []
        for chunk, prompt in zip(chunks, prompts, strict=True):
            reference = await self._reference_data(prompt)
            budget = generation_budget(
                chunk.text,
                estimated_chars_per_second=self._estimated_chars_per_second,
                headroom=self._synthesis_token_headroom,
            )
            result = await self._request_speech(
                self._speech_body(model, chunk, prompt, reference, budget),
                chunk.text,
                budget,
            )
            if result.truncated:
                result = await self._repair_truncated(
                    result=result,
                    model=model,
                    chunk=chunk,
                    prompt=prompt,
                    reference=reference,
                    budget=budget,
                )
            results.append(result)
        return results

    def _speech_body(
        self,
        model: ModelDefinition,
        chunk: ChunkRecord,
        prompt: VoicePrompt,
        reference: str,
        budget: int,
    ) -> dict[str, object]:
        return {
            "model": model.remote_id,
            "input": chunk.text,
            "response_format": "wav",
            "voice_ref": {"type": "base64", "data": reference},
            "reference_text": prompt.reference_text,
            "options": {
                "language": _language_code(chunk.language),
                "max_tokens": budget,
            },
        }

    async def _repair_truncated(
        self,
        *,
        result: RawSynthesisResult,
        model: ModelDefinition,
        chunk: ChunkRecord,
        prompt: VoicePrompt,
        reference: str,
        budget: int,
    ) -> RawSynthesisResult:
        """Re-ask once for a chunk that ran into the token budget.

        A fresh sample almost always terminates normally, and one chunk is cheap
        next to shipping a clipped ending. The retry gets double the budget
        (never above the adapter's hard cap) so a line whose duration was
        genuinely underestimated is not clipped a second time.

        The retry is opportunistic: when it also hits the budget, when it comes
        back so long that it fails validation, or when it rambles far past what the
        text can take, the original take is kept and stays marked truncated so the
        worker can warn and record telemetry.
        """
        retry_budget = min(MAX_SYNTHESIS_TOKENS, budget * 2)
        if retry_budget <= budget:
            return result
        logger.warning(
            "Chunk %d hit the %d-token budget; retrying alone at %d tokens",
            chunk.index,
            budget,
            retry_budget,
        )
        try:
            retry = await self._request_speech(
                self._speech_body(model, chunk, prompt, reference, retry_budget),
                chunk.text,
                retry_budget,
            )
        except SynthesisBadAudioError:
            logger.warning(
                "Retry for chunk %d returned unusable audio; keeping the clipped take",
                chunk.index,
                exc_info=True,
            )
            return result
        expected_seconds = estimated_speech_seconds(
            len(chunk.text), chars_per_second=self._estimated_chars_per_second
        )
        retry_seconds = retry.audio_seconds or 0.0
        if retry.truncated or retry_seconds > expected_seconds * MAX_REPAIR_DURATION_RATIO:
            logger.warning(
                "Retry for chunk %d did not terminate (%.1fs); keeping the clipped take",
                chunk.index,
                retry_seconds,
            )
            return result
        return retry

    async def _reference_data(self, prompt: VoicePrompt) -> str:
        path = Path(prompt.reference_audio_path)
        key = (prompt.voice_id, str(path))
        cached = self._reference_cache.get(key)
        if cached is not None:
            self._reference_cache.move_to_end(key)
            return cached
        try:
            raw = await asyncio.to_thread(path.read_bytes)
        except OSError as exc:
            raise SynthesisRequestError(
                f"Voice reference is unavailable for {prompt.voice_id}"
            ) from exc
        if not raw or len(raw) > self._reference_max_bytes:
            raise SynthesisRequestError(
                f"Voice reference for {prompt.voice_id} must be between 1 byte and "
                f"{self._reference_max_bytes} bytes"
            )
        validate_wav_bytes(raw)
        encoded = base64.b64encode(raw).decode("ascii")
        self._reference_cache[key] = encoded
        self._reference_cache.move_to_end(key)
        while len(self._reference_cache) > REFERENCE_CACHE_MAX_ENTRIES:
            self._reference_cache.popitem(last=False)
        return encoded

    async def _request_speech(
        self, body: dict[str, object], source_text: str, budget: int
    ) -> RawSynthesisResult:
        try:
            async with self._http().stream("POST", "/v1/audio/speech", json=body) as response:
                if response.status_code != 200:
                    detail = (await response.aread())[:4096]
                    message = self._safe_error(response.status_code, detail)
                    if response.status_code in {400, 404, 422}:
                        raise SynthesisRequestError(message)
                    raise SynthesisUnavailableError(message)
                data = bytearray()
                async for part in response.aiter_bytes():
                    data.extend(part)
                    if len(data) > self._max_response_bytes:
                        raise SynthesisBadAudioError(
                            "Inference audio exceeded the configured response limit"
                        )
                result_bytes = bytes(data)
                info = validate_wav_bytes(result_bytes)
                expected = estimated_speech_seconds(
                    len(source_text),
                    chars_per_second=self._estimated_chars_per_second,
                )
                if info.duration_seconds > max(90.0, expected * 4.0):
                    raise SynthesisBadAudioError(
                        "Inference returned implausibly long audio; the model may not "
                        "have emitted an end token"
                    )
                rtf_header = response.headers.get("X-AudioCPP-RTF")
                try:
                    remote_rtf = float(rtf_header) if rtf_header is not None else None
                except ValueError:
                    remote_rtf = None
                return RawSynthesisResult(
                    wav_bytes=result_bytes,
                    truncated=hit_token_budget(info.duration_seconds, budget),
                    audio_seconds=info.duration_seconds,
                    remote_rtf=remote_rtf,
                )
        except SynthesisBadAudioError, SynthesisRequestError, SynthesisUnavailableError:
            raise
        except httpx.TimeoutException as exc:
            raise SynthesisUnavailableError(
                "Inference request timed out; its upstream completion is unknown"
            ) from exc
        except httpx.HTTPError as exc:
            raise SynthesisUnavailableError("Inference service is unavailable") from exc

    @staticmethod
    def _safe_error(status: int, data: bytes) -> str:
        # Validation errors may echo request fields, including the private voice
        # transcript. Keep those responses status-only. For other failures, a
        # short JSON detail is useful and still excludes arbitrary HTML.
        if status in {400, 422}:
            return f"Inference service rejected the request (HTTP {status})"
        detail = ""
        try:
            decoded = data.decode("utf-8")
            parsed = __import__("json").loads(decoded)
            candidate = parsed.get("detail") or parsed.get("error")
            if isinstance(candidate, str):
                detail = candidate.replace("\n", " ")[:240]
            elif isinstance(candidate, dict) and isinstance(candidate.get("message"), str):
                detail = candidate["message"].replace("\n", " ")[:240]
        except UnicodeDecodeError, ValueError, AttributeError:
            pass
        suffix = f": {detail}" if detail else ""
        return f"Inference service returned HTTP {status}{suffix}"

    async def memory_stats(self) -> MemoryStats:
        return await asyncio.to_thread(system_memory_stats, device="remote")


class FakeSynthesisProvider:
    """Deterministic provider for tests and local inference-free development."""

    def __init__(self) -> None:
        self._loaded = False

    def validate_environment(self) -> None:
        return None

    async def reset(self) -> None:
        self._loaded = False

    async def aclose(self) -> None:
        self._loaded = False

    async def load_model(self, model_id: str) -> None:
        require_model(model_id)
        await asyncio.sleep(0)
        self._loaded = True

    async def synthesize_batch(
        self,
        model_id: str,
        chunks: list[ChunkRecord],
        prompts: list[VoicePrompt],
    ) -> list[RawSynthesisResult]:
        del model_id, prompts
        if not self._loaded:
            raise RuntimeError("Inference provider is not ready")
        if len(chunks) > 1:
            raise SynthesisRequestError("Fake provider also accepts one chunk at a time")
        await asyncio.sleep(0)
        return await asyncio.to_thread(self._render_results, chunks)

    @staticmethod
    def _render_results(chunks: list[ChunkRecord]) -> list[RawSynthesisResult]:
        return [
            RawSynthesisResult(
                wav_bytes=FakeSynthesisProvider._build_wave_bytes(chunk.index, chunk.text)
            )
            for chunk in chunks
        ]

    async def memory_stats(self) -> MemoryStats:
        return await asyncio.to_thread(system_memory_stats)

    @staticmethod
    def _build_wave_bytes(seed: int, text: str) -> bytes:
        sample_rate = 24_000
        seconds = max(1.0, min(12.0, len(text) / 22.0))
        total_frames = int(sample_rate * seconds)
        frequency = 220.0 + (seed % 5) * 35.0
        times = np.arange(total_frames, dtype=np.float64) / sample_rate
        samples = (12_000 * np.sin(2 * np.pi * frequency * times)).astype("<i2")
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav_file:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(sample_rate)
            wav_file.writeframes(samples.tobytes())
        return buffer.getvalue()
