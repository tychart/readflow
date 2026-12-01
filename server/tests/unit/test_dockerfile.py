"""Guards for the api Dockerfile.

These are structural checks on purpose. The failure they exist for is not
theoretical: the `cuda` runtime stage shipped for months without an
`ENTRYPOINT`, without `alembic.ini`/`alembic/` and without
`docker-entrypoint.sh`, so the default GPU image (the one `compose.yml` deploys)
started uvicorn against an unmigrated database while the CPU image was fine.
A GPU build cannot run in CI, so the invariant is pinned here instead.
"""

from __future__ import annotations

import re
from pathlib import Path

DOCKERFILE = Path(__file__).resolve().parents[2] / "Dockerfile"

_ENTRYPOINT = 'ENTRYPOINT ["/app/server/docker-entrypoint.sh"]'
# A runtime image must contain every file the entrypoint and the app need.
_REQUIRED_COPIES = (
    "alembic.ini ./",
    "alembic/ alembic/",
    "docker-entrypoint.sh ./",
    "voices/ voices/",
)
_STAGE = re.compile(r"^FROM\s+\S+\s+AS\s+(\S+)$", re.IGNORECASE)


def _stages() -> dict[str, list[str]]:
    """Split the Dockerfile into `stage name -> instruction lines`."""
    stages: dict[str, list[str]] = {}
    current: str | None = None
    for raw in DOCKERFILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = _STAGE.match(line)
        if match and (name := match.group(1)) is not None:
            current = name
            stages[name] = []
        elif current is not None:
            stages[current].append(line)
    return stages


def _serving_stages(stages: dict[str, list[str]]) -> dict[str, list[str]]:
    """Runtime stages, identified by the uvicorn command they run."""
    return {
        name: lines
        for name, lines in stages.items()
        if any(line.upper().startswith("CMD") and "uvicorn" in line for line in lines)
    }


def _copy_destinations(lines: list[str]) -> set[str]:
    return {line.split()[-1] for line in lines if line.startswith("COPY")}


def test_both_runtime_stages_exist() -> None:
    assert set(_serving_stages(_stages())) == {"cpu", "cuda"}


def test_every_runtime_stage_can_migrate_before_it_serves() -> None:
    for name, lines in _serving_stages(_stages()).items():
        body = "\n".join(lines)
        assert _ENTRYPOINT in body, f"{name} stage has no migration entrypoint"
        for required in _REQUIRED_COPIES:
            assert required in body, f"{name} stage is missing `COPY {required}`"
        # Rendered media and the HF cache are volumes, so the container must not
        # need to write as root for anything else.
        assert "USER readflow" in body, f"{name} stage never drops to the app user"


def test_runtime_stages_contain_the_same_files() -> None:
    """The two stages differ only by base image, so a COPY cannot go missing."""
    runtime = _serving_stages(_stages())
    assert _copy_destinations(runtime["cpu"]) == _copy_destinations(runtime["cuda"])


def test_dependencies_install_before_the_source_is_copied() -> None:
    """A Python edit must not invalidate the multi-gigabyte torch layer."""
    stages = _stages()
    for name in ("builder", "builder-cpu"):
        lines = stages[name]
        sync = next(i for i, line in enumerate(lines) if "uv sync" in line)
        copy_app = next(i for i, line in enumerate(lines) if line.startswith("COPY app/"))
        assert "--no-install-project" in lines[sync]
        assert sync < copy_app, f"{name} installs dependencies after copying the source"
