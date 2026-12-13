from __future__ import annotations

import io
import json
import wave
from pathlib import Path

import httpx
import pytest

from app.jobs.models import ChunkRecord
from app.synthesis.catalog import DEFAULT_MODEL_ID, require_model
from app.synthesis.provider import (
    AudioCppProvider,
    SynthesisBadAudioError,
    SynthesisRequestError,
    SynthesisUnavailableError,
    generation_budget,
    validate_wav_bytes,
)
from app.voices.registry import VoicePrompt


def wav_bytes(seconds: float = 0.1, sample_rate: int = 24_000) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(b"\0\0" * int(seconds * sample_rate))
    return output.getvalue()


def chunk(text: str = "Hello from Readflow.") -> ChunkRecord:
    return ChunkRecord(
        job_id="job-1",
        index=0,
        text=text,
        voice_id="suzy",
        plan_version=1,
        char_start=0,
        char_end=len(text),
        language="English",
    )


def prompt(path: Path) -> VoicePrompt:
    return VoicePrompt(
        voice_id="suzy",
        reference_audio_path=str(path),
        reference_text="Reference transcript.",
    )


@pytest.mark.parametrize("seconds", [0.01, 1.0])
def test_validate_wav_bytes(seconds: float):
    info = validate_wav_bytes(wav_bytes(seconds))
    assert info.sample_rate == 24_000
    assert info.channels == 1
    assert info.duration_seconds == pytest.approx(seconds)


def test_validate_wav_rejects_empty_or_invalid_audio():
    with pytest.raises(SynthesisBadAudioError):
        validate_wav_bytes(b"")
    with pytest.raises(SynthesisBadAudioError):
        validate_wav_bytes(b"not wav")


def test_generation_budget_is_bounded():
    assert generation_budget("short", estimated_chars_per_second=18, headroom=1.4) == 600
    assert generation_budget("x" * 100_000, estimated_chars_per_second=18, headroom=1.4) == 2048


async def test_audio_cpp_translates_one_chunk_and_reports_remote_metrics(tmp_path: Path):
    reference = tmp_path / "ref.wav"
    reference.write_bytes(wav_bytes())
    seen: dict[str, object] = {}

    async def handler(request: httpx.Request) -> httpx.Response:
        seen.update(json.loads(request.content))
        return httpx.Response(
            200,
            content=wav_bytes(0.2),
            headers={"X-AudioCPP-RTF": "0.25"},
        )

    client = httpx.AsyncClient(
        base_url="http://audio-cpp:8080",
        transport=httpx.MockTransport(handler),
    )
    provider = AudioCppProvider(base_url="http://audio-cpp:8080", client=client)

    results = await provider.synthesize_batch(DEFAULT_MODEL_ID, [chunk()], [prompt(reference)])

    assert seen["model"] == require_model(DEFAULT_MODEL_ID).remote_id
    assert seen["input"] == "Hello from Readflow."
    assert seen["response_format"] == "wav"
    assert seen["reference_text"] == "Reference transcript."
    assert seen["options"] == {"language": "en", "max_tokens": 600}
    assert isinstance(seen["voice_ref"], dict)
    assert results[0].audio_seconds == pytest.approx(0.2)
    assert results[0].remote_rtf == 0.25
    await client.aclose()


async def test_audio_cpp_enforces_single_chunk_requests(tmp_path: Path):
    reference = tmp_path / "ref.wav"
    reference.write_bytes(wav_bytes())
    provider = AudioCppProvider(base_url="http://audio-cpp:8080")
    with pytest.raises(SynthesisRequestError, match="exactly one"):
        await provider.synthesize_batch(
            DEFAULT_MODEL_ID,
            [chunk("one"), chunk("two")],
            [prompt(reference), prompt(reference)],
        )


async def test_audio_cpp_bounds_response_size(tmp_path: Path):
    reference = tmp_path / "ref.wav"
    reference.write_bytes(wav_bytes())

    async def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=wav_bytes(1))

    client = httpx.AsyncClient(
        base_url="http://audio-cpp:8080",
        transport=httpx.MockTransport(handler),
    )
    provider = AudioCppProvider(
        base_url="http://audio-cpp:8080", client=client, max_response_bytes=100
    )
    with pytest.raises(SynthesisBadAudioError, match="response limit"):
        await provider.synthesize_batch(DEFAULT_MODEL_ID, [chunk()], [prompt(reference)])
    await client.aclose()


@pytest.mark.parametrize(
    ("status", "expected", "includes_detail"),
    [
        (422, SynthesisRequestError, False),
        (500, SynthesisUnavailableError, True),
    ],
)
async def test_audio_cpp_classifies_and_sanitizes_upstream_errors(
    tmp_path: Path,
    status: int,
    expected: type[Exception],
    includes_detail: bool,
):
    reference = tmp_path / "ref.wav"
    reference.write_bytes(wav_bytes())

    async def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json={"detail": "safe detail", "secret": "no"})

    client = httpx.AsyncClient(
        base_url="http://audio-cpp:8080",
        transport=httpx.MockTransport(handler),
    )
    provider = AudioCppProvider(base_url="http://audio-cpp:8080", client=client)
    with pytest.raises(expected) as caught:
        await provider.synthesize_batch(DEFAULT_MODEL_ID, [chunk()], [prompt(reference)])
    assert ("safe detail" in str(caught.value)) is includes_detail
    assert "secret" not in str(caught.value)
    await client.aclose()


async def test_audio_cpp_validation_error_cannot_echo_private_transcript(tmp_path: Path):
    reference = tmp_path / "ref.wav"
    reference.write_bytes(wav_bytes())
    private_transcript = "private exact voice transcript"

    async def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(422, json={"detail": private_transcript})

    client = httpx.AsyncClient(
        base_url="http://audio-cpp:8080",
        transport=httpx.MockTransport(handler),
    )
    provider = AudioCppProvider(base_url="http://audio-cpp:8080", client=client)
    private_prompt = VoicePrompt(
        voice_id="suzy",
        reference_audio_path=str(reference),
        reference_text=private_transcript,
    )
    with pytest.raises(SynthesisRequestError) as caught:
        await provider.synthesize_batch(DEFAULT_MODEL_ID, [chunk()], [private_prompt])
    assert private_transcript not in str(caught.value)
    await client.aclose()


async def test_audio_cpp_bounds_private_reference_cache(tmp_path: Path):
    async def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=wav_bytes(0.2))

    client = httpx.AsyncClient(
        base_url="http://audio-cpp:8080",
        transport=httpx.MockTransport(handler),
    )
    provider = AudioCppProvider(base_url="http://audio-cpp:8080", client=client)
    for index in range(10):
        reference = tmp_path / f"ref-{index}.wav"
        reference.write_bytes(wav_bytes())
        unique_prompt = VoicePrompt(
            voice_id=f"voice-{index}",
            reference_audio_path=str(reference),
            reference_text="Reference transcript.",
        )
        await provider.synthesize_batch(DEFAULT_MODEL_ID, [chunk()], [unique_prompt])

    assert len(provider._reference_cache) == 8
    await client.aclose()


async def test_audio_cpp_rejects_implausibly_long_output(tmp_path: Path):
    reference = tmp_path / "ref.wav"
    reference.write_bytes(wav_bytes())

    async def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=wav_bytes(91))

    client = httpx.AsyncClient(
        base_url="http://audio-cpp:8080",
        transport=httpx.MockTransport(handler),
    )
    provider = AudioCppProvider(
        base_url="http://audio-cpp:8080",
        client=client,
        max_response_bytes=5 * 1024 * 1024,
    )
    with pytest.raises(SynthesisBadAudioError, match="implausibly long"):
        await provider.synthesize_batch(DEFAULT_MODEL_ID, [chunk("tiny")], [prompt(reference)])
    await client.aclose()
