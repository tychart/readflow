---
name: readflow-workflow
description: "Execute ReadFlow development workflow: tests, Biome/Ruff linting, type checks, audio.cpp integration verification, model installation, and container checks. USE FOR: verifying changes before committing, running targeted checks, exercising real inference, or building deployment images. DO NOT USE FOR: running the dev servers or debugging playback — see AGENTS.md for those."
license: MIT
metadata:
  author: readflow-team
  version: "2.0.0"
  repo: readflow
---

# ReadFlow Workflow Skill

Run commands from the repository root. Use bun for JavaScript/TypeScript and uv
for Python; do not add npm or pip-managed parallel environments.

## Fast verification

Run these after meaningful changes:

| Target | Command | What it does |
|---|---|---|
| `test` | `make test` | Vitest plus the mocked Python suite |
| `lint` | `make lint` | Biome format/lint/import checks plus Ruff |
| `typecheck` | `make typecheck` | All TypeScript projects plus Pyright |
| `test-e2e` | `make test-e2e` | Playwright browser suite |

For frontend changes, `cd web && bun run lint` is mandatory before reporting the
work complete. Start with `make test-web` or `make test-server` when a targeted
feedback loop is useful, then run the full relevant gates.

## Database verification

`make test-db` starts the development Postgres service, applies migrations, and
runs the adapter and migration contracts. Use it for schema, repository,
transaction, auth, job, library, progress, preference, or custom-voice changes.

## Real audio.cpp verification

`make test-real-model` selects the gated `audio_cpp` integration test. It expects
a reachable audio.cpp service at `READFLOW_AUDIO_CPP_URL` (default
`http://127.0.0.1:8083`) with the configured model registry and voice files
available to ReadFlow. `scripts/dev.sh` starts that pinned container on loopback
(`scripts/dev.sh stop --with-audio` removes it), which is the cheapest way to
bring one up for this test. CUDA and model lifecycle belong to audio.cpp, not the
ReadFlow Python environment.

The test makes a real HTTP synthesis request and validates the returned WAV. It
does not import Torch or Qwen into the API process.

## Model packages

`make install-models` runs the idempotent installer backed by:

- `deploy/audio-cpp/models.lock` — package URLs and SHA-256 digests
- `deploy/audio-cpp/install-models.sh` — download, verification, and atomic install
- `deploy/audio-cpp/server.json` — the explicit runtime registry for all four models

Never treat a models directory as registration by itself; audio.cpp must receive
the checked-in registry. Never silently substitute a different package when a
locked artifact is unavailable.

## Containers

The production boundary is three images/services: CPU-only ReadFlow API, web,
and separately managed audio.cpp inference. `compose.yml` is the GPU stack and
`compose.cpu.yml` selects the audio.cpp CPU image. Both keep audio.cpp private.

| Target | Command | What it does |
|---|---|---|
| `docker-build` | `make docker-build` | Builds the CPU-only API and web images |
| `docker-run` | `make docker-run` | Starts the GPU audio.cpp stack |
| `docker-run-cpu` | `make docker-run-cpu` | Starts the CPU audio.cpp stack |
| `docker-smoke` | `make docker-smoke` | Checks the built ReadFlow images and migrations |
| `docker-logs` / `docker-down` | `make docker-logs` / `make docker-down` | Inspect or stop the stack |
| `docker-clean` | `make docker-clean` | Removes local ReadFlow images |

`docker-build-cpu` and `docker-build-all` remain compatibility aliases for the
single API build; there are no CUDA or FlashAttention ReadFlow API variants.

For deployment edits, also validate the rendered Compose and Quadlet units:

```bash
podman compose -f compose.yml config >/dev/null
podman compose -f compose.cpu.yml config >/dev/null
QUADLET_UNIT_DIRS="$PWD/deploy/quadlet" \
  /usr/lib/systemd/system-generators/podman-system-generator -user -dryrun
```

## Default checklist

1. Run focused tests while editing.
2. Run `make test`.
3. Run `make lint`.
4. Run `make typecheck`.
5. Run `make test-e2e` for frontend, playback, or API-contract changes.
6. Run `make test-db` for persistent-storage changes.
7. Run `make test-real-model` for provider or synthesis changes when audio.cpp is available.
8. Validate Compose/Quadlets for deployment changes.
9. Run `uv lock --check` and `git diff --check`.

## Caveats

- ReadFlow dispatches one chunk per audio.cpp request; do not simulate batching
  or enable experimental upstream parallel jobs.
- ReadFlow does not manage remote model loading, unloading, GPU memory, or the
  audio.cpp process.
- Server tests use `httpx.AsyncClient` plus `ASGITransport`; do not reintroduce
  FastAPI `TestClient`.
- Frontend URLs stay relative (`/api/...`); the dev/reverse proxy owns routing.
