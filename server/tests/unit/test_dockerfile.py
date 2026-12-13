import json
from pathlib import Path

from app.synthesis.catalog import MODEL_DEFINITIONS

DOCKERFILE = Path(__file__).parents[2] / "Dockerfile"
REPO_ROOT = Path(__file__).parents[3]


def dockerfile() -> str:
    return DOCKERFILE.read_text()


def test_api_image_is_cpu_only_and_has_one_runtime_stage():
    content = dockerfile()
    assert "FROM docker.io/library/python:3.15-slim AS runtime" in content
    assert "nvidia" not in content.lower()
    assert "cuda" not in content.lower()
    assert "flash" not in content.lower()


def test_base_image_matches_the_required_interpreter():
    """`uuid7()` is why the floor is 3.15, so the image and the pin must agree."""
    pyproject = (REPO_ROOT / "server/pyproject.toml").read_text()
    assert 'requires-python = ">=3.15,<3.16"' in pyproject
    assert "python:3.15-slim" in dockerfile()


def test_runtime_can_migrate_before_it_serves():
    content = dockerfile()
    assert "COPY alembic.ini" in content
    assert "COPY alembic ./alembic" in content
    assert "COPY docker-entrypoint.sh" in content
    assert 'ENTRYPOINT ["/app/docker-entrypoint.sh"]' in content


def test_dependencies_install_before_source_copy():
    content = dockerfile()
    dependency_sync = content.index("uv sync --frozen --no-dev --no-install-project")
    source_copy = content.index("COPY app ./app")
    project_sync = content.index("uv sync --frozen --no-dev", dependency_sync + 1)
    assert dependency_sync < source_copy < project_sync


def test_runtime_contains_voices_and_healthcheck():
    content = dockerfile()
    assert "COPY voices ./voices" in content
    assert "HEALTHCHECK" in content
    assert "127.0.0.1:8000/health" in content


def test_audio_cpp_deployments_register_the_public_model_catalog():
    config_path = REPO_ROOT / "deploy/audio-cpp/server.json"
    config = json.loads(config_path.read_text())

    assert config["lazy_load"] is True
    assert config["max_loaded_models"] == 1
    assert config["idle_unload_ms"] == 300_000
    assert {model["id"] for model in config["models"]} == {
        model.remote_id for model in MODEL_DEFINITIONS
    }
    assert all(model["family"] == "qwen3_tts" for model in config["models"])
    assert all(model["path"].startswith("/models/") for model in config["models"])

    for compose_name in ("compose.yml", "compose.cpu.yml"):
        compose = (REPO_ROOT / compose_name).read_text()
        assert "--config" in compose
        assert "./deploy/audio-cpp/server.json:/etc/audio-cpp/server.json:ro,Z" in compose

    quadlet = (REPO_ROOT / "deploy/quadlet/readflow-audio-cpp.container").read_text()
    assert "--config /etc/audio-cpp/server.json" in quadlet
    assert "%h/readflow/deploy/audio-cpp/server.json" in quadlet
    assert "%h/readflow/data/audio-cpp-models:/models:ro,Z" in quadlet
