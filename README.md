# ReadFlow

ReadFlow is a private, single-machine application for turning long documents into
streaming speech. It combines a FastAPI/Postgres application server, a React +
TypeScript PWA, and a separately managed
[audio.cpp](https://github.com/0xShug0/audio.cpp) inference service.

The application server owns accounts, folders, jobs, scheduling, durable media,
progress, and browser APIs. audio.cpp owns model loading, inference, CUDA, and
idle model unloading. The browser never talks to audio.cpp directly.

## Highlights

- Long-form text ingestion with lazy, sentence-aware chunking
- Fair, listener-aware scheduling with one inference request at a time
- Four selectable Qwen3-TTS Base packages:
  - 0.6B Q8_0 (recommended default)
  - 0.6B BF16
  - 1.7B Q8_0
  - 1.7B BF16
- Bundled example voices and private, account-owned reference voices
- Chunk-level durable audio, retries, reprocessing, and take selection
- Browser-native streaming through fragmented MP4, MediaSource, and a bounded
  playback window
- Nested library folders, trash, progress, continuous play, and background
  playback
- Username/password accounts with server-side sessions and admin-managed users
- Postgres persistence and rootless Podman/Compose deployment

ReadFlow is intentionally a single-host system: one database, one API process,
one scheduler, and one audio.cpp inference service. It does not use Redis,
Celery, or a distributed queue.

## Architecture

```text
Browser / installed PWA
        |
        | authenticated HTTP + WebSocket
        v
ReadFlow web + API
  - accounts and sessions
  - jobs, folders, progress, trash
  - chunk planner and scheduler
  - durable WAV / fragmented MP4 media
  - playback manifests and live events
        |
        | private HTTP, one bounded request at a time
        v
audio.cpp
  - Qwen package discovery
  - voice-clone inference
  - model switching and cache ownership
  - five-minute idle unload
        |
        v
NVIDIA GPU or CPU backend
```

A synthesis result is accepted only after ReadFlow has bounded the response and
validated that it is a plausible PCM WAV. ReadFlow then keeps the lossless WAV,
derives waveform peaks, and packages the chunk as an AAC fragmented-MP4 segment.
The existing WebSocket notification → authenticated segment fetch → MediaSource
append path remains the playback contract.

## Quick Start: Containers

### 1. Configure

```bash
cp .env.example .env
```

Set strong Postgres credentials in `.env`. The GPU stack requires a working
NVIDIA CDI setup for rootless Podman or equivalent GPU support in Docker.

### 2. Install the four model packages

The model files are not baked into an image. Install them into the directory
selected by `READFLOW_AUDIO_CPP_MODELS_DIR` (default:
`./data/audio-cpp-models`):

```bash
make install-models
```

`deploy/audio-cpp/install-models.sh` runs the pinned audio.cpp package manager,
installs the exact package IDs in `deploy/audio-cpp/models.lock`, and verifies
each GGUF checksum. It is idempotent: valid installed files are only verified.
The four packages require roughly 11.4 GB of disk space in total.
`deploy/audio-cpp/server.json` registers those exact files under the stable remote
IDs used by ReadFlow; both Compose profiles mount it read-only.

### 3. Start

GPU-backed audio.cpp:

```bash
podman compose -f compose.yml up -d
```

CPU-backed audio.cpp:

```bash
podman compose -f compose.cpu.yml up -d
```

Open `http://localhost:8080`. The first visit creates the administrator at
`/setup`.

The Compose stacks expose only the web service. Postgres, the API, and audio.cpp
share a private network. The API waits for Postgres and audio.cpp health checks,
but audio.cpp `/health` only proves that the process is reachable; the first
real request still performs lazy model loading.

## Local Development

### Requirements

- Python 3.15 and [uv](https://docs.astral.sh/uv/)
- Bun 1.4+ (Node 26 is only needed for the Vitest and Playwright CLIs; see `web/.node-version`)
- ffmpeg
- Postgres 18, or Podman/Docker so `scripts/dev.sh` can start it
- Podman or Docker for the pinned audio.cpp container, plus its four locked model
  packages (`make install-models`) for real synthesis

Install ReadFlow dependencies:

```bash
make install
```

The API environment is CPU-only and does not install Torch, Qwen, CUDA, or
FlashAttention. Those dependencies belong exclusively to the pinned audio.cpp
container.

Run the API and web development servers:

```bash
scripts/dev.sh             # starts the pinned audio.cpp container too
scripts/dev.sh --fake      # deterministic inference; no audio.cpp required
```

The real provider is a container `scripts/dev.sh` owns the same way it owns the
Postgres one: it pulls the pinned image, mounts `deploy/audio-cpp/server.json`
as the registry and `READFLOW_AUDIO_CPP_MODELS_DIR` read-only, publishes it on
loopback, reuses it on the next start, and removes it with
`scripts/dev.sh stop --with-audio`. It refuses to start when a locked package is
missing instead of failing the first request. A `READFLOW_AUDIO_CPP_URL` that is
not loopback is treated as an external service and is never started or stopped
by the script; the Compose files use the private service name
`http://audio-cpp:8080` instead.

Useful commands:

```bash
scripts/dev.sh status
scripts/dev.sh logs
scripts/dev.sh restart
scripts/dev.sh stop
```

## Models

The persisted model ID on each job is stable and separate from audio.cpp's
request alias. The catalog lives in `server/app/synthesis/catalog.py` and is
exposed at `GET /api/models`.

| ReadFlow package ID | audio.cpp request ID | Notes |
|---|---|---|
| `qwen3_tts_0_6b_base_q8_0` | `qwen3-0.6b-q8` | Recommended default; best measured headroom |
| `qwen3_tts_0_6b_base_bf16` | `qwen3-0.6b-bf16` | Full precision, slower and heavier |
| `qwen3_tts_1_7b_base_q8_0` | `qwen3-1.7b-q8` | Larger model, lower multi-listener headroom |
| `qwen3_tts_1_7b_base_bf16` | `qwen3-1.7b-bf16` | Slowest option; provided for deliberate comparison |

The UI shows maintainer-provided descriptions and warnings without silently
substituting one package for another. The scheduler may preserve bounded model
or voice affinity, but urgent listener work can preempt at every completed
chunk boundary.

## Voices

A voice is a reference recording plus its exact transcript. Every voice is
owned by one account, including the bundled examples:

```text
<READFLOW_MEDIA_DIR>/users/<user-id>/voices/<voice-id>/
  ref.wav        reference audio (mono 24 kHz PCM recommended)
  ref.txt        the exact transcript
  meta.json      description and model assignment (a mirror of the database)
```

The repository ships the `suzy` and `howard` example folders under
`server/voices/`. They are **templates**: each account receives its own copy
exactly once (at account creation, or at startup for accounts that predate the
feature), and that copy can be edited, re-recorded or deleted like any other
voice. It is never recreated after deletion.

Voices are managed at **Settings → Voices**: record with the microphone or
upload audio, type the exact transcript, and choose which models the voice may
be used with. The client re-encodes recordings/uploads to mono PCM WAV, so the
server only validates one format. Reference audio is validated for size, PCM
WAV structure, and a 3–60 second duration (about 30 seconds is recommended for
the Qwen3-TTS models). The server enforces the model assignment when a job is
created or its voice is changed. Source text, transcripts, and reference audio
are never included in inference error logs.

Account settings (remembered model/voice, skip steps, playback speed,
continuous play and the reader display preferences) live on the account and are
edited at **Settings → Playback**; the reader's settings dialog is the same
controls. The streaming buffer window stays device-local because it depends on
the device's memory.

## Scheduling and Failure Semantics

- Backend chunking and ranking remain authoritative.
- audio.cpp dispatch is one chunk per request. ReadFlow does not claim batching
  or enable experimental parallel jobs.
- Active listeners below the target buffer outrank background work.
- Folder successors can be warmed without outranking an urgent listener.
- Explicit job pause stops generation; pausing browser playback does not.
- A timeout is ambiguous because an HTTP disconnect does not prove GPU work was
  cancelled. The chunk is requeued without consuming its permanent failure
  budget, and the provider circuit breaker prevents overlapping retries.
- Invalid, oversized, empty, truncated, or implausibly long WAV responses are
  rejected with sanitized errors.
- ReadFlow does not inspect local CUDA allocators, restart audio.cpp to recover
  VRAM, or claim remote GPU telemetry. audio.cpp is configured with
  `--idle-unload-ms 300000` and `--max-loaded-models 1`.

## Durable Storage

Postgres stores accounts, sessions, jobs, chunks, folders, progress, settings,
and voice metadata. Rendered audio and reference voices live under
`READFLOW_MEDIA_DIR`, which is mandatory:

```text
<READFLOW_MEDIA_DIR>/users/<user-id>/audio/<job-id>/chunks/...
<READFLOW_MEDIA_DIR>/users/<user-id>/voices/<voice-id>/...
```

Chunk files are derived from `(user id, job ID, chunk index, version)`, written
through an fsynced temporary file and atomic rename, and retained until the user
purges the job. A startup census and fail-closed mass-loss guard prevent a mis-mounted media
root from requeueing an entire library.

Backups:

```bash
scripts/backup.sh
scripts/backup.sh --compose
```

The admin UI also exposes an authenticated Postgres backup endpoint.

## Testing

Fast project checks:

```bash
make test
make lint
make typecheck
```

Focused commands:

```bash
cd server
uv run --no-sync pytest -q --no-cov

cd ../web
bun run lint
bun run typecheck
bun run test:run
bun run test:e2e
```

The normal server suite uses the deterministic fake provider. The opt-in real
server test expects a reachable audio.cpp instance:

```bash
READFLOW_ENABLE_REAL_MODEL_TESTS=1 \
READFLOW_AUDIO_CPP_URL=http://127.0.0.1:8083 \
make test-real-model
```

Real acceptance also includes browser playback at 1× and 1.25×, cross-chapter
append behavior, reconnect reconciliation, and operational verification that
model VRAM returns near baseline after audio.cpp's idle interval.

## Deployment

- `compose.yml`: NVIDIA/CUDA audio.cpp stack
- `compose.cpu.yml`: CPU audio.cpp stack
- `deploy/quadlet/`: rootless Podman systemd units
- `server/Dockerfile`: one CPU-only ReadFlow API image
- `web/Dockerfile`: static SPA served by Caddy, proxying `/api` and `/api/ws`

The audio.cpp image is pinned by digest in `.env.example`, Compose, and the
Quadlet unit. Change that pin only with real synthesis, response-validation,
playback, and idle-unload verification.

Quadlet installation details are in `deploy/quadlet/README.md`. The API unit
requires and starts after both Postgres and audio.cpp. Model storage is mounted
read-only into the long-running inference container.

## API Overview

Public/auth bootstrap:

- `GET /health`
- `GET /api/auth/session`
- `POST /api/auth/setup`
- `POST /api/auth/login`
- `POST /api/auth/logout`

Authenticated application APIs:

- `GET /api/models`
- `GET|POST /api/voices`
- `PATCH|DELETE /api/voices/{voice_id}`
- `PUT /api/voices/{voice_id}/reference`
- `GET /api/voices/{voice_id}/reference`
- `GET|PUT /api/settings`
- `POST /api/jobs`
- `GET /api/jobs/{job_id}`
- `GET /api/jobs/{job_id}/manifest`
- `GET /api/jobs/{job_id}/chunks/init`
- `GET /api/jobs/{job_id}/chunks/{index}`
- `GET /api/jobs/{job_id}/download`
- library, folder, trash, progress, and playback endpoints
- `WS /api/ws`

Admin APIs expose users, queue inspection, scheduler/runtime state, safe runtime
knobs, provider reset, and backups. Obsolete local device, local VRAM, warm, and
evict controls are not presented by the UI; inference lifecycle belongs to
audio.cpp.

## Repository Layout

```text
server/                 FastAPI application, migrations, tests, voice templates
web/                    React/TypeScript/Vite PWA and Playwright tests
deploy/audio-cpp/       package lock and idempotent model installer
deploy/quadlet/         rootless Podman systemd units
scripts/                development, backup, smoke, and diagnostic tools
compose.yml             GPU deployment
compose.cpu.yml         CPU deployment
```

## Non-goals

- Distributed inference or multi-worker GPU scheduling
- Redis/Celery
- Browser access to audio.cpp
- Automatic transcription of voice references
- User deletion (accounts are disabled instead)
- 2FA, OAuth/OIDC, email reset, or JWT sessions
- Fabricated remote GPU/VRAM telemetry
- A permanent local-Python Qwen fallback
