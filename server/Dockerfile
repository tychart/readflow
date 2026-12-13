# syntax=docker/dockerfile:1.7

# The API is a CPU-only application server: audio.cpp owns inference, so this
# image has no GPU toolchain, no ML framework and no compiler. That makes a stock
# Python base enough — no distro build stage.
#
# Python 3.15 is the floor because `app/core/ids.py` uses the stdlib
# `uuid.uuid7()` (3.14+); the project pins a single minor, so the base image and
# `requires-python` must move together.
#
# Two stages, so the final image contains Python, the built `.venv`, the app and
# nothing else: no uv, no compiler, no package manager.

FROM docker.io/library/python:3.15-slim AS builder

# The uv binary, pinned to the exact release this lockfile was generated with.
# Copying just the binary (rather than using Astral's combined `uv:python3.x`
# image) keeps the Python and uv versions independently pinned, and the binary
# never reaches the runtime stage.
COPY --from=ghcr.io/astral-sh/uv:0.13.15 /uv /bin/uv

ENV UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never

WORKDIR /app

# Dependencies install before the source is copied, so an ordinary Python edit
# reuses this layer. `--locked` fails the build if `uv.lock` and
# `pyproject.toml` disagree instead of resolving something the image was not
# tested against. The cache mount keeps uv's HTTP cache across builds without
# baking it into a layer.
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-install-project

COPY app ./app
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev


FROM docker.io/library/python:3.15-slim AS runtime

# `/app/.venv/bin` first, so `python` and `uvicorn` resolve to the venv.
# `UV_COMPILE_BYTECODE` wrote the `.pyc` files at build time, and
# `PYTHONDONTWRITEBYTECODE` stops the runtime writing a second copy.
ENV PATH="/app/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# ffmpeg packages WAV into fMP4 and re-encodes downloads; postgresql-client
# provides `pg_dump` for the admin backup endpoint. There is no libsndfile
# dependency: WAV parsing is local (`app/media/peaks.py`, the provider's
# validator).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ffmpeg \
      postgresql-client \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 readflow \
    && useradd --uid 10001 --gid 10001 --create-home readflow \
    && mkdir -p /rendered-audio \
    && chown readflow:readflow /rendered-audio

WORKDIR /app

# `--chown` on the copy itself: a `chown -R` after copying rewrites every file
# into a second layer, which duplicated the whole 160 MB venv. The entrypoint is
# copied `--chmod` for the same reason (no `chmod` layer).
COPY --from=builder --chown=readflow:readflow /app/.venv /app/.venv
COPY --chown=readflow:readflow app ./app
COPY --chown=readflow:readflow voices ./voices
COPY --chown=readflow:readflow alembic.ini ./alembic.ini
COPY --chown=readflow:readflow alembic ./alembic
COPY --chown=readflow:readflow main.py ./main.py
COPY --chown=readflow:readflow --chmod=755 docker-entrypoint.sh ./docker-entrypoint.sh

USER readflow
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/health', timeout=4)"
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
