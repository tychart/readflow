#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
LOCK_FILE=${READFLOW_AUDIO_CPP_MODELS_LOCK:-"$ROOT/deploy/audio-cpp/models.lock"}
MODELS_DIR=${READFLOW_AUDIO_CPP_MODELS_DIR:-"$ROOT/data/audio-cpp-models"}
CONTAINER_ENGINE=${CONTAINER_ENGINE:-podman}
IMAGE=${READFLOW_AUDIO_CPP_IMAGE:-ghcr.io/0xshug0/audio.cpp@sha256:57af55e5b1d8a5e5eec4bedefaf635a506ee900bd3c7f70f6bda50f36831be37}

command -v "$CONTAINER_ENGINE" >/dev/null || {
  echo "error: $CONTAINER_ENGINE is required" >&2
  exit 1
}
command -v sha256sum >/dev/null || {
  echo "error: sha256sum is required" >&2
  exit 1
}
[[ -f "$LOCK_FILE" ]] || {
  echo "error: model lock file not found: $LOCK_FILE" >&2
  exit 1
}

mkdir -p "$MODELS_DIR"
MODELS_DIR=$(cd -- "$MODELS_DIR" && pwd)

while read -r package_id expected_sha filename extra; do
  [[ -z "${package_id:-}" || "$package_id" == \#* ]] && continue
  if [[ -n "${extra:-}" || -z "${filename:-}" ]]; then
    echo "error: malformed entry in $LOCK_FILE: $package_id $expected_sha $filename ${extra:-}" >&2
    exit 1
  fi

  installed=$(find "$MODELS_DIR" -type f -name "$filename" -print -quit)
  if [[ -n "$installed" ]] && echo "$expected_sha  $installed" | sha256sum --check --status; then
    printf 'verified %s\n' "$package_id"
    continue
  fi

  printf 'installing %s into %s\n' "$package_id" "$MODELS_DIR"
  "$CONTAINER_ENGINE" run --rm --userns=keep-id \
    -v "$MODELS_DIR:/models:Z" \
    "$IMAGE" model-manager install "$package_id" \
    --overwrite --models-root /models

  installed=$(find "$MODELS_DIR" -type f -name "$filename" -print -quit)
  if [[ -z "$installed" ]]; then
    echo "error: $package_id did not install $filename" >&2
    exit 1
  fi
  echo "$expected_sha  $installed" | sha256sum --check --status || {
    echo "error: checksum mismatch for $installed" >&2
    exit 1
  }
  printf 'verified %s\n' "$package_id"
done <"$LOCK_FILE"
