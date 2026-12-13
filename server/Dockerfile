# syntax=docker/dockerfile:1.7

# The API is a CPU-only application server: audio.cpp owns inference, so this
# image has no GPU toolchain, no ML framework and no compiler. That makes a stock
# Python base enough — no distro build stage.
#
# Python 3.15 is the floor because `app/core/ids.py` uses the stdlib
# `uuid.uuid7()` (3.14+); the project pins a single minor, so the base image and
# `requires-python` must move together.

FROM docker.io/library/python:3.15-slim AS builder

# The uv binary, pinned to the exact release this lockfile was generated with.
COPY --from=ghcr.io/astral-sh/uv:0.13.15 /uv /bin/uv

# The base image already provides the interpreter; never download another.
ENV UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never

WORKDIR /app

# Dependencies install before the source is copied, so an ordinary Python edit
# reuses the cached dependency layer.
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY app ./app
RUN uv sync --frozen --no-dev


FROM docker.io/library/python:3.15-slim AS runtime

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
COPY --from=builder /app/.venv /app/.venv
COPY app ./app
COPY voices ./voices
COPY alembic.ini ./alembic.ini
COPY alembic ./alembic
COPY docker-entrypoint.sh ./docker-entrypoint.sh
COPY main.py ./main.py
RUN chmod +x /app/docker-entrypoint.sh \
    && chown -R readflow:readflow /app /rendered-audio

USER readflow
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/health', timeout=4)"
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
