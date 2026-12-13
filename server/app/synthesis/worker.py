from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from time import monotonic

from app.core.config import RuntimeConfig
from app.core.hub import WebSocketHub
from app.jobs.models import ChunkRecord
from app.media.store import MediaStore
from app.schemas.api import WsEnvelope
from app.synthesis.model_manager import ModelManager
from app.synthesis.provider import (
    RawSynthesisResult,
    SynthesisProvider,
    SynthesisTimeoutError,
)
from app.telemetry.service import TelemetryService
from app.voices.catalog import VoiceCatalog
from app.voices.prompt import VoicePrompt

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class RenderedChunkResult:
    """A packaged chunk handed back to the scheduler.

    It carries no paths on purpose: the audio is already on disk (packaged by
    `MediaStore`, which owns the layout) and the database records *that a take
    is written*, not where the file happens to live. Deriving the path from
    `(job_id, index, version)` is what lets the media root move without the
    stored state lying about it.
    """

    duration_seconds: float


class SynthesisWorker:
    def __init__(
        self,
        config: RuntimeConfig,
        provider: SynthesisProvider,
        model_manager: ModelManager,
        media_store: MediaStore,
        voice_catalog: VoiceCatalog,
        telemetry: TelemetryService,
        hub: WebSocketHub,
    ) -> None:
        self._config = config
        self._provider = provider
        self._model_manager = model_manager
        self._media_store = media_store
        self._voice_catalog = voice_catalog
        self._telemetry = telemetry
        self._hub = hub

    async def _broadcast_model_state(self) -> None:
        await self._hub.broadcast_to_admins(
            WsEnvelope(
                type="model_state",
                payload={"state": self._model_manager.state},
            ).model_dump()
        )

    async def render_batch(
        self, model_id: str, chunks: list[ChunkRecord], *, user_id: str
    ) -> list[RenderedChunkResult]:
        if not chunks:
            return []
        await self._model_manager.ensure_loaded(model_id)
        prompts_by_id = {
            voice_id: await self._voice_catalog.prompt_for(voice_id)
            for voice_id in {chunk.voice_id for chunk in chunks}
        }
        prompts = [prompts_by_id[chunk.voice_id] for chunk in chunks]
        start = monotonic()
        self._model_manager.mark_busy()
        await self._broadcast_model_state()
        try:
            results = await self._synthesize_with_timeout(model_id, chunks, prompts)
            clipped = [
                chunk.index
                for chunk, result in zip(chunks, results, strict=True)
                if result.truncated
            ]
            if clipped:
                # The provider retried these alone; getting here means even a
                # fresh single-chunk sample ran into the token budget, so the
                # audio is probably clipped. Surface it instead of shipping it
                # silently.
                logger.warning(
                    "Chunk(s) %s hit the generation budget again; audio may be clipped",
                    clipped,
                )
                self._telemetry.record_event("synthesis_truncated", {"chunk_indices": clipped})
            packaged = await asyncio.to_thread(self._package_chunks, chunks, results, user_id)
            duration = monotonic() - start
            self._telemetry.record_batch(
                batch_size=len(packaged),
                duration_seconds=duration,
            )
            return packaged
        finally:
            self._model_manager.mark_idle()
            await self._broadcast_model_state()

    def _package_chunks(
        self,
        chunks: list[ChunkRecord],
        results: list[RawSynthesisResult],
        user_id: str,
    ) -> list[RenderedChunkResult]:
        """Package rendered WAVs into MP4 segments and peaks.

        Runs on a worker thread: `package_wav_chunk` shells out to ffmpeg and
        computes peaks, which costs hundreds of milliseconds per chunk. Doing it
        inline held the event loop for the batch's total packaging time, so
        every HTTP request and WebSocket tick (playback reports included)
        stalled — measured at ~1.8 s at p99 over a 150-chunk render.
        """
        packaged: list[RenderedChunkResult] = []
        for chunk, result in zip(chunks, results, strict=True):
            # The chunk's version is part of its filenames. Without it a
            # reprocessed take overwrote the take it was meant to replace, so
            # switching back to the old version served the new audio.
            duration_seconds = self._media_store.package_wav_chunk(
                user_id, chunk.job_id, chunk.index, result.wav_bytes, version=chunk.version
            )
            packaged.append(RenderedChunkResult(duration_seconds=duration_seconds))
        return packaged

    async def _synthesize_with_timeout(
        self, model_id: str, chunks: list[ChunkRecord], prompts: list[VoicePrompt]
    ) -> list[RawSynthesisResult]:
        timeout = self._config.synthesis_timeout_seconds
        try:
            return await asyncio.wait_for(
                self._provider.synthesize_batch(model_id, chunks, prompts), timeout=timeout
            )
        except TimeoutError as exc:
            message = f"Synthesis timed out after {timeout:.0f}s"
            self._model_manager.mark_error(message)
            raise SynthesisTimeoutError(message) from exc
