import json
from pathlib import Path

from app.synthesis.catalog import MODEL_DEFINITIONS

DOCKERFILE = Path(__file__).parents[2] / "Dockerfile"
REPO_ROOT = Path(__file__).parents[3]


def dockerfile() -> str:
    return DOCKERFILE.read_text()


def stages() -> tuple[str, str]:
    """The `(builder, runtime)` halves, split on the runtime `FROM`."""
    builder, runtime = dockerfile().split("FROM docker.io/library/python:3.15-slim AS runtime")
    return builder, runtime


def test_api_image_is_cpu_only_and_has_one_runtime_stage():
    content = dockerfile()
    assert "FROM docker.io/library/python:3.15-slim AS builder" in content
    assert content.count(" AS runtime") == 1
    assert "nvidia" not in content.lower()
    assert "cuda" not in content.lower()
    assert "flash" not in content.lower()


def test_base_image_matches_the_required_interpreter():
    """`uuid7()` is why the floor is 3.15, so the image and the pin must agree."""
    pyproject = (REPO_ROOT / "server/pyproject.toml").read_text()
    assert 'requires-python = ">=3.15,<3.16"' in pyproject
    assert "python:3.15-slim" in dockerfile()


def test_the_runtime_stage_ships_no_package_manager_or_toolchain():
    """uv (and any compiler) stays in the builder; the runtime gets the venv."""
    builder, runtime = stages()

    assert "ghcr.io/astral-sh/uv" in builder
    assert "ghcr.io/astral-sh/uv" not in runtime
    assert "uv sync" not in runtime
    assert "gcc" not in runtime.lower()
    assert "build-essential" not in runtime


def test_runtime_can_migrate_before_it_serves():
    _, runtime = stages()
    assert "COPY --chown=readflow:readflow alembic.ini ./alembic.ini" in runtime
    assert "COPY --chown=readflow:readflow alembic ./alembic" in runtime
    assert "--chmod=755 docker-entrypoint.sh" in runtime
    assert 'ENTRYPOINT ["/app/docker-entrypoint.sh"]' in runtime


def test_dependencies_install_before_source_copy():
    builder, _ = stages()
    dependency_sync = builder.index("uv sync --locked --no-dev --no-install-project")
    source_copy = builder.index("COPY app ./app")
    project_sync = builder.index("uv sync --locked --no-dev", dependency_sync + 1)
    assert dependency_sync < source_copy < project_sync


def test_the_lockfile_is_authoritative():
    """`--locked` fails the build when `uv.lock` and `pyproject.toml` disagree."""
    builder, _ = stages()
    syncs = [line for line in builder.splitlines() if "uv sync" in line]
    assert syncs
    assert all("--locked" in line for line in syncs)
    assert "--frozen" not in builder


def test_the_uv_cache_is_a_mount_not_a_layer():
    builder, _ = stages()
    assert builder.count("--mount=type=cache,target=/root/.cache/uv") == 2


def test_copies_are_chowned_at_copy_time():
    """A `chown -R` after copying rewrites every file into a second layer.

    On the ~160 MB venv that duplicated the copy wholesale: the image was 1 GB
    with the rewrite and 832 MB without it.
    """
    _, runtime = stages()
    instructions = [line for line in runtime.splitlines() if not line.strip().startswith("#")]
    assert not any("chown -R" in line for line in instructions)
    assert "--chown=readflow:readflow" in runtime


def test_runtime_contains_voices_and_healthcheck():
    _, runtime = stages()
    assert "COPY --chown=readflow:readflow voices ./voices" in runtime
    assert "HEALTHCHECK" in runtime
    assert "127.0.0.1:8000/health" in runtime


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
