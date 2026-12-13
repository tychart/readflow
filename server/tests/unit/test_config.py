from __future__ import annotations

import asyncio

from app.core.app import create_app
from app.core.config import Settings
from app.synthesis.provider import FakeSynthesisProvider


def test_settings_default_to_audio_cpp_runtime():
    settings = Settings()

    assert settings.tts_provider == "audio_cpp"
    assert settings.audio_cpp_url == "http://127.0.0.1:8083"
    assert settings.runtime.default_model_id == "qwen3_tts_0_6b_base_q8_0"
    assert settings.runtime.default_voice_id == "suzy"
    assert settings.runtime.default_language == "English"


def test_app_fixture_can_override_provider_to_fake(monkeypatch, tmp_path):
    monkeypatch.setenv("READFLOW_TTS_PROVIDER", "fake")
    monkeypatch.setenv("READFLOW_SCHEDULER_AUTOSTART", "false")
    monkeypatch.setenv("READFLOW_MEDIA_DIR", str(tmp_path / "media"))
    app = create_app()

    async def run() -> None:
        async with app.router.lifespan_context(app):
            assert isinstance(app.state.services.provider, FakeSynthesisProvider)

    asyncio.run(run())


def test_host_url_is_readable_as_host_url_too(monkeypatch):
    """`HOST_URL` is the name Vite reads from the same `.env`; one value must
    configure both the dev server's allowed host and the api's origin allowlist.
    """
    monkeypatch.setenv("HOST_URL", "readflow.example.com")
    assert Settings().host_url == "readflow.example.com"

    monkeypatch.delenv("HOST_URL")
    monkeypatch.setenv("READFLOW_HOST_URL", "readflow.internal")
    assert Settings().host_url == "readflow.internal"

    # The explicit ReadFlow name wins when a file sets both.
    monkeypatch.setenv("HOST_URL", "readflow.example.com")
    assert Settings().host_url == "readflow.internal"


def test_recovery_refuses_mass_loss_unless_the_operator_opts_in(monkeypatch, tmp_path):
    """A wrong media root must fail closed, and the override must be reachable.

    This pins the whole path: the setting defaults to refusing, and the env var
    an operator sets after a real volume loss actually reaches `Settings`.
    """
    assert Settings(media_dir=str(tmp_path / "media")).recovery_allow_mass_loss is False

    monkeypatch.setenv("READFLOW_MEDIA_DIR", str(tmp_path / "media"))
    monkeypatch.setenv("READFLOW_RECOVERY_ALLOW_MASS_LOSS", "1")

    assert Settings().recovery_allow_mass_loss is True
