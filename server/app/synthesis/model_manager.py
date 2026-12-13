from __future__ import annotations

from app.jobs.models import ModelState
from app.synthesis.provider import SynthesisProvider
from app.telemetry.memory import MemoryStats
from app.telemetry.service import TelemetryService


class ModelManager:
    def __init__(
        self,
        provider: SynthesisProvider,
        telemetry: TelemetryService,
    ) -> None:
        self._provider = provider
        self._telemetry = telemetry
        self._state = ModelState.UNLOADED
        self._loaded_model_id: str | None = None
        self._last_error: str | None = None

    @property
    def state(self) -> ModelState:
        return self._state

    @property
    def last_error(self) -> str | None:
        """Description of the most recent load/synthesis failure, if any."""
        return self._last_error

    @property
    def loaded_model_id(self) -> str | None:
        """Model most recently requested from the inference service.

        audio.cpp may have idle-unloaded it; Readflow never presents this value
        as proof of remote residency.
        """
        return self._loaded_model_id

    async def ensure_loaded(self, model_id: str) -> None:
        if self._loaded_model_id == model_id and self._state in {
            ModelState.UNLOADED,
            ModelState.BUSY,
        }:
            self._touch()
            return
        # A previous transport failure is cleared before retrying so the next
        # attempt always starts from a known state.
        if self._state == ModelState.ERROR:
            self._state = ModelState.UNLOADED
        self._state = ModelState.LOADING
        self._telemetry.set_model_state(self._state)
        try:
            await self._provider.load_model(model_id)
        except Exception as exc:
            # Any validation or transport failure must resolve the state out of
            # LOADING so the real failure remains visible to the admin view.
            self._state = ModelState.ERROR
            self._loaded_model_id = None
            self._last_error = f"{type(exc).__name__}: {exc}"
            self._telemetry.set_model_state(self._state)
            self._telemetry.record_event("model_load_error", {"error": self._last_error})
            raise
        self._loaded_model_id = model_id
        # The adapter accepted this package id, but audio.cpp loads lazily on the
        # synthesis request and may evict it independently. Never claim it is
        # warm merely because local validation succeeded.
        self._state = ModelState.UNLOADED
        self._last_error = None
        self._touch()

    async def reset_provider(self) -> None:
        """Recover from an errored or hung provider without a server restart.

        Recreates the local HTTP client and discards cached adapter state. It
        does not claim to cancel an ambiguous request still running upstream.
        """
        self._state = ModelState.UNLOADED
        self._telemetry.set_model_state(self._state)
        await self._provider.reset()
        self._loaded_model_id = None
        self._last_error = None
        self._state = ModelState.UNLOADED
        self._telemetry.set_model_state(self._state)
        self._telemetry.record_event("provider_reset", {})

    def mark_error(self, message: str) -> None:
        """Flag an unrecoverable provider failure (e.g. a timed-out call).

        Sets `ModelState.ERROR`, which makes the scheduler stop dispatching new
        requests until `reset_provider` is called.
        """
        self._state = ModelState.ERROR
        self._last_error = message
        self._telemetry.set_model_state(self._state)
        self._telemetry.record_event("model_error", {"error": message})

    def mark_busy(self) -> None:
        self._state = ModelState.BUSY
        self._touch()

    def mark_idle(self) -> None:
        # Never let the end of a request clobber an ERROR transition: that state
        # is the circuit breaker the scheduler reads on the next tick.
        if self._state == ModelState.ERROR:
            return
        self._state = ModelState.UNLOADED
        self._touch()

    async def memory_stats(self) -> MemoryStats:
        stats = await self._provider.memory_stats()
        if self._state == ModelState.LOADING:
            device = self._state
        elif self._state == ModelState.BUSY and self._loaded_model_id:
            device = stats.device
        else:
            device = "unloaded"
        # Only the label follows local request state. The adapter reports API
        # host memory and intentionally has no visibility into remote VRAM.
        return stats.model_copy(update={"device": device})

    def _touch(self) -> None:
        self._telemetry.set_model_state(self._state)
