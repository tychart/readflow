from __future__ import annotations

import asyncio

from app.core.app import create_app
from app.core.config import Settings
from app.synthesis.provider import FakeQwenProvider


def test_settings_default_to_real_qwen_runtime():
    settings = Settings()

    assert settings.tts_provider == "qwen"
    assert settings.runtime.default_model_id == "Qwen/Qwen3-TTS-12Hz-0.6B-Base"
    assert settings.runtime.default_voice_id == "suzy"
    assert settings.runtime.default_language == "English"


def test_app_fixture_can_override_provider_to_fake(monkeypatch, tmp_path):
    monkeypatch.setenv("READFLOW_TTS_PROVIDER", "fake")
    monkeypatch.setenv("READFLOW_SCHEDULER_AUTOSTART", "false")
    monkeypatch.setenv("READFLOW_MEDIA_DIR", str(tmp_path / "media"))
    app = create_app()

    async def run() -> None:
        async with app.router.lifespan_context(app):
            assert isinstance(app.state.services.provider, FakeQwenProvider)

    asyncio.run(run())


def test_recovery_refuses_mass_loss_unless_the_operator_opts_in(monkeypatch, tmp_path):
    """A wrong media root must fail closed, and the override must be reachable.

    This pins the whole path: the setting defaults to refusing, and the env var
    an operator sets after a real volume loss actually reaches `Settings`.
    """
    assert Settings(media_dir=str(tmp_path / "media")).recovery_allow_mass_loss is False

    monkeypatch.setenv("READFLOW_MEDIA_DIR", str(tmp_path / "media"))
    monkeypatch.setenv("READFLOW_RECOVERY_ALLOW_MASS_LOSS", "1")

    assert Settings().recovery_allow_mass_loss is True
