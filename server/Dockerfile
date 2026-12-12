# syntax=docker/dockerfile:1.7
#
# ReadFlow API image — FastAPI + Qwen3-TTS. Build context is `server/`.
#
#   podman build -f server/Dockerfile --target cuda server                  # SDPA (default)
#   podman build -f server/Dockerfile --target cuda server \
#       --build-arg INSTALL_FLASH_ATTN=1 -t readflow-api:flash              # + flash-attn
#   podman build -f server/Dockerfile --target cpu  server                  # CPU only
#
# flash-attn is installed from a PREBUILT wheel, so no CUDA compiler is needed
# and the flash image builds in minutes rather than ~1 hour. That is exactly why
# torch is pinned to 2.9.0 in pyproject.toml: PyPI torch 2.9 is a CUDA 12.8 build
# and flash-attn 2.8.3 publishes a matching `cu12torch2.9` wheel. (torch 2.11 is
# a CUDA 13 build with no matching flash-attn wheel, which is what previously
# forced a from-source compile.)

ARG UV_VERSION=0.11.9

# ── Shared build toolchain ────────────────────────────────────────────────
# Deliberately Ubuntu 24.04 rather than python:*-slim: the venv records the
# interpreter path, so the builder and both runtime bases must agree on
# /usr/bin/python3.12 or the copied venv is dead on arrival.
FROM docker.io/library/ubuntu:24.04 AS base
ENV DEBIAN_FRONTEND=noninteractive \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3.12 \
    python3.12-venv \
    python3.12-dev \
    build-essential \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ARG UV_VERSION
RUN curl -LsSf https://astral.sh/uv/${UV_VERSION}/install.sh | sh
ENV PATH="/root/.local/bin:${PATH}"
WORKDIR /app/server

# ── GPU/CUDA application environment ──────────────────────────────────────
FROM base AS builder
COPY pyproject.toml uv.lock ./
# The runtime profile selects the Torch wheel source. The optional flash extra
# is a direct official wheel URL in pyproject.toml and uv.lock, so native and
# container installs share the same fully locked `uv sync` contract.
#
# Dependencies are installed BEFORE the source is copied, and without the
# project itself (`--no-install-project`). The torch wheels are ~3 GB to
# extract, so if `COPY app/` came first every Python edit invalidated that
# layer and rebuilt it. The project is installed by the second sync, once the
# files it actually needs are present.
ARG INSTALL_FLASH_ATTN=0
RUN --mount=type=cache,target=/root/.cache/uv \
    if [ "$INSTALL_FLASH_ATTN" = "1" ]; then \
        uv sync --frozen --no-dev --no-install-project --extra cuda --extra flash; \
    else \
        uv sync --frozen --no-dev --no-install-project --extra cuda; \
    fi
COPY app/ app/
COPY main.py ./
RUN --mount=type=cache,target=/root/.cache/uv \
    if [ "$INSTALL_FLASH_ATTN" = "1" ]; then \
        uv sync --frozen --no-dev --extra cuda --extra flash; \
    else \
        uv sync --frozen --no-dev --extra cuda; \
    fi

# ── CPU application environment ───────────────────────────────────────────
FROM base AS builder-cpu
COPY pyproject.toml uv.lock ./
# The CPU Torch index is selected by the lockfile-managed `cpu` profile. No
# `uv pip install` bypass or separate dependency resolution is needed.
# Same split as `builder`: wheels first, project source second (see above).
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project --extra cpu
COPY app/ app/
COPY main.py ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --extra cpu

# ── Runtime: CPU ──────────────────────────────────────────────────────────
FROM docker.io/library/ubuntu:24.04 AS cpu
ENV DEBIAN_FRONTEND=noninteractive \
    PATH="/app/server/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HF_HOME=/home/readflow/.cache/huggingface
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3.12 python3.12-venv libsndfile1 ffmpeg sox \
    # qwen-tts imports the Python sox wrapper, which probes this executable at startup.
    # `pg_dump` lives in postgresql-client (admin backups); libpq is psycopg's
    # runtime. Both are small and stay out of the builder.
    postgresql-client libpq5 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 readflow \
    && mkdir -p /app/server /home/readflow/.cache/huggingface /tmp/readflow \
       /rendered-audio \
    && chown -R readflow:readflow /app /home/readflow /tmp/readflow /rendered-audio
WORKDIR /app/server
COPY --from=builder-cpu --chown=readflow:readflow /app/server/.venv /app/server/.venv
COPY --chown=readflow:readflow app/ app/
COPY --chown=readflow:readflow main.py ./
COPY --chown=readflow:readflow pyproject.toml ./
COPY --chown=readflow:readflow alembic.ini ./
COPY --chown=readflow:readflow alembic/ alembic/
COPY --chown=readflow:readflow docker-entrypoint.sh ./
COPY --chown=readflow:readflow voices/ voices/
USER readflow
EXPOSE 8000
# Migrate, then serve: the entrypoint runs `alembic upgrade head` when a
# database is configured, and skips it entirely in memory mode.
ENTRYPOINT ["/app/server/docker-entrypoint.sh"]
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]

# ── Runtime: CUDA (default target — must stay last) ───────────────────────
# This stage and the `cpu` stage above are deliberately line-for-line identical
# apart from their base image. A missing COPY here is how the default GPU image
# shipped without `alembic` and without the entrypoint, i.e. it started uvicorn
# against an unmigrated database while the CPU image was fine.
# `server/tests/unit/test_dockerfile.py` fails if the two runtime stages drift.
FROM docker.io/nvidia/cuda:12.8.1-runtime-ubuntu24.04 AS cuda
ENV DEBIAN_FRONTEND=noninteractive \
    PATH="/app/server/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HF_HOME=/home/readflow/.cache/huggingface
# libsndfile1 is the Ubuntu 24.04 package name (there is no `libsndfile1-2`).
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3.12 python3.12-venv libsndfile1 ffmpeg sox \
    # qwen-tts imports the Python sox wrapper, which probes this executable at startup.
    # `pg_dump` lives in postgresql-client (admin backups); libpq is psycopg's
    # runtime. Both are small and stay out of the builder.
    postgresql-client libpq5 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 readflow \
    && mkdir -p /app/server /home/readflow/.cache/huggingface /tmp/readflow \
       /rendered-audio \
    && chown -R readflow:readflow /app /home/readflow /tmp/readflow /rendered-audio
WORKDIR /app/server
COPY --from=builder --chown=readflow:readflow /app/server/.venv /app/server/.venv
COPY --chown=readflow:readflow app/ app/
COPY --chown=readflow:readflow main.py ./
COPY --chown=readflow:readflow pyproject.toml ./
COPY --chown=readflow:readflow alembic.ini ./
COPY --chown=readflow:readflow alembic/ alembic/
COPY --chown=readflow:readflow docker-entrypoint.sh ./
# VoiceRegistry fails fast when the voices directory is missing or empty, so the
# built-in voices must be baked into the image.
COPY --chown=readflow:readflow voices/ voices/
USER readflow
EXPOSE 8000
# Migrate, then serve: the entrypoint runs `alembic upgrade head` when a
# database is configured, and skips it entirely in memory mode.
ENTRYPOINT ["/app/server/docker-entrypoint.sh"]
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
