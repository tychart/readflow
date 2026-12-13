# syntax=docker/dockerfile:1.7

FROM docker.io/library/ubuntu:24.04 AS builder

ENV DEBIAN_FRONTEND=noninteractive \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl python3.12 python3.12-venv \
    && rm -rf /var/lib/apt/lists/* \
    && curl -LsSf https://astral.sh/uv/install.sh | sh
ENV PATH="/root/.local/bin:${PATH}"

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY app ./app
RUN uv sync --frozen --no-dev

FROM docker.io/library/ubuntu:24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    PATH="/app/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ffmpeg libsndfile1 postgresql-client python3.12 \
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
