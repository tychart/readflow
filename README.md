# ReadFlow

ReadFlow is a single-repo long-form text-to-speech application built around the official Qwen3-TTS backend, a custom FastAPI server, and a custom React/Vite frontend.

The project is optimized for a private single-machine setup where one GPU serves many queued narration jobs through one centralized scheduler and one batched synthesis path.

## What This Repo Is

ReadFlow is intentionally opinionated:

- one backend service
- one frontend app
- one loaded Qwen model at a time
- one GPU synthesis loop
- Postgres for accounts, jobs, folders, listening progress and sessions
  (an in-memory adapter remains for tests and `dev.sh --memory`)
- username + password accounts (first-run setup creates the admin)
- rendered audio on a volume, kept until the user purges it
- no Redis, no Celery, no ORM, no JWT

The core design goal is not “lowest single-request latency.” It is:

1. good long-form audio quality
2. enough aggregate throughput to sustain listening via batching
3. predictable GPU behavior
4. simple operations and debuggability

## Current Status

The repo currently contains:

- a FastAPI backend with job management, chunk planning, scheduling, voice registry, model lifecycle management, media packaging, and WebSocket updates
- a React frontend with Library, Reader, and Admin pages
- a real Qwen provider using the official SDK usage pattern
- a fake provider for fast deterministic local tests
- unit, integration, browser smoke, lint, and typecheck coverage

Local development is two commands. Postgres is started (and migrated) for you
if `DATABASE_URL` points at loopback; use `--memory` to skip it entirely:

```bash
make install            # one-time portable CPU profile: uv + bun
# Or, on a supported Ampere-or-newer NVIDIA workstation:
make install-cuda       # locked CUDA + prebuilt flash-attn profile
scripts/dev.sh          # api + web, Postgres auto-started and migrated
scripts/dev.sh --memory # api + web, nothing persisted (local account: local / readflow-local-dev)
```

Dependencies are managed with the native toolchains: **uv** owns the backend
(`server/uv.lock`, `server/pyproject.toml`) and **bun** owns the frontend
(`web/bun.lock`, `web/package.json`). Containers are for deployment and validation,
not the day-to-day loop — see [Container Deployment](#container-deployment). The
`bun run` aliases mirror the Make targets if you prefer to stay in the JS toolchain:
`bun run setup` (setup) and `bun run dev` (run the stack).

That starts the API (uvicorn `--reload`, real Qwen3-TTS by default) and the Vite dev server
with HMR, waits until the API is ready **before** exposing Vite's proxy, then follows their
logs. This prevents an already-open browser tab from logging harmless proxy connection refusals
while it reconnects during a restart. Ctrl-C stops both. Use `scripts/dev.sh --fake` for
instant, GPU-free runs.

### Native Qwen prerequisites (Fedora)

The `qwen-tts` dependency imports Python's `sox` wrapper at startup. The app's media pipeline
uses ffmpeg, but that wrapper still probes the **system** `sox` executable and otherwise emits a
misleading warning on every API start. Install it once outside the Python environment:

```bash
sudo dnf install sox
```

Choose exactly one uv runtime profile before the first native run:

```bash
make install            # portable CPU Torch profile (the default)
make install-cuda-sdpa  # supported NVIDIA GPU, PyTorch SDPA
make install-cuda       # supported NVIDIA GPU, SDPA + prebuilt FlashAttention 2
```

The CUDA profile resolves the exact official prebuilt flash-attn wheel recorded in
`server/uv.lock`. It matches Linux x86-64, Python 3.12, PyTorch 2.9, CUDA 12.8 and the C++11 ABI
used by the pinned Torch wheel, so it does **not** compile flash-attn. CPU and CUDA Torch wheels
come from their respective explicit PyTorch indexes and are both lockfile-managed by `uv sync`.
`dev.sh` never guesses or changes a selected profile; after setup it launches with
`uv run --no-sync`, so a restart never mutates `site-packages`.

Container images already include `sox`, and the `-flash` image installs the same lockfile-managed
CUDA + flash profiles.

Vite binds `0.0.0.0`, so a phone or tablet on the same network can open the URL the script
prints (`--localhost` restricts it to loopback-only). The API stays on loopback and is
reached through Vite's `/api` proxy, so nothing else needs a LAN bind.

`web/vite.config.ts` proxies `/api` and `/api/ws` to the backend, so the browser session is
same-origin with no extra setup.

## Progressive Web App

ReadFlow is installable as a PWA. Its service worker intentionally precaches
only the static application shell (HTML, JavaScript, CSS, icons and manifest):
authenticated API data and rendered audio stay network-only. That avoids stale
job state, retained private media and unbounded device storage.

A downloaded new release waits for the listener to choose it. The app shows a
small bottom-center **New version available · Reload** action; it never reloads
and tears down active MediaSource playback automatically. On phone readers the
control sits above the transport dock.

PWA service workers require a secure origin. `localhost` is a browser exception;
for phone testing through `scripts/dev.sh`, use the existing HTTPS reverse proxy
that forwards to Vite and set `HOST_URL` in `.env` if Vite needs to allow that
hostname. The PWA worker is enabled in development as well as production.

Installing a browser PWA improves startup and resume behavior, but does not
guarantee that a locked phone will keep JavaScript, WebSockets, fetches or
MediaSource appending alive. The reader reconciles state when it resumes; a
hard screen-off playback guarantee requires a native mobile audio path.

## Features

- **Library**: ordered, nestable folders that are also playable collections;
  single-parent membership; drag-to-reorder in an Organize mode with
  multi-select, bulk move/read/delete, global search and a read-state filter
- **Trash**: deleting a folder moves its whole subtree to the trash and Restore
  brings it back; permanent deletion is a separate, confirmed action
- **Listening progress** per job: heard chunks, a progress bar, resume position,
  mark read/unread (whole job, from a chunk, or per chunk) — all server-derived
- **Continuous play**: finishing a job in a folder opens and plays the next job
  in order; the next job's buffer is warmed by the scheduler
- **App-level player**: listening survives navigation, with a mini-player on the
  library and admin pages
- Create jobs from pasted text or `.txt` upload (into the open folder)
- Shared backend queue for all jobs
- Reader view with chunk-by-chunk buffered playback
- Reader navigation built for book-length jobs:
  - a whole-document waveform playbar (the overview)
  - a **chunk conveyor** below it — a fixed-playhead strip that you drag or flick
    to scrub, with the chunk under the playhead named and timestamped
  - a **jump control on every chunk** in the text, so you can jump straight to a
    location without touching the playbar
  - **−10s / +10s** skip buttons
  - **playback speed** with one-tap presets (0.75×–2×) plus a slider and numeric
    input, in the reader settings panel and remembered per device
  - **page-wide keyboard shortcuts** (Space/K, arrows, J/L, `[` / `]` for
    previous/next job) with a shortcuts guide
  - a **job stepper** ("Job 3 of 8") and an **up-next** chip with a
    continuous-play toggle
  - a **settings hub** (Playback / Reading / Library / Keyboard) where
    preferences are saved per device
  - a **phone bottom dock** that puts the transport and conveyor in the thumb zone
  - the open **job's title in the header**, fading in as the playbar compacts so
    the document keeps its name once the heading has scrolled away
- Installable PWA with explicit, non-disruptive updates and static-shell offline support
- WebSocket-driven live job and admin updates
- Built-in server-side voices discovered from `server/voices/`
- Voice switching for future chunks only
- Playback-aware scheduler prioritization
- Dynamic batching with VRAM-aware backoff
- Idle model eviction from VRAM
- Manual warm and evict actions from the admin page
- Durable, atomically-written fragmented MP4 media on a configured media volume
- Fast mocked tests and gated real-model tests

## Accounts, storage and backups

- **First run**: open the app and create the administrator at `/setup`. That
  route only exists while the install has no accounts.
- **Accounts** are admin-created (Admin → Users). There is no self-service
  registration and no email: passwords are reset by an admin. Disabling an
  account or resetting its password revokes its sessions and live sockets.
- **Storage**: `DATABASE_URL` selects Postgres. Unset (or `dev.sh --memory`)
  keeps everything in process memory, which is what the unit tests use.
  Schema changes are Alembic migrations and run automatically in the container
  entrypoint (`alembic upgrade head` is idempotent).
- **Backups**:

  ```bash
  scripts/backup.sh              # pg_dump -Fc into $BACKUP_DIR (default ./backups)
  scripts/backup.sh --compose    # dump through the running compose `pg` container
  scripts/backup.sh --retention 7
  ```

  Files are `0600`, named `readflow-YYYYmmddTHHMMSSZ.dump`, and the newest
  `$BACKUP_RETENTION` are kept. Restore with
  `pg_restore --clean --if-exists -d readflow <file>.dump`. The same dump is
  available to an admin from the UI (Admin → Users → Download backup).
- **Containers**: `compose.yml` runs `pg` + `api` + `web` (`compose.cpu.yml` for
  no GPU); the images publish to GHCR. See `deploy/quadlet/README.md` for a
  systemd/Podman install without compose.

## Main Limitations

- Jobs are in memory only and are lost on restart
- No auth or multi-user isolation (one seeded local user in every row)
- Storage is in memory behind a database seam; no real database yet
- No user-uploaded voices in v1
- No model switching mid-job
- No word-level highlighting
- No cleanup daemon for temp media
- The scheduler is single-process and single-model by design
- Real-model tests require CUDA to be visible to PyTorch in the current shell

## Architecture

### High-level flow

1. A user creates a job from text or a `.txt` upload.
2. `JobManager` stores the job in memory.
3. `ChunkPlanner` lazily emits natural-language chunks.
4. `SchedulerService` ranks renderable chunks across all jobs.
5. `SynthesisWorker` requests a batch from the provider.
6. `QwenProvider` loads the model lazily, builds or reuses voice clone prompts, and calls the official Qwen batch generation path.
7. `MediaStore` packages generated WAV audio into `fMP4 + AAC` segments via `ffmpeg`.
8. The backend exposes a manifest plus chunk URLs.
9. The frontend appends segments through `MediaSource` and updates the UI from live HTTP + WebSocket state.

### Backend construction

The backend lives in `server/` and is centered around [server/app/core/app.py](/home/tychart/projects/readflow/server/app/core/app.py), [server/app/core/services.py](/home/tychart/projects/readflow/server/app/core/services.py), and [server/app/api/router.py](/home/tychart/projects/readflow/server/app/api/router.py).

Important subsystems:

- `JobManager`: owns job lifecycle, chunk state, voice changes, playback progress, and completion state
- `ChunkPlanner`: lazily splits long text into startup, safety, and steady-state chunks
- `SchedulerService`: ranks work by playback urgency and builds the next batch
- `ModelManager`: tracks unloaded/loading/warm/busy/evicting state and handles idle VRAM eviction
- `SynthesisWorker`: runs one batch at a time, retries once on OOM by shrinking the batch, and packages audio for the browser
- `QwenProvider`: uses the official `Qwen3TTSModel.from_pretrained(...)`, `create_voice_clone_prompt(...)`, and `generate_voice_clone(...)` flow
- `VoiceRegistry`: scans `server/voices/<voice_id>/ref.wav`, `ref.txt`, and `meta.json`
- `MediaStore`: owns every rendered-audio path and writes the WAV, peaks and segments atomically
- `TelemetryService`: exposes recent batches, queue depth, model state, idle deadline, and OOM count

### Scheduler behavior

The scheduler operates on chunk tasks, not whole jobs.

Today it prioritizes work in this order:

1. active listening jobs under the target buffer
2. active listening jobs with healthy buffer (they still render to the end)
3. queued inactive jobs
4. paused jobs are excluded

By default every non-paused job renders its **whole text**; only `pause` stops
production. An Admin can opt into a lookahead cap with `render_ahead_seconds`
(0 = unlimited), and a single job can opt out of that cap from the reader
("Render rest now").

Batch construction is grouped by:

- model id
- language
- voice id
- rough length bucket

That last point matters. The current real Qwen integration intentionally batches only one voice at a time so it can follow the same prompt-reuse shape that was already validated in the external benchmark scripts.

### Model lifecycle

The default provider is the real Qwen provider:

- model: `Qwen/Qwen3-TTS-12Hz-0.6B-Base`
- device map: `cuda:0`
- dtype: `torch.bfloat16`
- attention: `flash_attention_2`

The model is loaded lazily on demand, remains warm while the scheduler is using it, and is evicted after `idle_unload_seconds` of inactivity. The default is 300 seconds.

ReadFlow also exposes manual warm and evict operations in the admin UI and via the admin API.

### Frontend construction

The frontend lives in `web/` and uses:

- React 19
- TypeScript
- Vite
- Tailwind CSS v4
- Zustand

Important frontend pieces:

- [web/src/app/App.tsx](/home/tychart/projects/readflow/web/src/app/App.tsx): shell and routing
- [web/src/features/library/LibraryPage.tsx](/home/tychart/projects/readflow/web/src/features/library/LibraryPage.tsx): folders, ordered playback, search and trash
- [web/src/features/reader/ReaderPage.tsx](/home/tychart/projects/readflow/web/src/features/reader/ReaderPage.tsx): playback, future-voice selection, chunk status
- [web/src/features/reader/reader-model.ts](/home/tychart/projects/readflow/web/src/features/reader/reader-model.ts): pure reader derivations (patch merging, playback model, timeline slots)
- [web/src/features/reader/conveyor-physics.ts](/home/tychart/projects/readflow/web/src/features/reader/conveyor-physics.ts): pure conveyor gesture physics and layout
- [web/src/features/reader/PlaybackSpeedControl.tsx](/home/tychart/projects/readflow/web/src/features/reader/PlaybackSpeedControl.tsx): playback speed presets, slider and input (inside the settings panel)
- [web/src/components/ChunkConveyor.tsx](/home/tychart/projects/readflow/web/src/components/ChunkConveyor.tsx): the fixed-playhead scrub strip
- [web/src/components/NavbarJobTitle.tsx](/home/tychart/projects/readflow/web/src/components/NavbarJobTitle.tsx): the open job's title in the header (fades in with the playbar)
- [web/src/state/reader-settings.ts](/home/tychart/projects/readflow/web/src/state/reader-settings.ts): device-local reader preferences
- [web/src/features/admin/AdminPage.tsx](/home/tychart/projects/readflow/web/src/features/admin/AdminPage.tsx): runtime tuning and model controls
- [web/src/hooks/useAppBootstrap.ts](/home/tychart/projects/readflow/web/src/hooks/useAppBootstrap.ts): initial data load and WebSocket wiring
- [web/src/lib/media-source.ts](/home/tychart/projects/readflow/web/src/lib/media-source.ts): `MediaSource`/`SourceBuffer` append logic

The frontend is intentionally thin. It does not own planning or scheduling policy. It fetches server state, subscribes to events, and sends user intent.

## Repository Layout

```text
repo/
  server/
    app/
      api/
      chunking/
      core/
      jobs/
      media/
      scheduler/
      schemas/
      synthesis/
      telemetry/
      voices/
    tests/
    voices/
      suzy/
      howard/
    main.py
    pyproject.toml
  web/
    src/
      app/
      features/
      hooks/
      lib/
      state/
      types/
    e2e/
    package.json
    vite.config.ts
  Makefile
  README.md
```

## Voice Assets

The backend will fail fast if built-in voices are missing or incomplete.

Each voice folder must contain:

```text
server/voices/<voice_id>/
  ref.wav
  ref.txt
  meta.json
```

Current built-in voices in this repo:

- `suzy`
- `howard`

`meta.json` is used for display metadata. `ref.wav` and `ref.txt` are used to build the reusable Qwen voice-clone prompt.

## Runtime Ramifications and Tradeoffs

This architecture is simple on purpose, but that simplicity has consequences.

### Good consequences

- Much easier to reason about than multi-worker GPU inference
- More predictable VRAM behavior
- Easier to debug queueing, playback, and voice switching
- Good fit for a single personal workstation

### Cost of that simplicity

- One synthesis loop means no horizontal scaling inside one process
- Jobs disappear when the process restarts
- Runtime config changes are in memory, not persisted
- Browser work needs both dev servers; `scripts/dev.sh` starts them together

### Setup implication: `flash-attn`

`flash-attn` is an **optional** CUDA extension that speeds up the attention layer.
When it is absent the provider falls back to PyTorch's SDPA implementation,
so the app works on development machines without CUDA.

For a native Fedora CUDA install, use `make install-cuda` (or
`uv sync --group dev --extra cuda --extra flash` inside `server/`). The `cuda` profile selects the
CUDA 12.8 Torch index and the `flash` extra resolves the verified wheel from the lockfile rather
than compiling the extension, so Fedora's modern system GCC is not involved. The default container
image uses the CUDA/SDPA profile; its `-flash` variant adds the same lockfile-managed wheel. See
[Container Deployment](#container-deployment).

`torch` is pinned to `2.9.0` in `server/pyproject.toml` so the prebuilt flash-attn
wheel matches (CUDA 12.8 + `cu12torch2.9`). Changing that pin means re-checking that a
matching flash-attn wheel exists.

## Requirements

### For the mocked and normal test workflow

- Python 3.12+
- `uv`
- `bun` — package manager and script runner for everything JS/TS
- Node 22+ — runtime for the Vite/Vitest/Playwright binaries that bun drives
- `ffmpeg`

### For the real Qwen runtime (native install)

- `sox` installed by the system package manager (`sudo dnf install sox` on Fedora)
- the portable CPU profile (`make install`) for CPU inference, or
- an Ampere-or-newer NVIDIA GPU with a working CUDA stack and enough VRAM for
  `Qwen/Qwen3-TTS-12Hz-0.6B-Base`, plus `make install-cuda-sdpa` or
  `make install-cuda`

### For the real Qwen runtime (Docker)

- Docker or Podman; use `compose.cpu.yml` without an NVIDIA runtime
- for the GPU stack: Docker with `nvidia-container-toolkit`, or Podman with CDI,
  and an Ampere-or-newer NVIDIA GPU with enough VRAM

The real provider uses CPU inference when its active Torch profile has no CUDA. The
opt-in real-model test suite requires CUDA to be visible and is therefore expected to
fail on the CPU profile.

## Container Deployment

ReadFlow ships as **two images**, with three api variants:

| Image | Contents |
|---|---|
| `ghcr.io/tychart/readflow-api` | CUDA, PyTorch SDPA — supported on Ampere-or-newer GPUs |
| `ghcr.io/tychart/readflow-api:<tag>-flash` | CUDA + prebuilt flash-attn — fastest supported path on Ampere-or-newer GPUs |
| `ghcr.io/tychart/readflow-api:<tag>-cpu` | CPU-only torch — no NVIDIA runtime needed |
| `ghcr.io/tychart/readflow-web` | Caddy serving the built SPA and proxying `/api` + `/api/ws` |

Caddy serves the SPA and the API from one origin, so the frontend keeps its relative
`/api/...` paths with no CORS and no build-time backend URL. All api variants bake in
the built-in voices and keep the model weights out of the image entirely.

### Run (published images)

```bash
cp .env.example .env          # optional overrides (tag, port, provider)
podman compose up -d          # or: docker compose up -d
```

Open <http://localhost:8080>. Compose pulls the images from GHCR, reserves the GPU for
the API, and mounts a named `hf-cache` volume at the Hugging Face cache. The model
downloads on first use and is reused across container updates — it is never baked into
the image.

Requirements on the host:

- Docker with `nvidia-container-toolkit`, or Podman with CDI
- an NVIDIA GPU with enough VRAM for `Qwen/Qwen3-TTS-12Hz-0.6B-Base`

If `podman compose up` fails with
`crun: cannot stat /usr/lib64/libEGL_nvidia.so.<version>`, the host CDI spec is stale
after a driver upgrade. Regenerate it once:

```bash
sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml
```

No NVIDIA GPU at all? Use the CPU stack (see below).

### Building and running from source

The same compose file builds locally, so you never need a wrapper script:

```bash
podman compose up -d --build        # builds both images from this checkout
```

`--build` is required on code changes; without it Compose reuses the existing image.
Override the local build variant through `.env`:

```bash
READFLOW_FLASH=1 podman compose up -d --build     # build the flash-attn api
```

### CPU stack (no GPU)

```bash
podman compose -f compose.cpu.yml up -d --build
```

Synthesising a book on a CPU is very slow, so this is mainly for trying the app out and
for UI work. For a fast UI-only stack that never loads a model:

```bash
READFLOW_TTS_PROVIDER=fake podman compose -f compose.cpu.yml up -d
```

### Image tags

| Tag | Meaning |
|---|---|
| `latest` | newest release |
| `1.2.3`, `1.2`, `v1.2.3` | a release (created by the `Release` workflow) |
| `-flash`, `-cpu` suffix | the corresponding api variant |
| `main`, `sha-<short>` | legacy: published by the old per-push pipeline, no longer produced |

The default api image does not include flash-attn and falls back to PyTorch SDPA. The
`-flash` image is the accelerated one; select it by overriding the image:

```bash
READFLOW_API_IMAGE=ghcr.io/tychart/readflow-api:latest-flash podman compose up -d
```

### Releases

Releases are deliberate: **nothing is published on a push to `main`** — main only runs
tests. Cut a release from the Actions tab:

> Actions → **Release** → *Run workflow* → pick `patch`, `minor` or `major`

One run does all of it, in order: compute the next `vX.Y.Z` from the newest tag, run
the full CI suite against that commit (a red commit cannot ship), build and push the
four images tagged `X.Y.Z`, `X.Y`, `vX.Y.Z` and `latest`, then create the annotated tag
and the GitHub Release.

Tagging and building share one run on purpose: a tag pushed by `GITHUB_TOKEN` does not
trigger other workflows, so a tag-only workflow would never start an image build.

```
newest tag v0.1.0 + bump=patch
  → tag      v0.1.1
  → images   readflow-api:0.1.1, :0.1.1-flash, :0.1.1-cpu, readflow-web:0.1.1
             (also 0.1, v0.1.1 and latest)
  → release  v0.1.1 + generated notes + the commit log since v0.1.0
```

The release assets are the deployment bundle (`compose.yml`, `compose.cpu.yml`,
`readflow.env.example`), so a released version can be downloaded and run without
cloning this repo:

```bash
gh release download v0.1.1 --pattern 'compose*.yml'
```

The env file is uploaded as `readflow.env.example` because GitHub strips a leading dot
from asset names (`.env.example` arrives as `default.env.example`). Generated notes only
list pull requests and this repo commits straight to `main`, so the release job appends
the commit subjects since the previous tag.

If image publishing fails, nothing is tagged. If the failure is in the final release
step, the tag exists and the image tags are already pushed — rerun the release notes
with `gh release create` rather than dispatching again (the next dispatch would compute
`v0.1.2`).

Every pull request **and every push to `main`** builds `web` and the CPU `api` image
and boots them against a real Postgres (`Container check`), so an image that builds but
cannot migrate fails on the commit that caused it instead of at the next release. The
CUDA variants are not built there: the multi-gigabyte torch layers would dominate every
run.

### Rootless Podman

Both the compose files and the quadlet units are rootless by default:

- nothing runs as root inside the containers (`USER readflow`, UID 10001), and the
  quadlet units are **user** services — use `loginctl enable-linger $USER` if the stack
  must start at boot;
- the api gets a private 2 GB `/dev/shm` (`shm_size` / `ShmSize`). The old `ipc: host`
  workaround is gone: it shared the host IPC namespace, which a rootless install does
  not need, and it left the shared-memory size up to the host;
- the quadlet stack joins a private `readflow` network and addresses services by
  container name (`readflow-pg`, `readflow-api`). Postgres publishes no port — note that
  `127.0.0.1` inside a container is that container, not the host;
- the only privileged port in the stack is Caddy's 80, and it is never bound on the
  host: the published port is 8080;
- named volumes (`hf-cache`, `media`, `pgdata`) are used everywhere, so Podman applies
  the SELinux labels itself and no `:z`/`:Z` is needed;
- the GPU is requested through CDI (`AddDevice=nvidia.com/gpu=all`, and compose's
  `deploy.resources.reservations.devices`), which is the rootless-friendly path.

The command-line walkthrough lives in [`deploy/quadlet/README.md`](deploy/quadlet/README.md).

### Why flash-attn needs no compiler

The CUDA profile selects the **PyTorch CUDA 12.8** index and flash-attn 2.8.3 publishes a
matching prebuilt `cu12torch2.9` wheel, so the api image installs flash-attn from that wheel and
builds in minutes. The stack is pinned in `server/pyproject.toml` (`torch==2.9.0`,
`torchaudio==2.9.0`) for exactly this reason — torch 2.11 is a CUDA 13 build with no
matching flash-attn wheel, which is what previously forced a ~1 hour source compile.

### Fast container check

```bash
scripts/compose-smoke.sh                     # or: make docker-smoke
```

Boots an api image with the fake provider (no GPU, no model download) and asserts it
reaches `/health` and exposes the built-in voices. Seconds, not minutes.

### How the images are built

`.github/workflows/release.yml` publishes to GHCR, and only when you dispatch it
(Actions → **Release** → patch/minor/major). A push to `main` publishes nothing; it
just runs tests. The release publishes `latest`, `X.Y.Z`, `X.Y`, `vX.Y.Z`, plus the
`-flash` and `-cpu` variants.

The api Dockerfile is multi-target: a shared Ubuntu 24.04 builder creates the venv (and
optionally enables the lockfile-managed `cuda` extra), and two runtime stages (`cuda` and `cpu`)
copy it. The builder deliberately matches the runtime distro so the copied venv's
interpreter path stays valid.

### Development workflow

| Activity | Command |
|---|---|
| Day-to-day dev (whole app, hot reload) | `scripts/dev.sh` |
| Day-to-day dev (backend only, CPU) | `uv sync --group dev --extra cpu && uv run --no-sync uvicorn main:app --reload` |
| Native CUDA + FlashAttention setup | `make install-cuda` |
| Real-model test (native) | `make test-real-model` |
| Run containers from source | `podman compose up -d --build` |
| Fast image check | `scripts/compose-smoke.sh` |
| Logs / stop | `make docker-logs` / `make docker-down` |

## Installation

Both halves at once:

```bash
make install
```

Or separately:

### Backend

```bash
cd server
uv sync --group dev --extra cpu

# Or on a supported NVIDIA GPU:
uv sync --group dev --extra cuda --extra flash
```

### Frontend

```bash
cd web
bun install
```

Bun owns everything JavaScript/TypeScript: `bun install`, `bun run`, `bunx`, and
`web/bun.lock`. uv owns everything Python: `uv sync`, `uv run`. There is no `package-lock.json`
and no root `node_modules` — the JS project lives entirely in `web/`.

## Running the Backend

The normal way to run the app locally is `scripts/dev.sh`:

```bash
scripts/dev.sh            # real Qwen3-TTS provider (default)
scripts/dev.sh --fake     # instant, no GPU, deterministic audio
```

To run the API on its own:

```bash
cd server
uv run uvicorn main:app --reload --port 8000
```

Notes:

- Startup validates the configured provider and required voice assets.
- With the default `qwen` provider, startup will fail if CUDA is not available.
- For fast mocked development or test-only backend runs, use `READFLOW_TTS_PROVIDER=fake`.

Example:

```bash
cd server
READFLOW_TTS_PROVIDER=fake uv run uvicorn main:app --reload --port 8000
```

## Running the Frontend

```bash
cd web
bun run dev
```

On its own this only serves the UI; `/api` requests need the backend on port 8000. For a
working browser session use `scripts/dev.sh`, which runs both halves and keeps the proxy
pointing at the API it started.

Ports are fixed at 8000 (api) and 5173 (web) because `web/vite.config.ts` compiles the
proxy target against 8000. `scripts/dev.sh` reports (and leaves alone) any process already
holding either port instead of guessing.

`scripts/dev.sh` serves the frontend on the LAN by default (Vite `--host 0.0.0.0`), which is
what makes the reader usable from a phone. The API is *not* exposed directly — it keeps
uvicorn's loopback default and LAN clients reach it only through Vite's `/api` proxy.

To reach the dev server on a hostname (a reverse proxy such as Caddy), name it — Vite
rejects any Host header it was not told about:

```bash
echo 'HOST_URL=readflow.example.com' >> .env   # repo root, gitignored
```

That file is shared: compose, `scripts/dev.sh` and Vite all read it, so
`DEV_PROVIDER=fake`, `DEV_WEB_HOST` or `READFLOW_*` overrides can live there too instead
of on every command line. Command-line switches win over the file.

Then proxy the whole site to `http://<dev-machine>:5173`. Caddy's `reverse_proxy` upgrades
WebSockets on its own, which is what keeps HMR working; `/api` stays on Vite's proxy, so no
second upstream is needed.

## Testing

The repo is set up so fast tests do not require the real Qwen model.

### Root commands

```bash
make test
make lint
make typecheck
make test-real-model
```

### What they do

- `make test`: web unit tests + mocked server tests
- `make lint`: Biome (lint + format check) + Ruff lint/format checks
- `make typecheck`: TypeScript + Pyright
- `make test-real-model`: opt-in real Qwen tests

### Web tests

```bash
cd web
bun run test:run        # vitest, one shot
bun run test:coverage   # vitest + v8 coverage
bun run test:e2e        # Playwright
```

### Web formatting and linting (Biome)

Biome is the only tool for formatting, linting and import organization; there is no ESLint
and no Prettier. The config lives at the repo root (`biome.jsonc`) so it also covers the
root `package.json`, the compose files and the CI workflows, while the binary stays in
`web/` (the only JS package) — which is why the scripts check `..` from `web/`.

```bash
cd web
bun run lint       # biome check ..          read-only; fails on lint or format drift
bun run lint:fix   # biome check --write ..  format, fix, organize imports
bun run ci         # biome ci ..             what CI runs
```

Install the `biomejs.biome` VS Code extension; `.vscode/settings.json` already makes it the
default formatter with format-on-save.

### Server tests

```bash
cd server
uv run pytest
```

### Real-model tests

```bash
cd server
READFLOW_ENABLE_REAL_MODEL_TESTS=1 uv run pytest -m real_model
```

These tests are intentionally gated. They attempt to load the actual Qwen model and will fail if CUDA is unavailable in the shell that launches them.

## CI

GitHub Actions currently runs three jobs:

- `web-ci`: lint, typecheck, unit tests, coverage
- `server-ci`: `uv sync`, Ruff, Pyright, pytest, coverage
- `e2e`: Playwright smoke coverage

The real-model GPU-backed tests are intentionally excluded from normal CI.

## Operational Notes

### Rendered media

Rendered audio lives under `READFLOW_MEDIA_DIR`, which is **required** — the
server refuses to start without it:

```text
$READFLOW_MEDIA_DIR/jobs/<job-id>/chunks/
  00000.wav            00000.m4s            00000.peaks.json
  00001_v1.wav         00001_v1.m4s         00001_v1.peaks.json
  init.mp4             (one per job)
```

Set it to a bind mount or a named volume. compose and the quadlet unit mount
their `media` volume at `/rendered-audio`; a native run should use an absolute
path you own (this page assumes nothing about where that is). There is
deliberately no temp-dir fallback: `/tmp` is a tmpfs on most distributions and
inside containers, so a reboot or a container recreate deletes the audio while
the database still says the chunks are rendered — and startup reconciliation
then re-renders the whole library. `scripts/dev.sh` refuses a root it cannot
write and warns when it resolves to tmpfs.

Each file is written to a temporary name in the same directory, flushed, and
renamed into place, so a file that exists is a file that is complete. Paths are
derived from `(job, index, version)` rather than stored in the database, which
means the media root can be moved between runs without invalidating anything.

On startup the server reconciles what the previous process left behind: chunks
interrupted mid-render, and takes whose audio (or the job's `init.mp4`) is
missing, go back in the queue. A finished chunk whose audio is intact is never
re-rendered, so a restart resumes exactly where rendering stopped. Nothing
prunes this directory yet; deleting a job from the trash removes its folder.

### Runtime config

The admin page can change runtime scheduling knobs such as:

- idle unload seconds
- target buffer seconds
- comfortable buffer seconds (priority only; it never stops rendering)
- render-ahead cap (0 = render every job to the end; this is the default)
- listener timeout seconds
- VRAM soft limit

These changes are in memory only. They are not persisted across restarts.

### Admin resource readings

Admin → Overview → **System resources** reports the server's resources, not
memory in the browser. Green bars show total usage and highlighted amber bars
show ReadFlow, each against the same capacity scale, with amounts and percentages.
These are independent readings, not additive stacked segments:

- **System RAM:** system-wide usage is total minus OS-available memory. This
  includes other processes and excludes reclaimable cache. ReadFlow's API-server
  RSS is shown separately; it is not a sum of child processes or browser memory.
- **GPU VRAM:** CUDA device 0's usable total, global usage, and free memory include
  other GPU users, even while the model is unloaded or running on CPU. CUDA's
  usable total excludes driver/firmware-reserved memory, so it can be lower than
  the card's marketed capacity or `nvidia-smi`'s physical total. ReadFlow's
  PyTorch reserved pool and active tensors are shown separately. The reserved
  pool includes reusable cache but does **not** include all CUDA-context or
  non-PyTorch overhead; it is not an exact per-process VRAM total.
- **Units:** sizes are binary GiB/MiB (the API retains its historical `_mb`
  suffix for MiB). Scheduler soft/hard limits still apply to ReadFlow's allocator,
  not other processes' GPU usage.
- **Containers:** native Linux Docker/Podman uses the host's RAM and the first
  exposed CUDA GPU. Docker Desktop reports the Linux VM's RAM, not the
  Windows/macOS host's RAM. A tighter memory limit exposed at the standard
  namespaced cgroup mount is displayed separately (cgroup v2 or the v1 memory
  controller); its usage includes cache. Missing/unreadable cgroup files do not
  break monitoring. No privileged mode, host PID namespace, host `/proc` mount,
  NVML package, or additional monitoring service is needed. Existing GPU-runtime
  access is still required for CUDA readings.

Readings update about every three seconds independently of synthesis. Failed
GPU queries show unavailable GPU data while retaining RAM readings; a failed
whole snapshot clears old readings instead of presenting them as live. Fake
mode reports real RAM, but does not invent GPU resource readings.

### Useful environment variables

- `READFLOW_TTS_PROVIDER=qwen|fake`
- `READFLOW_SCHEDULER_AUTOSTART=true|false`
- `READFLOW_MEDIA_DIR=<path>` (**required**; see "Rendered media" below)
- `READFLOW_VOICES_DIR=<relative path>`
- `READFLOW_MAX_SOURCE_BYTES=<bytes>` (default `67108864`, i.e. 64 MB per job)

### Long documents

Paste or upload a whole chapter, or a whole book. The source text is
canonicalized once when the job is created (whitespace/newline cleanup) and that
single canonical string is what chunk offsets and the reader index into.

- `READFLOW_MAX_SOURCE_BYTES` caps one job's source text. Both the pasted-text
  field and a `.txt` upload are measured against it; going over returns HTTP 413
  with the configured limit in the message. Starlette's 1 MiB per-field multipart
  default does **not** apply here.
- Chunk planning stays lazy and buffer-aware, so a long document is planned as
  it renders — the reader shows the not-yet-planned tail as dimmed "Upcoming
  text" (whole tail for chapter-sized sources, a bounded preview for books).
- Live events carry a job summary plus, for chunk events, the single chunk that
  changed. Full detail (including `source_text`) is fetched over HTTP.

For many other runtime defaults, the current source of truth is [server/app/core/config.py](/home/tychart/projects/readflow/server/app/core/config.py).

## API Overview

Key HTTP endpoints:

- `POST /api/jobs` (multipart: `text` or `.txt` `file`, up to `READFLOW_MAX_SOURCE_BYTES`)
- `GET /api/jobs`
- `GET /api/jobs/{job_id}` (full detail, including `source_text`)
- `GET /api/jobs/{job_id}/manifest`
- `GET /api/jobs/{job_id}/chunks/init`
- `GET /api/jobs/{job_id}/chunks/{chunk_index}`
- `POST /api/jobs/{job_id}/activate` (returns a job summary)
- `POST /api/jobs/{job_id}/pause` (returns a job summary)
- `POST /api/jobs/{job_id}/resume` (returns a job summary)
- `POST /api/jobs/{job_id}/render-to-end` (per-job lookahead-cap override)
- `POST /api/jobs/{job_id}/voice`
- `POST /api/jobs/{job_id}/playback`
- `GET /api/jobs/{job_id}/download?format=m4a|mp3|opus|flac|wav` (default `m4a`)
- `GET /api/voices`
- `GET /api/admin/state`
- `POST /api/admin/config`
- `POST /api/admin/model/warm`
- `POST /api/admin/model/evict`

WebSocket endpoint:

- `WS /api/ws`

## What Is Intentionally Out of Scope in v1

- accounts and auth
- persistent jobs
- distributed workers
- Redis/Celery
- user-uploaded voices
- automatic transcription
- multiple concurrently loaded Qwen models
- retroactive rewriting of already-generated chunks after a voice switch
- full production deployment packaging

## Future Plan

Reasonable next steps for the project are:

1. Persist jobs and chunk metadata so restarts do not wipe state.
2. Add cleanup and retention policies for rendered media.
3. Expand admin telemetry with per-job batch history and richer scheduler visibility.
4. Keep hardening the newest reader surfaces (the conveyor gestures and the
   phone dock layouts).
5. Support broader model/runtime tuning once the base 0.6B path is stable.
6. Add a production deployment story for single-host installation.
7. Add optional real-GPU CI or a documented validation checklist for target hardware.

## Short Practical Summary

If you want the shortest mental model for this repo, it is this:

- the backend owns everything important
- the scheduler tries to keep listeners buffered, and renders every non-paused
  job to the end (a lookahead cap is opt-in)
- the GPU path is centralized and batched
- the browser plays appended fMP4 segments through `MediaSource`
- the fake provider keeps daily development and CI fast
- the real provider follows the exact official Qwen call pattern that was already validated externally
