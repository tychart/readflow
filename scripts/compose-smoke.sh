#!/usr/bin/env bash
#
# Fast container smoke test for the ReadFlow api image.
#
# Boots the image with the fake provider (no GPU, no model download) and checks
# that it starts, reports healthy, and has every built-in voice baked in. This
# catches the failure modes that are invisible in `docker build`: a broken venv,
# a missing voices directory, a bad entrypoint.
#
#   scripts/compose-smoke.sh                       # default published image
#   scripts/compose-smoke.sh readflow-api:flash    # any local image
#   scripts/compose-smoke.sh my-image 18099        # custom host port
#
set -euo pipefail

IMAGE="${1:-${READFLOW_API_IMAGE:-ghcr.io/tychart/readflow-api:latest}}"
PORT="${2:-18099}"
CONTAINER="readflow-smoke-$$"

if command -v docker >/dev/null 2>&1; then
  ENGINE="docker"
elif command -v podman >/dev/null 2>&1; then
  ENGINE="podman"
else
  echo "error: neither docker nor podman is installed" >&2
  exit 1
fi

cleanup() { "$ENGINE" rm -f "$CONTAINER" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "==> starting $IMAGE with the fake provider (no GPU)"
# READFLOW_MEDIA_DIR is required (there is no temp-dir fallback): the server
# refuses to start without it, so the smoke run has to supply one.
"$ENGINE" run -d --name "$CONTAINER" -p "${PORT}:8000" \
  -e READFLOW_TTS_PROVIDER=fake \
  -e READFLOW_SCHEDULER_AUTOSTART=false \
  -e READFLOW_MEDIA_DIR=/app/server/.media \
  "$IMAGE" >/dev/null

echo "==> waiting for /health on 127.0.0.1:${PORT}"
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    break
  fi
  if ! "$ENGINE" ps --quiet --filter "name=^${CONTAINER}$" | grep -q .; then
    echo "error: container exited during startup" >&2
    "$ENGINE" logs "$CONTAINER" >&2 || true
    exit 1
  fi
  sleep 1
done

health="$(curl -fsS "http://127.0.0.1:${PORT}/health")"
echo "    /health -> ${health}"
case "$health" in
  *'"status":"ok"'*) ;;
  *) echo "error: unexpected /health payload" >&2; exit 1 ;;
esac

# The voice registry fails fast when a voice directory is incomplete, so the
# files being present in the image is the thing worth asserting here. (The
# `/api/voices` route requires a session since accounts landed, so querying it
# would only test the auth gate.)
echo "==> checking the built-in voices are baked into the image"
for expected in suzy howard; do
  for file in ref.wav ref.txt meta.json; do
    if ! "$ENGINE" exec "$CONTAINER" test -f "/app/server/voices/$expected/$file"; then
      echo "error: voice '$expected' is missing $file in the image" >&2
      exit 1
    fi
  done
done

echo "==> OK: $IMAGE starts, is healthy, and has the built-in voices"
