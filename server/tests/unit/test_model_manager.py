from __future__ import annotations

import pytest

from app.jobs.models import ModelState
from app.synthesis.model_manager import ModelManager
from app.synthesis.provider import FakeSynthesisProvider
from app.telemetry.service import TelemetryService


@pytest.fixture
def manager() -> ModelManager:
    return ModelManager(FakeSynthesisProvider(), TelemetryService(100))


async def test_remote_model_validation_does_not_claim_warm_residency(
    manager: ModelManager,
):
    await manager.ensure_loaded("qwen3_tts_0_6b_base_q8_0")
    assert manager.loaded_model_id == "qwen3_tts_0_6b_base_q8_0"
    assert manager.state == ModelState.UNLOADED


async def test_busy_and_idle_are_request_lifecycle_only(manager: ModelManager):
    await manager.ensure_loaded("qwen3_tts_0_6b_base_q8_0")
    manager.mark_busy()
    assert manager.state == ModelState.BUSY
    manager.mark_idle()
    assert manager.state == ModelState.UNLOADED


async def test_provider_reset_clears_local_request_state(manager: ModelManager):
    await manager.ensure_loaded("qwen3_tts_0_6b_base_q8_0")
    manager.mark_error("ambiguous timeout")
    await manager.reset_provider()
    assert manager.loaded_model_id is None
    assert manager.last_error is None
    assert manager.state == ModelState.UNLOADED


class BrokenProvider(FakeSynthesisProvider):
    async def load_model(self, model_id: str) -> None:
        del model_id
        raise RuntimeError("unavailable")


async def test_validation_failure_leaves_observable_error():
    manager = ModelManager(BrokenProvider(), TelemetryService(100))
    with pytest.raises(RuntimeError, match="unavailable"):
        await manager.ensure_loaded("qwen3_tts_0_6b_base_q8_0")
    assert manager.state == ModelState.ERROR
    assert "unavailable" in (manager.last_error or "")
