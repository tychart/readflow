# AGENTS.md

This file is the internal handoff document for future agents working in this repository.

When making modifications, these are what the user values:
- Building and fixing in the best practice possible way
- The user values long term maintainability and best practice archetecture
- Simplicity as much as possible, and maintainablity
- Best practice python code and best practice React and typescript

It is intentionally more operational and opinionated than `README.md`. Use it to understand:

- what the user asked for
- what was actually implemented
- which architectural decisions are intentional and should not be "cleaned up" casually
- how to test changes safely
- where the sharp edges are

If this file and the code disagree, the code is the source of truth. If this file and the original product brief disagree, prefer the implemented code plus the latest user instructions.

## Project Identity

Project name: `ReadFlow`

Purpose:

- long-form TTS web app
- single repo
- custom FastAPI backend
- custom React + TypeScript + Vite frontend
- audio.cpp HTTP inference using pinned Qwen3-TTS Base GGUF packages
- optimized for a private single-machine setup
- one private audio.cpp service, one in-flight request, many queued jobs

Primary design goal order:

1. audio quality
2. keep listeners buffered
3. maintain aggregate throughput through fair chunk-level scheduling
4. keep the system understandable and debuggable

This is **not** designed as a distributed inference platform.

## Non-Negotiable Product Decisions

These came directly from the user and should be preserved unless the user changes direction.

- Single repo with `server/` and `web/`
- **Postgres** for accounts, jobs, folders, progress, trash and sessions; the
  in-memory adapter remains for tests and `dev.sh --memory`
- **Username + password accounts** (argon2id, server-side sessions). No email,
  no self-service registration: the first admin is created at `/setup` and every
  other account is admin-created
- Rendered audio on a volume, kept until the user purges it
- No Redis/Celery
- No distributed queue
- No multi-worker GPU contention
- Jobs persist across restart; chunks that were mid-render are requeued at
  startup instead of being lost
- Every voice is account-owned (including the seeded Suzy/Howard examples) and is a
  reference recording plus its exact transcript; a voice is assigned to the models it
  may be used with, and the server enforces that assignment
- No automatic transcription in v1
- Four selectable Qwen3-TTS Base packages (0.6B/1.7B × Q8_0/BF16)
- Deliberately **not** built: 2FA, email reset, OAuth/OIDC, JWT, an ORM, an
  audit log, deleting users (disable instead)
- Backend owns chunking and scheduling
- Frontend stays thin and reactive
- audio.cpp dispatch is deliberately one chunk/request at a time; no fake batching
- Browser-native media buffering via `MediaSource`/`SourceBuffer`
- Voices are account-scoped; the bundled examples are copied into each account once
- audio.cpp owns model loading and five-minute idle VRAM release
- ReadFlow never manages CUDA, local allocator admission, or inference-container restarts

## User Preferences That Matter to Future Agents

These are not generic repo facts; they are preferences the user explicitly emphasized during this conversation.

### 1. Tests must be treated as part of implementation

The user explicitly wants tests implemented and executed constantly during development.

Expected behavior for future agents:

- after meaningful backend changes, run targeted backend tests immediately
- after meaningful frontend changes, run targeted frontend tests immediately
- at natural checkpoints, run the fast combined verification path
- do not leave code untested when a relevant test path exists

Practical expectation:

- if you change scheduler/model/backend logic, rerun the affected server tests
- if you change media/playback/frontend behavior, rerun relevant frontend tests and likely Playwright smoke tests
- before calling a feature done, the fast suite should be green if possible

### 2. Keep inference inside audio.cpp

ReadFlow no longer installs or imports Torch, Qwen, CUDA, or FlashAttention. Preserve the
private HTTP boundary: the application server schedules one chunk request, validates the
bounded WAV response, and packages it. audio.cpp owns model discovery/loading, CUDA,
voice-prompt caching, and idle unloading. Never recreate local allocator admission or a
Python-Qwen fallback in the API.

### 3. Preserve the pinned audio.cpp contract

The deployed image is pinned by digest, all four package IDs are locked in
`deploy/audio-cpp/models.lock`, and `deploy/audio-cpp/install-models.sh` verifies their
GGUF checksums. Requests use `/v1/audio/speech` with the catalog's remote model ID,
base64 reference WAV, exact transcript, language, WAV output, and a bounded generation
budget. Do not replace the image/package pins or change this request shape without real
synthesis, playback, malformed-response, and idle-unload verification.

### 4. Privileged commands require an explicit user-run step

Never try to bypass, fake, or work around missing `sudo` access. It is unavailable for a reason.
If work needs a privileged command, use `ask_user_question` to ask Tyler to run the exact
command, then wait for their explicit confirmation before doing dependent verification or
changes. Approval to make a change is not permission to attempt non-interactive sudo or another
privilege-escalation route.

### 5. Prefer simple, stable playback fixes over clever browser-event guesswork

A lot of the recent work in this repo was about the custom streaming player. The user is explicitly fine with architectural changes during development if they make the system simpler and more reliable.

Practical implication for future agents:

- do not keep layering UI-only conditions on top of flaky media event behavior
- if playback state is wrong, fix it at the player/controller layer first
- treat user intent (`playIntent`) and actual media state as separate but synchronized concerns
- when the browser is inconsistent, prefer explicit local state transitions triggered by known user actions

The user cares more about a stable, debuggable implementation than preserving a previous abstraction.

### 6. Never push to `main` — branch first, push at the end of the day

The user stated this explicitly (2026-12-11): **a push to `main` starts the lengthy
GitHub Actions run** (CI + the container check build), so pushing every finished
change is expensive and unwanted.

Behave this way instead:

- **Committed work is the checkpoint, not pushed work.** `git commit` locally as
often as useful (several commits per task is fine); do not `git push` to `main`.
- **If you are on `main` when work begins, create an ephemeral branch and switch to
it first** (`fix/<slug>` / `feat/<slug>`), commit there, and keep working on that
branch.
- Neither `CI` nor `Container check` runs on a plain branch push — both trigger on
`main` or on a pull request — so pushing the branch costs nothing. Opening a pull
request does run them, which is the point at which the work is ready for review.
- Merge into `main` only when the user says the work is ready (a merge to `main` is
what triggers the full pipeline), or when they ask for the push.
- At the end of a work session the user may want everything pushed; ask or wait for
their signal rather than doing it per change.
- **Delete a branch once it is merged.** When the user asks for the work to land:
fast-forward `main`, push it (that deliberate action is what triggers CI), then
delete the merged branch locally and on the remote (`git push origin --delete
<branch>`), and prune any other branch whose commits are already contained in
`main`. The user explicitly asked for this so the workspace stays clean. Never
delete an *unmerged* experiment without asking first.

This overrides any general "commit and push" habit (including the `git-commit`
skill's final `git push` step): in this repo, commit freely and push deliberately.

## audio.cpp migration authority (2026-12-13)

The code and the sections above supersede older historical passages below that describe
`QwenProvider`, local Torch/CUDA profiles, dynamic multi-chunk synthesis batches, local
VRAM admission, warm/evict controls, or built-in-only voices. Those passages remain as
bug history for the surrounding scheduler/player behavior; they are **not** the current
inference architecture. Current sources of truth are:

- `server/app/synthesis/catalog.py` and `provider.py`
- `server/app/voices/{catalog,service,store}.py`
- `deploy/audio-cpp/`, both Compose files, and the audio.cpp Quadlet
- the root `README.md` and `plans/readflow-audio-cpp-migration-plan.md`

## Current Architecture Snapshot

## Repo layout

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
    bun.lock
    package.json
    vite.config.ts
    vitest.config.ts
  scripts/
    dev.sh
    backup.sh
  deploy/
    audio-cpp/        # locked packages, installer, explicit model registry
    quadlet/          # pg/api/audio.cpp/web units + backup timer
  .github/workflows/ci.yml
  .vscode/settings.json      # Biome as formatter (committed, machine-independent)
  biome.jsonc                # the only JS/TS/JSON/YAML lint + format config
  Makefile
  package.json
  README.md
  AGENTS.md
```

Toolchain split — do not mix these up:

- **bun** owns every JS/TS task: `bun install`, `bun run <script>`, `bunx`, `web/bun.lock`.
  There is no `package-lock.json` and no root `node_modules`; the JS project is entirely in
  `web/`. The root `package.json` is a dependency-free alias file (`bun run dev` → `scripts/dev.sh`).
- **uv** owns every Python task: `uv sync`, `uv run`.
- **Python 3.15 is the floor** (`server/pyproject.toml` `requires-python`, `server/.python-version`,
  ruff `target-version = "py315"`, `.github/workflows/ci.yml`, and the Docker base image all move
  together). The pin used to be `3.12` only because local Qwen/Torch inference needed it; that
  inference is audio.cpp's job now, so the API follows the stdlib. 3.15 is what provides
  `uuid.uuid7()`, which `app/core/ids.py` mints every id with. Two consequences worth knowing:
  the formatter writes PEP 758 `except A, B:` (valid 3.14+, and why `ruff format` “changed” three
  files for no functional reason), and **every dependency must ship a `cp315`/`abi3` wheel**
  because the slim image has no compiler — see “Containers” below. On a machine without a
  system 3.15, `uv` must be recent enough to download one: uv 0.11.x only knows `3.15.0a8`
  and fails with `No download found for request: cpython-3.15.2`, while `uv self update`
  (0.13+) resolves the released build.
- **Bun is the default runtime for the web toolchain.** `bun install`, `bun run`, and the
  `dev` / `build` / `typecheck` scripts run on Bun: Vite and `tsc` go through `bunx --bun`
  (and `oven/bun` is the image builder), so neither needs Node. Node 26 is pinned in
  `web/.node-version` and CI's `setup-node`, and is kept **only** for Vitest and
  Playwright: Vitest's module loader/`vi.mock` is Node-specific (the suite fails under
  `bun --bun`), and Playwright is officially Node-only. The Playwright `webServer` still
  starts Vite with `bunx --bun vite`. Do not change `test`, `test:run`, `test:coverage` or
  `test:e2e` to force Bun.
- **Biome** owns all JS/TS/JSON/YAML formatting, linting and import organization. There is
  no ESLint and no Prettier; do not add either back (see “Formatting and linting: Biome”).

## Formatting and linting: Biome

Biome replaces ESLint and Prettier for the whole JS/TS/JSON/YAML surface. There is no
`eslint.config.js`, no prettier config, and no `eslint`/`typescript-eslint`/`globals`
dependency. Do not reintroduce them "just for one rule" — put the rule, the override or a
documented suppression in `biome.jsonc` instead.

Layout (this is deliberate, not incidental):

- **`biome.jsonc` lives at the repo root** so one config covers `web/**`, the root
  `package.json`, `compose*.yml` and `.github/workflows/*.yml`.
- **The binary is installed in `web/`** (`@biomejs/biome`, pinned exactly — Biome warns that
  the schema drifts between minor versions). `bun install` therefore stays in `web/` and the
  root `package.json` stays dependency-free.
- Because the config is one level above the package, the scripts run from `web/` and pass
  `..`: `bun run lint` = `biome check ..`, `bun run lint:fix` = `biome check --write ..`,
  `bun run ci` = `biome ci ..`. `make lint` / `make lint-fix` wrap those plus ruff, and CI
  runs `bun run ci`.
- Excluded on purpose: `**/*.md` (Biome's markdown formatter is experimental), `web/bun.lock`
  (bun's file), `web/**/*.tsbuildinfo` (generated, and one of them is unfortunately tracked),
  and `web/public/**` + `web/src/assets/**` (image assets are files, not DOM — `noSvgWithoutTitle`
  only makes sense for inline JSX).
- `css.parser.tailwindDirectives: true` is required for Tailwind v4's `@custom-variant`;
  without it the stylesheet does not parse at all.

Settings that are intentional:

- `lineWidth: 80`, 2-space indent, double quotes, semicolons: Biome's defaults, chosen during
  the migration (the one-time reformat touched ~90 files).
- `assist.actions.source.organizeImports` stays at Biome's default (`on`): imports and exports
  are sorted/deduped on write and on save.
- Domains: `react`, `test`, `playwright`, `tailwind`. These are auto-scoped, so hook rules
  only apply to React code and test rules only to test files.
- `correctness.useExhaustiveDependencies` sets `reportUnnecessaryDependencies: false`.
  eslint-plugin-react-hooks never reported *extra* dependencies, and several effects here
  list values they use only as invalidation keys (canvas backing pixels, stream anchor,
  `chunkStateSignature`). Missing dependencies are still errors and still fail CI. Do not
  re-enable the extra-dependency check; it produces fixes that would break the conveyor's
  repaint contract.
- Test files (`**/*.test.ts(x)`, `web/setupTests.ts`, `web/e2e/**`) turn off three rules that
  are wrong for harness code: `a11y/useMediaCaption` (bare `<audio>` fixtures for synthesized
  speech), `correctness/noComponentHookFactories` (deliberate local hook wrappers) and
  `style/noNonNullAssertion` (indexing fixed-length fixtures).

Documented inline suppressions that exist today, and why (do not "clean them up"):

- `ChunkConveyor`: `role="group"` (a gesture strip is not a `<fieldset>`), and the decorative
  `<canvas aria-hidden>` (Biome treats canvas as potentially focusable).
- `AdminPage`: `role="meter"` on the memory gauge (native `<meter>` cannot render the
  two-tone bar consistently).
- `Dialog` (`components/dialog/`, plus `ConfirmDialog`): mouse-only backdrop dismissal (Escape is the
  keyboard path, and the dialog has its own close affordance).
- `WaveformSlot`: conditional `aria-label`, which only exists on the interactive slider variant.
- `styles.css`: `!important` in the `prefers-reduced-motion` block must win the cascade.

**Suppression placement is fussy — this cost real time during the migration:**

- A `biome-ignore` comment must be the only comment immediately before the node; a second
  comment line above it silently breaks the attachment (`suppressions/unused` at the same
  time as the original error). Move prose into the reason string or elsewhere.
- A comment before `return (` attaches to *element-level* diagnostics only (e.g. `role=`,
  `aria-hidden=`). For *attribute-level* diagnostics (e.g. `key={i}` → `noArrayIndexKey`) it
  works only when the element is single-line or sits directly inside arrow parens; prefer
  removing the pattern (a positional key derived from time, an explicit `key` field) over
  fighting the placement.
- Unused suppressions are reported (`suppressions/unused`) and `biome ci` fails on them, so a
  stale ignore cannot rot quietly.

**Mandatory: every frontend change ends with `bun run lint` (from `web/`).** That single
command is `biome check ..` — formatting, lint, and import organization across the whole
frontend. Run it after touching any file under `web/` (components, hooks, styles, configs,
tests, e2e specs), before running the tests and before reporting the work as done. Do not
hand-format, do not leave `bun run lint:fix` for a later commit, and do not report a
frontend change as complete while Biome reports a single diagnostic. `make lint` runs that
same check plus ruff for `server/`, and CI fails on it (`bun run ci` in the web job).

Editor setup is committed: `.vscode/settings.json` makes Biome the default formatter with
format-on-save + `source.fixAll.biome`/`source.organizeImports.biome`, and
`.vscode/extensions.json` recommends `biomejs.biome`. `.gitignore` deliberately un-ignores
those two files while keeping the rest of `.vscode/` private (machine-specific paths do not
belong in the repo).

## Backend architecture

Key files:

- `server/app/core/app.py`
- `server/app/core/services.py`
- `server/app/core/user_services.py` (the per-request user scope)
- `server/app/core/time.py` (the one clock and wire format)
- `server/app/core/identity.py` (in-memory development account)
- `server/app/core/hub.py` (WebSocketHub)
- `server/app/api/router.py`
- `server/app/db/protocols.py` (Database / UnitOfWork / repository protocols)
- `server/app/db/memory.py` (the in-memory adapter)
- `server/app/db/postgres/` (the Postgres adapter: database.py, repositories.py, mapping.py)
- `server/app/db/schema.py` (SQLAlchemy Core metadata; Alembic's source of truth)
- `server/app/auth/` (passwords, sessions, throttle, cookies, AuthService)
- `server/app/library/` (folders, ordering, progress, trash, playback order)
- `server/app/users/settings.py` (account settings: create-job memory, transport, reader)
- `server/app/media/data_root.py` (the required `users/<id>/{audio,voices}` root)
- `server/app/media/durable.py` (atomic fsynced writes)
- `server/app/api/library.py` (library/trash/progress endpoints)
- `server/app/scheduler/service.py`
- `server/app/scheduler/recovery.py` (pure stall-recovery policy)
- `server/app/synthesis/provider.py`
- `server/app/synthesis/model_manager.py`
- `server/app/synthesis/worker.py`
- `server/app/media/store.py`
- `server/app/media/mp4.py` (WAV → fragmented MP4 packaging)
- `server/app/voices/templates.py` (bundled example voices)
- `server/app/voices/store.py` (per-account voice folders)
- `server/app/voices/service.py` (voice commands)
- `server/app/voices/catalog.py` (voice resolution + model compatibility)
- `server/app/voices/seeding.py` (one-time example-voice seeding)

Core services:

- `JobManager`
- `ChunkPlanner`
- `SchedulerService`
- `ModelManager`
- `SynthesisWorker`
- `VoiceCatalog`
- `VoiceService`
- `VoiceSeeder`
- `MediaStore`
- `TelemetryService`
- `WebSocketHub`

### Storage layer (`server/app/db`) — the async database seam

Everything persistent is reached through one boundary, and nothing above it
imports a concrete adapter:

- **`app/db/protocols.py`** — `Database` / `UnitOfWork` plus one repository
  protocol per entity. Every repository method is a **coroutine**; `UnitOfWork`
  is an async context manager. `Database.transaction()` stays a plain call that
  returns one, so call sites read `async with db.transaction() as uow:`.
- **`app/db/memory.py`** — `MemoryDatabase`, the dev/test adapter. A small
  database, not a dict wrapper: explicit `add`/`save`/`delete`, transactions
  that journal structural writes so an exception undoes them, identity-mapped
  reads. It seeds one documented development admin (`local` /
  `readflow-local-dev`) so `dev.sh --memory` and the tests can log in; the
  Postgres adapter seeds nothing.
- **`app/db/postgres/`** — the production adapter (SQLAlchemy Core, no ORM
  entities). `database.py` (async engine, psycopg3, UTC pinned per connection,
  one session per unit of work), `repositories.py` (one statement or two per
  call), `mapping.py` (row <-> domain, the JSONB key conversion, and the chunk
  dirty diff).
- **`app/db/schema.py`** — SQLAlchemy Core `MetaData`, the single source of
  truth Alembic autogenerates from. Instants are `timestamptz`; durations and
  positions are `double precision`; `active_chunk_version` and `heard` are JSONB.
- **`app/core/services.py`** constructs the adapter once (`DATABASE_URL` means
  Postgres, no URL means memory) and injects it.

Rules that are load-bearing:

- **`JobManager` is the only code that touches job storage.** Every public method
  opens one transaction, loads the aggregate with `uow.jobs.get(user_id, job_id)`
  (or `get_any` in system scope), applies the rule, and calls `uow.jobs.save(job)`
  after any mutation. A missing `save()` is invisible in memory and lost in
  Postgres — `tests/contract/` runs the same suite against both adapters.
- **Explicit writes, and `add()` snapshots.** `add()` persists the values it is
  given, so a row must be finished *before* it is added; mutating it afterwards
  needs a `save()`. `ProgressService._ensure` returns an unsaved row for exactly
  this reason (a real bug: the in-memory adapter hid it and Postgres dropped the
  heard marks).
- **Ownership is enforced at the repository boundary.** Lookups are
  `(user_id, id)`; another user's row is indistinguishable from a missing one.
  System-scope reads (`get_any`, `summaries_all`, `planned_chunks`,
  `rendering_chunks`, `list_all`, `source_text_any`) exist only for the
  scheduler and the admin inspector.
- **A `Job` is one aggregate**: the job row and its `ChunkRecord` list load and
  save together. Chunks are append-only; a superseded take is `deprecated`,
  never deleted. `save()` diffs the mutable chunk fields (`mapping.changed_chunks`)
  and writes only the rows that moved.
- **The source text is its own row** (`job_sources`). The aggregate carries
  `source_char_count` only, which is why listing jobs never materialises a book.
  The scheduler caches the text (`app/scheduler/source_cache.py`, bounded by
  `READFLOW_SOURCE_CACHE_CHARS`) and `forget_source()` on delete/purge.
- **Stored rollups, one writer.** `total_chunks_completed`,
  `contiguous_written_seconds`, `written_seconds`, `last_written_index`,
  `unfinished_chunks`, `unwritten_chars` and `pending_chunks` are computed over
  **live takes only** by `Job.recompute_derived()`, called through
  `JobManager._refresh_derived()` (which also re-derives the progress row's
  `heard_seconds`). Nothing else may write them.
- **`JobSummary` cannot drift.** It is a frozen flat projection built from
  `SUMMARY_FIELDS`; `tests/unit/test_summary.py` asserts the tuple matches the
  dataclass and that every derived answer agrees with the aggregate's.
- **The adapters are held to one contract** (`tests/contract/`): user scoping,
  identity per transaction, structural rollback, summaries == aggregates, source
  isolation, JSONB integer keys, UTC instants. Add a new adapter to
  `ADAPTER_FACTORIES` and it must pass unchanged.
- **Migrations are checked, not assumed.** `alembic upgrade head` is idempotent
  and `alembic check` reports no drift against `schema.py`;
  `tests/contract/test_migrations.py` runs both against a real database. The history is
  deliberately **squashed to one `0001_initial` revision** while the product is
  pre-1.0: a schema change regenerates it, and an older database must be recreated
  rather than upgraded. Do not add a second base revision.
- **The Postgres contract cases bring their own schema** (`tests/contract/conftest.py`,
  a session-scoped `alembic upgrade head`). They truncate tables between tests but never
  created them, so the suite depended on `test_migrations.py` running first — it is
  collected *last*, and against a genuinely empty database every Postgres case failed with
  `relation "users" does not exist`. CI never noticed because it sets no
  `READFLOW_TEST_DATABASE_URL` and skips those cases entirely. To run them locally: create
  an empty database and set that variable (see “Commands Agents Should Commonly Use”).

### Accounts, sessions and request scope (`server/app/auth`, `app/core/user_services.py`)

Three scopes, and they must not blur:

- **System scope** — the scheduler and worker, one per process. Sees every
  user's jobs because one inference queue serves the machine. `JobManager(database, user_id=None)`;
  its `_owner` property raises if a user-scoped operation is attempted there.
- **User scope** — `UserServices` (jobs, library, progress, preferences), built
  per request by `build_user_services()` and bound to the authenticated user.
  Handlers depend on it (`Depends(user_services)`), never on `JobManager`
  directly. `AppServices` has no user-scoped service, so crossing the boundary is
  a type error rather than a convention.
- **Content scope** — source text and chunk text belong to their owner. Admin
  APIs read plumbing (status, counts, priority), never content.

Auth rules:

- argon2id (`pwdlib`), min 12 characters, `verify_and_update` rehashes on login;
  an unknown user verifies against a dummy hash so timing cannot enumerate.
- Setup is allowed once and re-checks emptiness inside the transaction; the
  first user is an admin, every other account is admin-created.
- Sessions are rows: `sha256(token)` stored, 30-day absolute, 7-day idle,
  `last_seen_at` refreshed at most once a minute. Login rotates. Logout, password
  change and disabling a user delete rows — there is no denylist because the row
  *is* the list.
- The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` when the request is
  HTTPS (`X-Forwarded-Proto`) or `READFLOW_COOKIE_SECURE=always`.
- Login is throttled per `(client, username)` in process (5 failures / 5 min,
  exponential up to 15 min). Single instance only, documented as such.
- CSRF: a state-changing request with an `Origin` header must match the request
  host or `READFLOW_ALLOWED_ORIGINS`/`HOST_URL`. A missing `Origin` (curl, tests)
  is allowed; SameSite=Lax is the primary defence.
- Media routes (`chunks/init`, `chunks/{i}`, `peaks`) are owner-checked with one
  indexed lookup (`JobManager.owns`), not an aggregate load.
- Admin endpoints are gated twice: the `/api/admin/*` router requires
  `current_admin` (403), and the frontend hides the tab **and** re-checks inside
  `AuthGate` (`AdminOnly`) — the first render happens before the session
  resolves, so checking in the route element bounced admins to the library.

Tests: `tests/unit/test_passwords.py`, `test_throttle.py`, `test_auth_service.py`,
`tests/integration/test_auth_api.py` (including a generated 401 matrix over
`app.routes`), `test_admin_api.py`, `test_ws_routing.py`, and
`tests/unit/test_api_async.py` (structural: every route handler, dependency and
public service method is a coroutine).

### Live event routing (`server/app/core/hub.py`)

The hub is the only place that decides *who* receives an event; call sites only
say who owns it.

| event | recipients |
|---|---|
| `job_created`, `job_updated`, `chunk_ready`, `job_completed` | the job's owner |
| `job_progress`, `library_changed` | the job's owner |
| `scheduler_state`, `memory_stats`, `model_state` | admins |
| `telemetry`, `admin_config_updated` | admins |

- `connect(websocket, user_id=…, is_admin=…)` needs a session: the WS handshake
  resolves the cookie and closes **1008** without one. The client treats 1008 as
  "signed out" and stops reconnecting.
- `disconnect_user(user_id)` closes a user's live sockets when the account is
  disabled or its password reset.
- Every send is bounded (`BROADCAST_TIMEOUT_SECONDS`) and delivered
  concurrently, so one stalled viewer cannot freeze the scheduling tick.

### Time (`server/app/core/time.py`)

One clock, one wire format:

- instants are epoch floats in the domain, `timestamptz` in Postgres, and
  **ISO-8601 with an explicit `Z`** on the wire (`to_iso` is the only formatter);
- durations and positions are plain floats and never timestamps;
- `time.monotonic()` stays for stalls/backoff/throttles and is never persisted;
- nothing outside `app/core/time.py` calls `time.time()`;
- the browser renders instants with `web/src/lib/time.ts`
  (`formatDateTime`/`formatAgeSeconds`/`formatAgeSince`) in the viewer's own zone.

### Ids (`server/app/core/ids.py`)

One generator, one format, and the same shape in every table:

- **every persisted id is a UUIDv7 string** (`new_id()` → `str(uuid.uuid7())`): users,
  sessions, folders, jobs, trash entries and voices. Ids are `Text` columns and
  JSON strings, so v7 costs nothing at the boundary — what it buys is that the leading
  48 bits are the creation instant in Unix milliseconds, so ids **sort by creation
  time** and inserts append to the primary-key index instead of scattering across it.
  That is the whole reason this replaced `uuid4()` in the domain services and
  `secrets.token_urlsafe(16)` in auth, which were two arbitrary choices that had
  drifted apart. `tests/unit/test_ids.py` pins version, variant, canonical form,
  monotonic ordering, the embedded timestamp, and an API round trip.
- **`User.id` / `User.username` / `Job.user_id` / `Folder.user_id` have no default.**
  They used to default to `DEFAULT_USER_ID` (`"local"`), which meant a row could be
  written with the development account as its owner without anyone stating it.
- **Two exceptions, and nothing may add a third:** the session **token** is a bearer
  secret, not an identifier, so it stays `secrets.token_urlsafe(32)`; and
  `DEFAULT_USER_ID = "local"` is the in-memory development seed (`dev.sh --memory`,
  the test suite), a fixed value on purpose (that is what `local`/`readflow-local-dev`
  log in as). Service constructors still default `user_id=DEFAULT_USER_ID` because the
  system scope and the memory tests build them without an account — a *row* must never
  rely on that.
- Voices use a plain `uuid7` id. Seeded examples are recognised by `seed_key`
  (`suzy`/`howard`), not by an id prefix; `seed_key` is an internal seeding detail and is
  never returned by the API.

No migration is needed to change the format — the columns are `Text` either way, and
nothing in the backend or the frontend parses an id (the frontend only ever echoes one
back). An install that predates the switch keeps working with mixed-format ids; a
rebuilt database simply starts consistent.

### Backups, dev modes and deployment

- `scripts/backup.sh` writes `pg_dump -Fc` into `$BACKUP_DIR` (0600, UTC
  timestamp name), keeps the newest `$BACKUP_RETENTION`, supports `--compose` to
  dump through the running container, and never puts the password in argv. The
  same dump is admin-only at `GET /api/admin/backup` (503 when pg_dump is
  missing). Restore: `pg_restore --clean --if-exists -d readflow <file>.dump`.
- `scripts/dev.sh` uses `DATABASE_URL` from `.env` (loopback default), starts and
  migrates a `readflow-dev-pg` container when nothing is listening, reports the
  database in `status`, and `--memory` runs the in-memory adapter (explicitly
  unsetting `DATABASE_URL`). `stop --with-db` removes the container.
- `compose.yml` / `compose.cpu.yml` run `pg` + `api` + `web`; Postgres has no
  published port, its volume is at `/var/lib/postgresql` (Postgres 18 layout),
  and per-account data lives on a `data` volume mounted at `/data`
  (a dedicated mount point, never a subdirectory of the app) via
  `READFLOW_MEDIA_DIR`. The api
  entrypoint runs `alembic upgrade head` before serving.
- `deploy/quadlet/` has podman systemd units (pg/api/web + a private `readflow`
  network + a backup timer) and an install README. The network is what lets the
  units use `readflow-pg` / `readflow-api` as hostnames: `127.0.0.1` inside a
  container is that container, so a loopback `DATABASE_URL` can never work there.

### Containers: the invariants that have already been broken once

- **The runtime image must be able to migrate.** The old CUDA stage once shipped
  without `alembic.ini`, `alembic/`, `docker-entrypoint.sh` or an `ENTRYPOINT`,
  so it served against an empty schema. The API now has one CPU-only runtime
  stage, and `server/tests/unit/test_dockerfile.py` pins the migration
  entrypoint and verifies that no Torch/CUDA/Flash dependency returned.
- **The base is `docker.io/library/python:3.15-slim`, not a distro image.** The API
  needs no compiler, no ML framework and no GPU toolchain, so Ubuntu was only ever
  providing an interpreter. `uv` comes from `COPY --from=ghcr.io/astral-sh/uv:0.13.15`
  (pinned to the release that wrote `uv.lock`) and the builder sets
  `UV_PYTHON_DOWNLOADS=never`, so the venv always matches the base image's
  interpreter and never a downloaded one. `libsndfile1` was dropped with the
  Ubuntu base: nothing imports `soundfile`, WAV parsing is local.
- **A dependency upgrade is a container risk, not just a code risk.** The slim image
  has no `gcc`, so any locked version without a `cp315`/`abi3` manylinux wheel turns
  the build into a source build and fails at `uv sync`. The 3.12 → 3.15 move hit this
  for exactly ten packages (`httptools`, `uvloop`, `watchfiles`, `pydantic` +
  `pydantic-core`, `numpy`, `pyyaml`, `cffi`, `markupsafe`, dev-only `ruff`); each was
  upgraded individually rather than upgrading the whole lock, which kept FastAPI,
  Starlette, SQLAlchemy, httpx and pytest on their existing pins. Check wheels before
  bumping anything that compiles, and rebuild the image to prove it.
- **Dependencies install before the source is copied.** `uv sync
  --locked --no-dev --no-install-project` runs on `pyproject.toml`/`uv.lock` alone,
  then `COPY app/`, then a second `uv sync` installs the project, preserving useful
  layer caching for ordinary Python edits. `--locked` (not `--frozen`) is deliberate:
  it fails the build when the lockfile disagrees with `pyproject.toml` instead of
  silently shipping a venv nobody resolved. uv's HTTP cache is a `--mount=type=cache`,
  so rebuilds reuse downloads without baking the cache into a layer.
- **Nothing is rewritten just to change its owner.** `COPY --chown=readflow:readflow`
  (and `--chmod=755` on the entrypoint) instead of a `RUN chown -R /app`: the rewrite
  copied the whole 160 MB venv into a second layer, which is precisely what the
  difference between the 1 GB and 832 MB image was. `test_dockerfile.py` asserts the
  absence of `chown -R`, that uv and `uv sync` never appear in the runtime half, and
  that every sync uses `--locked`.
- **The runtime stage has no uv and no compiler.** That is why the `CMD` runs
  `uvicorn` from `/app/.venv/bin` on `PATH` rather than `uv run`, and why a missing
  wheel is a build failure rather than a slow source build.
- **`READFLOW_MEDIA_DIR` is mandatory**, so anything that boots the image must
  set it — including `scripts/compose-smoke.sh`, which silently stopped
  starting when the temp-dir fallback was removed. Both compose files and the
  quadlet unit mount the `data` volume at `/data`; the image creates
  and chowns that directory (UID 10001) so a fresh volume inherits an ownership
  the api can actually write. Renaming the mount point is safe — paths are derived
  from `(user_id, job_id, index, version)` under the root, so the same volume
  mounted elsewhere is still the same library.
- **`/api/voices` requires a session**, so the smoke check asserts the voice
  files inside the image instead of calling the route (which only tested the
  auth gate).

### Images, releases and rootless Podman

`.github/workflows/release.yml` is the publisher and
`.github/workflows/container-check.yml` is the build-only guard:

- **A push to `main` publishes nothing.** Main runs `CI` plus the build-only
  `Container check`; the old per-push `images.yml` is gone. The user releases at
  most weekly, so an automatic image build on every push bought nothing and cost
  ~27 minutes.
- **`Release` is `workflow_dispatch` only** (Actions → Release → patch/minor/major).
  One run: compute the next `vX.Y.Z` from the newest tag, call the reusable `CI`
  workflow (`workflow_call`) so a red commit cannot ship, build and push the
  CPU-only API and web images tagged `X.Y.Z` / `X.Y` / `vX.Y.Z` / `latest`,
  then create the annotated tag and the GitHub Release.
- **Tagging and building must stay in the same run.** A tag pushed by
  `GITHUB_TOKEN` does not trigger other workflows, so a "tag, and let the tag
  trigger the build" design would silently publish nothing.
- **Tags are computed, not derived from `github.ref`.** On a dispatch the ref is
  `refs/heads/main`, so `metadata-action`'s semver patterns can never fire; the
  tag list is built explicitly in a step. The version step uses
  `fetch-depth: 0` + `fetch-tags: true`, ignores pre-release tags, and needs
  `|| true` after the `grep` because GitHub runs steps with `-eo pipefail`
  (without it a repo with no matching tag aborts the step silently).
- The release job checks out full history + tags too, so it can append
  `git log <previous>..<tag>`: generated notes only list pull requests and this
  repo commits straight to `main`, so the body would otherwise be one changelog
  link. The append is skipped on the first tagged release.
- The release job sets `git config user.name/user.email` before `git tag -a`:
  a fresh runner has no committer identity and the tag step dies with
  `fatal: empty ident name ... not allowed`. That failure is harmless — it
  happens before the tag exists, so re-dispatching recomputes the same version —
  but it cost a full image build to discover.
- The env file is uploaded as `readflow.env.example` because GitHub strips a
  leading dot from asset names (`.env.example` landed as `default.env.example`).
- `concurrency: group: release, cancel-in-progress: false` — two releases never
  overlap and an in-flight one is never cancelled.
- A failure before the images finish leaves **no tag at all**. A failure in the
  final release step leaves the tag and the images already pushed: finish it
  with `gh release create` rather than dispatching again (the next dispatch
  computes the following version).
- pull request **and push to main** → builds `web` + the CPU-only `api`, with
  `cache-from` but never `cache-to` (a run must not evict the shared cache),
  asserts the image has a migration entrypoint, boots it against a real
  Postgres, and checks `alembic_version` is populated. Running it on main too is
  what catches a Dockerfile/lockfile/entrypoint break on the commit that caused
  it, instead of at the next release. The pinned audio.cpp image is managed as
  a separate deployment dependency rather than rebuilt by ReadFlow CI.

Rootless rules (compose and quadlet are kept in lockstep, and both were verified
under rootless Podman 6): use `shm_size`/`ShmSize` instead of `ipc: host` (a
private 2 GB `/dev/shm`; the host IPC namespace is neither needed nor
rootless-friendly); keep the database unpublished and reach it by container name;
run as the image's own UID 10001 rather than `userns=keep-id`; publish only
unprivileged host ports (8080); use named volumes so Podman owns the SELinux
labels; and request the GPU through CDI. `%h`-relative paths keep the quadlet
units machine-independent, and `EnvironmentFile` values are **not** specifier-
expanded, so paths in `readflow.env` must be literal.

Two `.env`-sharing footguns are fixed and must stay fixed:

- **Compose derives `DATABASE_URL`** from `POSTGRES_USER/PASSWORD/DB` and the
  `pg` hostname (`READFLOW_DATABASE_URL` overrides it). It used to be
  `${DATABASE_URL:-…}`, so a repo `.env` written for `dev.sh` (loopback) made the
  container dial itself and crash-loop on `127.0.0.1:5432` while `pg` sat
  healthy. `dev.sh` still reads the loopback `DATABASE_URL`.
- **Both Compose stacks use the same CPU-only `READFLOW_API_IMAGE`.** The only
  GPU/CPU distinction is the separately pinned audio.cpp image and backend;
  ReadFlow's API image never contains an inference runtime.

### Library domain (`server/app/library`)

The library is the only grouping concept in the product: a **folder** is an
ordered, nestable, playable container. There is no separate playlist entity.
Folders are always listed before jobs, a job has exactly one parent
(`Job.folder_id`, `None` = root), and playing a folder traverses only its
**direct job children** in manual order. Sub-folders are organization and are
played on their own.

Pure modules (heavily unit-tested, no database):

- `tree.py` — children ordering, root-to-folder paths, descendants, cycle
  rejection, reorder validation and subtree counts.
- `progress.py` — the listening-state rules. `heard` is stored per chunk index
  **and version**, so reprocessing a chunk invalidates its mark automatically; a
  full re-render bumps `Job.audio_epoch` and invalidates every mark without a
  cleanup write. Job progress is `(highest heard index + 1) / emitted chunks`.
  A job is `read` only when it is fully produced and its **last playable** chunk
  is heard — missing/failed middle chunks never block completion. These rules are
  derived server-side; the frontend never computes a read status.
- `playback.py` — folder neighbours (`next_job_in_folder`) and the derived
  `up_next_job_ids`.
- `service.py` (`LibraryService`) — commands over the storage seam: create/
  rename folders, rename jobs, reorder, move, trash/restore/purge. Every method
  is one transaction and validates before mutating. A move re-indexes both the
  destination and every source parent, so no gaps are left behind.
- `progress_service.py` (`ProgressService`) — position reports (heard indexes are
  additive and unioned), manual mark-read/unread (whole job or from a chunk),
  per-chunk heard toggles, and batched views for the library payload.

Trash is soft delete with **subtree** semantics: deleting a folder marks the
folder and everything below it with one `trash_entry_id`, so Restore brings the
whole subtree back where it was (or to the root if its old parent is gone).
Trashed jobs are invisible to `JobManager`/the scheduler; their audio is kept
until "delete forever" / "empty trash". `delete_folder_only` moves the children
up to the parent first and then trashes the empty folder (saving the folder as
deleted *before* re-indexing the destination, so a SQL adapter sees the same
sibling set the in-memory one does).

`restore()` treats every entry in one request as live when resolving a
destination, and validates all entries before mutating. Restoring a folder and a
separately-trashed child together therefore keeps the child inside its parent
regardless of the order they arrive in; resolving against the pre-call state
used to scatter it to the root library.

`LibraryService`/`ProgressService` are constructed user-scoped in
`app/core/services.py`; when authentication lands they become per-request
dependencies. The default is the seeded `local` user.

### API and live events for the library

`server/app/api/library.py` is a separate router mounted under `/api`. It only
translates HTTP into library calls; `app/api/mappers.py` gathers the derived
progress view and folder context. Important shapes:

- `GET /api/library` — one consistent snapshot: folders (recursive `job_count`,
  direct `folder_count`, chunk-weighted `progress_fraction`), job summaries
  (including `folder_id`, `position` and a derived `progress` object) and
  `trash_count`.
- `POST /api/folders`, `PATCH /api/folders/{id}`, `PATCH /api/jobs/{id}`,
  `POST /api/library/reorder|move|delete|read`,
  `POST /api/folders/{id}/delete-only`, `GET /api/trash`,
  `POST /api/trash/restore|purge`.
- `POST /api/jobs/{id}/progress` — `{position_seconds, is_playing,
  heard_chunk_indexes}`; the heard list is additive. This is the **only**
  playback command: `ProgressService.record` folds the position into the job
  (scheduler buffering) and the heard marks into progress in one transaction.
  `POST /jobs/{id}/playback` was deleted; the WS `playback_sync` message calls
  the same command. Media URLs (`chunks/init`, `chunks/{i}`, `peaks`) are
  owner-checked and rely on the cookie, so they do not need a CSRF token.
- `POST /api/jobs/{id}/read` (`{read, from_chunk?}`) and
  `POST /api/jobs/{id}/chunks/{index}/heard` (`{heard}`).
- Every library mutation broadcasts `library_changed` (an invalidation signal,
  never a payload). Progress changes broadcast a compact `job_progress` (job id +
  derived progress); **chunk text is never broadcast**.

`JobDetailResponse` now carries `folder_path`, `previous_job_id`,
`next_job_id`, and the derived `progress` (including `position_seconds` and
`heard_chunks`), so the reader never rebuilds the folder order or read state.

### Scheduler: folder-aware warming

`up_next_job_ids()` derives, each tick, the jobs that are the folder successor of
a job someone is actively listening to. It is computed, never stored: `run_once`
and `queue_snapshot` call `_refresh_up_next()`. Those jobs are clamped into
priority band 1 until they have `up_next_prebuffer_seconds` of contiguous audio
(Admin knob, default 120 s; `0` disables warming). The clamp never outranks an
urgent active listener (band 0), and a paused job warms nothing. `_priority_info`
labels the band "Up next" with its own reason, so the queue inspector stays
honest.

The signal is `Job.is_active_listening`, **not** `playback_state.is_playing`.
A finished job plays from local audio and never reports `is_playing=True`, so
requiring it silently disabled warming for exactly the "book finished, next book
still rendering" case. `activate_job`/`update_playback` set the listener flag on
terminal jobs without touching their status (position, buffer and totals stay
frozen), `pause_job` clears it, and `expire_stale_listeners` still expires it
when reports stop — so a closed tab cannot keep a successor warmed forever.

Rules that are easy to break:

- Do not move ordering or read-state math into React. The API already ships
  positions, `read_status`, `progress_fraction` and folder neighbours.
- Do not re-derive `heard` validity without the version+epoch checks in
  `valid_heard`; otherwise a reprocessed or re-rendered chunk stays "heard".
- Keep the trash entry as the unit of restore, and keep a folder deletion to
  exactly one entry (nested selections are deduped).
- Re-index both sides of a move; appending without re-indexing produced gaps in
  the manual order.
- `DELETE /api/jobs/{id}` remains the permanent delete used by existing tooling;
  the library's trash action is `POST /api/library/delete`.

### Library page (`web/src/features/library`)

The library replaced the flat jobs page at `/`. It is intentionally split into
pure logic and thin components:

- `library-model.ts` — tree building, folder paths, direct contents, global
  search/filter, recursive job expansion, selection and reorder math. All pure
  and unit-tested; nothing here touches the API.
- `LibraryPage.tsx` — the route: loads `GET /api/library`, refreshes on live
  events (coalesced by a timer), owns organize mode/selection/filter/dialog
  state, and turns row actions into API calls. The selected folder is the URL,
  so the tree is bookmarkable and Back works.
- `LibraryTree.tsx` — the top-level navigation (Library / Settings / Trash) plus
  the current section's list. On library and trash routes that list is the nested
  folder tree; on settings routes it is `Playback` / `Voices` and the folder tree is
  hidden. On phones it renders inside a drawer. **Trash sits with Library at the top
  of the tree, above a divider and the folders.** It used to be pinned to the bottom
  with `mt-auto`, which put it at the bottom of the *page-length* sidebar — inside a
  folder with a few rows it was far below the fold. A top-level destination should
  not depend on how tall the document is.
- `AppShell.tsx` — the frame shared by the library, trash and settings routes: the
  navigation aside, the phone drawer, the grid and the `expanded` state that keeps
  the open folder's path open. `snapshot` is optional (settings does not need
  folders) and `currentPage: "library" | "trash" | "settings"` plus `settingsPage`
  select the highlighted entry and the contextual list.
- `LibraryPane.tsx` / `LibraryRow.tsx` — breadcrumb, toolbar, search, ordered
  rows and the bulk bar. Row actions live in a `⋮` menu whose destructive item
  is last; deletion goes to the trash (which is the undo) and **always asks
  first** (see “Trash confirmation” below).
- `LibraryDialogs.tsx` — create/rename prompt, destination picker, and the job
  creation modal (reuses `features/jobs/JobCreateForm`).
- `TrashPage.tsx` — restore/purge, with a confirm only for permanent deletion.

Rules:

- Do not recompute order, read state or folder progress in the client; the
  server ships `position`, `progress.fraction`, `read_status` and
  `progress_fraction`. The model only arranges that data.
- Search/filter never mutates order; drag is disabled while a filter is active.
- Reordering is per kind (folders and jobs have separate position sequences).
  Moving across folders is the explicit Move dialog, never an ambiguous drop,
  and a cross-kind drop (folder onto job or the reverse) is ignored. It used to
  splice a folder id into the job order, which the server correctly rejected.
  Use `reorderIds` from `library-model.ts` rather than re-implementing the
  splice.
- Selection: `visibleIds` is what the user can see (the flat filter result while
  searching, the folder contents otherwise). "Select all" and Shift-click ranges
  both use it; keying them on the folder contents silently selected hidden rows.
- The root library is **not** a playable container (only real folders have an
  order auto-advance can follow), so "Play folder" is only rendered inside a
  folder. Root rows still have their own Play action.
- Library mutations are followed by a snapshot refetch; `library_changed` is an
  invalidation signal, not a payload.
- **Trash confirmation.** Every action that moves something to Trash — a job,
  a folder subtree, a folder-only delete, or the bulk bar — goes through one
  `trashRequest` state and `ConfirmDialog` (`tone="danger"`). The row menu used
  to defer a whole subtree in one tap. The copy is pure and unit-tested:
  `trashConfirmation(request, snapshot)` in `library-model.ts` names a single
  item, counts a mixed selection, and always states that a folder takes its jobs
  with it and that the Trash is reversible. The request is cleared **before**
  the API call so a failure cannot re-arm the dialog, and the bulk selection is
  cleared only after a confirmed delete.
- The library only opens the WebSocket while a job is rendering/playing, so the
  idle connection state stays honest.

## Frontend architecture

Key files:

- `web/src/app/App.tsx`
- `web/src/features/library/LibraryPage.tsx` (home route)
- `web/src/features/jobs/JobCreateForm.tsx`
- `web/src/features/reader/ReaderPage.tsx`
- `web/src/features/admin/AdminPage.tsx`
- `web/src/components/NavbarJobTitle.tsx` + `web/src/state/reader-title.ts`
  (the open job's title in the header, see “The open job's title in the app header”)
- `web/src/components/dialog/` (the shared `Dialog` / `DialogSection` modal primitive) +
  `web/src/lib/modal-stack.ts` (modal stacking, page scroll lock)
- `web/src/hooks/useAppBootstrap.ts`
- `web/src/lib/api.ts`
- `web/src/lib/transport.ts`
- `web/src/lib/media-source.ts`
- `web/src/state/store.ts`
- `web/src/types/api.ts`, `events.ts`, `player.ts`

Frontend stack:

- React 19
- TypeScript
- Vite
- Tailwind CSS v4
- Zustand
- bun as the package manager / script runner (Node runs the binaries; see the toolchain note above)

Test-config ownership (do not duplicate this):

- `web/vitest.config.ts` is the **only** place test config lives (`globals`, `setupFiles`,
  `css`, `include`/`exclude`, v8 coverage). Vitest prefers it over `vite.config.ts`.
- `web/vite.config.ts` must **not** contain a `test:` block. It used to, and it only
  typechecked under npm's hoisted layout because vitest's `declare module "vite"`
  augmentation happened to be in the program; under bun's layout the same file fails with
  `TS2769: 'test' does not exist in type 'UserConfigExport'`. `npm run typecheck` was green
  by accident, not by design.
- `web/package.json` scripts: `test` = vitest watch, `test:run` = one shot, `test:coverage`
  = `vitest run --coverage`. `@vitest/coverage-v8` is a devDependency because the coverage
  step could not run without it (it was missing, so `--coverage` errored).

## Reader / Player Architecture

This became one of the most iterated parts of the codebase. Future agents should understand the intended split before touching it.

Key files:

- `web/src/features/reader/ReaderPage.tsx` (orchestration: state, user intent, server sync)
- `web/src/features/reader/reader-model.ts` (pure: patch merging, version resolution, gap-aware playback model, slot states)
- `web/src/features/reader/reader-text.ts` + `ReaderText.tsx` (canonical-text layout + reader blocks)
- `web/src/features/reader/chunk-utils.ts` (chunk/version/status/text helpers, shared with the sidebar)
- `web/src/features/reader/transport.ts` (play-button label, spinner, status-pill and render-stall rules)
- `web/src/features/reader/RenderingStallBanner.tsx` (stalled-producer banner + Retry)
- `web/src/features/reader/conveyor-physics.ts` (pure: conveyor gesture physics + layout)
- `web/src/lib/media-source.ts` (player hook: `<audio>`, `MediaSource`, append queue, eviction)
- `web/src/components/ShadowAudio.tsx` (hosts the player `<audio>` in a shadow root so page-wide
  media-speed extensions cannot discover or re-rate it)
- `web/src/components/ErrorBoundary.tsx` (route-level render safety net; `App` keys it by
  pathname so navigating away from a crashed page resets it)
- `web/src/lib/media-window.ts` (pure: streaming-window thresholds, eviction range, buffered-range checks)
- `web/src/lib/waveform-timeline.ts` (pure: timeline geometry, bar math, slot peak selection)
- `web/src/components/WaveformSlot.tsx` (overview DOM bars), `web/src/lib/waveform-style.ts` (shared bar geometry), `web/src/lib/conveyor-canvas.ts` (conveyor artwork cache/painter)
- `web/src/components/WaveformTimeline.tsx` (whole-document overview bar)
- `web/src/components/ChunkConveyor.tsx` + `ReaderDock.tsx` (zoomed scrub strip; phone dock)
- `web/src/components/Playbar.tsx` + `TransportControls.tsx` + `PlaybackButtons.tsx`
- `web/src/features/reader/PlaybackSpeedControl.tsx` (speed presets + slider + numeric input, rendered inside the settings panel)
- `web/src/components/dialog/` (`Dialog` + `DialogSection`: the one modal primitive), `web/src/lib/modal-stack.ts`
  (modal stacking + reference-counted page scroll lock)
- `web/src/components/ReaderSettingsMenu.tsx` + `web/src/features/reader/ReaderSettingsSections.tsx`
  (the dialog and the settings page share one body)
- `web/src/state/user-settings.ts` + `web/src/hooks/useUserSettings.ts` (account settings)
- `web/src/features/settings/` (`SettingsLayout`, `PlaybackSettingsPage`, `VoicesSettingsPage`)
- `web/src/features/voices/` (`VoiceLibraryPanel`, `VoiceEditorDialog`, `useVoiceRecorder`) +
  `web/src/lib/audio-wav.ts` (client-side WAV encoding)
- `web/src/hooks/useChunkWaveforms.ts`, `useElementWidth.ts`, `useMediaQuery.ts`, `usePlaybackShortcuts.ts`, `useReaderSettings.ts`, `useScrollProgress.ts` (writes the bars' scroll progress as a CSS variable)
- `server/app/media/peaks.py`

Current architecture:

- `ReaderPage` owns reader-level state, user intent, timeline interactions, and server synchronization
- `reader-model.ts` holds the pure derivations so the tricky rules (patch merging, the contiguous rendered run, gap classification, slot states) are directly unit-testable instead of only through a mounted page
- `useMediaSourcePlayer` owns the hidden `<audio>` element, `MediaSource`, `SourceBuffer`, append queue, and low-level playback state
- the visible player is fully custom; the native audio controls are hidden

Important design rules:

- the browser keeps one appendable MSE stream per active job/anchor, holding a **bounded window**
  of that stream (a few minutes ahead, two minutes behind) — never the whole job
- the custom UI should not depend solely on browser `waiting`/`ended` behavior to decide what the player is doing
- `playIntent` is user intent, not identical to "the browser is currently making sound"
- real playback state comes from the hook and must stay synchronized with the custom controls
- **the player lives above the router**, in `PlayerProvider` (`web/src/player/`), not inside `ReaderPage` (see “App-level player” below). The `<audio>` element is created once by `ShadowAudio` and never remounted; navigation does not stop playback.
- **only `player/load.ts` opens a job into the player** (`openJob` + `setSource` + the restore seek); the reader writes *imperatives* the user asks for (anchor/seek/intent) and reads the hook's *outputs* back through selectors. The provider mirrors the hook into the store once per commit and registers imperative controls in a module-level registry. See “One player, many documents”.

### Listening progress, position restore and auto-advance

The **server owns** listening state (`JobProgress`, `chunk_heard`): a chunk is
heard only through real playback past ~90% of it, and job progress/read status
are derived server-side (see “Library domain”). The client's job is narrower:

- `PlayerProvider` accumulates heard chunk indexes while audio is actually
  playing and no seek is pending (`web/src/player/heard.ts`), then reports them
  additively with the position. The HTTP `/progress` call is the source of truth;
  the WebSocket ping stays a low-latency scheduler hint. Reports flush every
  ~3 s, on pause/ended, on a seek being applied, and on `visibilitychange`/
  `pagehide`. Pending heard marks survive a failed report.
- **`loadJobIntoPlayer` restores the position**, not the reader: it anchors on
  the chunk containing `job.progress.position_seconds` and sets the pending seek
  in the same call that opens the stream, so there is no ordering window between
  "open" and "restore".
- **A finished job restarts; it never resumes at its own end.** Finishing writes
  the end as the position, and mark-read moves it there deliberately. Resuming
  there ends instantly, and with continuous play that made auto-advance cascade:
  open the next job, restore at its end, "finish" it, open the next…
  `resumePositionSeconds(saved, knownDuration, isFinished)` in
  `reader-model.ts` owns the rule (start for a finished job, resume otherwise;
  an unfinished job's "known duration" is only the rendered part of a longer
  document, so being near it means nothing).
- **The loader is the single owner of the anchor for a new document**,
  including when it opens from the top. The anchor is job-scoped, and chunk
  indexes exist in every job, so a stale index is silently "valid": auto-advance
  once opened the next book on whatever chunk the previous one ended on.
- Heard ✓ marks come from `job.progress.heard_chunks` (memoized into a Set), not
  from playback position. The block's dimmed "played" styling still follows the
  playhead; the ✓ is the persisted truth.
- Read actions go through `api.markJobRead` / `api.setChunkHeard` and patch the
  loaded job's `progress` from the response. "Mark read" moves the stored
  position to the end; "mark unread" resets it (and a from-chunk unread rewinds
  it to that chunk's start).
- `continuousPlay` is a device-local reader setting (default on). Auto-advance is
  decided by `web/src/player/auto-advance.ts` from **one** signal: the player's
  `hasEnded` (mirrored into the player store). It requires a terminal job, the
  job's **real** end (`anchorOffset + renderedDuration` must reach
  `durationSeconds`, so stopping at a gap is not "finished"), a server-provided
  `next_job_id`, and continuous play. `PlayerProvider` then **loads the next job
  into the player itself** (`loadJobIntoPlayer(next, {autoplay: true})`) instead
  of navigating: the audio must move on with the screen off, and mounting the
  next book's document in the background would fetch and render thousands of
  blocks for nothing. The *route* follows only when it was showing the chapter
  that ended (`getViewedJobId()`), so a listener browsing elsewhere is not
  yanked. `?play=1` remains the explicit "open this chapter and play it" signal
  from the library; the reader consumes it once **for the job in the route**.
- Do not move auto-advance back into the `ended`/`pause`/intent handlers. The
  common end on MSE is the hook's terminal reconcile (the browser never fires
  `ended`), which pauses the element; the `pause` handler clears `playIntent`
  first, so keying on intent missed exactly that case. `hasEnded` is set by both
  paths — the `ended` event and the reconcile — and the reconcile itself only
  fires while playback was actually wanted (a paused seek to the end is not an
  end).
- Root jobs and the last job in a folder just stop and show `ReaderEndCard`.
  The card must know whether a next job exists: a folder's **first** job ending
  is not "the last job in the folder" (that copy shipped for a while).
- The job stepper (`JobStepper`) and up-next chip use server-provided
  `folder_index`/`folder_count`/`previous_job_id`/`next_job_id` and titles. Do
  not re-derive folder order in the reader. Folder context is derived from the
  whole library, so the reader re-fetches on `library_changed` and `job_created`
  events for the jobs it is subscribed to.
- Navigating between jobs reuses the same `ReaderPage` instance: the previous
  detail stays in state until the new fetch resolves. Two guards exist for that
  window and must stay: `applyJobPatch` drops a patch whose id is not the
  route's job (and only merges into a detail of the same id), and the `play=1`
  effect waits for `job.id === jobId`. Without the second guard the autoplay
  flag was consumed against the job just left, so the incoming job opened paused
  — which is exactly how auto-advance silently stopped working.

### Playback speed (in the settings panel, not the playbar)

`PlaybackSpeedControl` (one-tap presets, a 0.5–3× slider and a text input for
any supported value) drives `setPlaybackRate` on `useMediaSourcePlayer`.

It lives **inside `ReaderSettingsMenu`**, as the panel's first section. It used
to sit in the playbar's top row, where it was the widest fixed cost in the
scarcest space — on a phone it squeezed the whole-document waveform down to
~75px. Moving it out is what lets that row stay usable; do not put a speed
control back into `Playbar`.

- Presets are `PLAYBACK_SPEED_PRESETS` = 0.75, 1, 1.25, 1.5, 1.75, 2, rendered
  as a 3-column grid (six thumb-sized targets, tidy on both the phone dialog and
  the desktop one). Slower/faster than the presets stays reachable through the
  slider or the numeric input.
- The rate is **persisted per device** as `ReaderSettings.playbackRate` (see
  below) and applied when a reader opens; the live value is still player state,
  so `ReaderSettingsMenu` receives `playbackRate` + `onPlaybackRateChange`
  separately from the persisted `settings` patch.
- `ReaderPage` owns the wiring: `handlePlaybackRateChange` calls the player and
  stores the preference, and one effect re-applies `settings.playbackRate` so a
  "Reset to defaults" also returns the live rate to 1×.
- `Playbar` shows the rate only as a small badge in the **metadata row**, and
  only when it is not 1× — that row fades away on scroll, so it costs the
  compact bar no space. `formatSpeed` (`lib/format.ts`) is shared by the badge
  and the control so they cannot round the same rate differently.

The hook, not the component, owns applying the rate to the element.

**Firefox does not have a broken `playbackRate`.** The repository spent months
carrying two workarounds for a bug that does not exist in any supported
browser; both were removed after measuring real playback in Firefox 155
(Playwright build) and Firefox 158 (system build) with the real app and real
AAC/MSE chunks:

- plain MSE at 2× advances the element clock at 2.00× — with `preservesPitch`
  both on and off, while segments are being appended, and after a chunk jump
  that rebuilds the `MediaSource` (effective rate 1.996–2.03 measured over
  three-second windows);
- routing the element through `createMediaElementSource` did **not** change that,
  so the Web Audio route was pointless risk (a suspended `AudioContext` is
  silent; one source node per element; element volume/mute bypassed);
- the Firefox bugs the workarounds cited are `1517199` /
  `1660534` — "playbackRate does not work when the media element is going to
  the MediaGraph" — **fixed in Firefox 91**, and `966247` (volume) fixed in 53.
  That bug was caused by the Web Audio routing itself, not by MSE.

The real bug was always `defaultPlaybackRate`: assigning `src` (every anchor
change and every `streamRestartKey` rebuild) makes the browser restore
`playbackRate` *from* `defaultPlaybackRate`. Setting only `playbackRate` made
the speed drop back to 1× the moment the stream was rebuilt, which read as
"Firefox ignores the rate". `applyPlaybackRate` writes both, and
`media-source.test.tsx` emulates the restore on `src` assignment so the pairing
cannot regress.

A "speed does nothing in <browser>" report can have a second, unrelated cause:
a media-speed **browser extension** overriding the element. That is what the
shadow-root host protects against — see "The audio element lives in a shadow
root" below before concluding the browser is at fault.

Rules that are easy to break:

- Both properties are always written together through `applyPlaybackRate`
(`playbackRate` *and* `defaultPlaybackRate`); only `defaultPlaybackRate`
survives a new source, so do not set one without the other.
- Do **not** re-add per-tick rate enforcement or `createMediaElementSource`
"for Firefox". `media-source.test.tsx` fails if an `AudioContext` is
constructed during playback, and the manual verification recipe lives in the
"Playback speed verification (real browsers)" section below.
- The rate starts at `DEFAULT_PLAYBACK_RATE` (1×) and `DEFAULT_READER_SETTINGS.playbackRate`
is 1. An earlier hardcoded 3× was a debugging leftover from chasing the phantom
Firefox bug — do not reintroduce a non-1× default.
- A typed rate is clamped to `PLAYBACK_RATE_MIN`/`PLAYBACK_RATE_MAX` (0.1–4) by
both the control and `sanitizeReaderSettings`, so the input, the stored
preference and the player can never disagree.
- The element is re-synced after `src` is assigned, after `play()` resolves, and
whenever the `playbackRate` state changes (`useLayoutEffect` with
`[playbackRate]`). Those are one-shot calls; nothing runs per frame.
- `SpeedSyncedAudio.tsx` was deleted: it duplicated the hook's rate application
with an inline callback ref (which also re-ran on every render) and nothing but
its own test imported it.

### App-level player and the mini-player (`web/src/player/`)

Playback must survive navigation: browsing the library while a book plays is the
whole point of the folder/auto-advance feature. The player therefore lives above
the router.

- `player-store.ts` owns the cross-route state:
  - inputs written by the reader: `job`, `manifest`, `anchorIndex`,
    `anchorOffsetSeconds`, `durationSeconds`, `streamRestartKey`,
    `pendingSeekJobSeconds`, `playIntent`;
  - outputs mirrored from `useMediaSourcePlayer`: position, buffered end,
    playing/waiting/loading flags, player state, rate, diagnostics, errors;
  - `openJob()` keeps an existing stream when the same job is re-opened (a
    reader remount or a job patch) and resets it when the job id changes.
    Opening the *first* job preserves an already-expressed `playIntent`, because
    a click can land before the load effect flushes; switching jobs starts
    paused.
- `PlayerProvider` renders `ShadowAudio` once, calls `useMediaSourcePlayer` with
  the store inputs, mirrors outputs, registers `PlayerControls`
  (`getPlayerControls()` / the `player*` helpers), and owns playback reporting
  and the terminal-end reconciliation that used to live in `ReaderPage`.
- `MiniPlayer` is the control surface on non-reader routes. `App` renders it
  and adds bottom padding to `<main>`; the reader keeps its own playbar.
- `ReaderPage` is now a consumer: it writes source/seek/anchor into the store and
  reads outputs with selectors. It no longer owns the `<audio>` element, media
  event listeners or playback sync.

Rules that are easy to break:

- Do **not** render a second `ShadowAudio`/`useMediaSourcePlayer` (for example
  inside `ReaderPage` “for tests”). Two hooks would open two `MediaSource`
  streams on two elements. Tests mount `PlayerProvider` around the reader
  (`renderReader` in `ReaderPage.test.tsx`) and reset the store in `afterEach`.
- Playback reporting reads `usePlayerStore.getState()` inside event handlers and
  timers; do not close over render-time values there. The `ended` handler reads
  `audio.currentTime` and a latest-values ref because the mirrored store state is
  one commit behind the browser event.
- The store must not persist to `localStorage`: position/progress belong to the
  server (`/jobs/{id}/progress`), and the streaming buffer stays device-local.
- `openJob` must never leave the stream of a *different* job attached; the
  provider passes the new manifest/anchor and the hook's stream key includes the
  job id + epoch + anchor.

### One player, many documents (playback is not the route)

**The player owns the chapter that is playing; the route is a document you are
looking at.** They are the same thing only while you are listening to what you
are reading, and the two must not be conflated again: every time the reader
wrote the player from its own state, opening a chapter silently replaced the
stream and stopped the book that was playing.

- `usePlayerStore.job` is the now-playing job. `player/load.ts`
  (`loadJobIntoPlayer(jobId, { autoplay, positionSeconds?, preloaded? })`) is the
  **only** thing that opens one: it fetches (or accepts) the job + manifest,
  derives the anchor/stream/duration with the pure helpers, and writes
  `openJob` → `setStream` → `setAnchorIndex` → `requestSeek` → `setPlayIntent` in
  one block.
- **`setStream` writes the manifest, the chunks and the duration; it never
  patches the anchor.** `setAnchorIndex(index, offsetSeconds)` is the single
  writer of the anchor *and* its offset, because the player maps a pending seek
  through `jobSeconds - anchorOffsetSeconds` and the clocks add the offset back.
  Splitting them is what made a seek land in the wrong place and the playbar
  count the offset twice. Callers: the reader's "Play chapter", the `?play=1` deep link, the
  library's play actions, and auto-advance.
- **The reader adopts a chapter only when the player is idle.** Opening a
  chapter with nothing loaded (fresh page, deep link, library row) hands it to
  the player paused at its saved position, so Play works immediately. Once
  anything is loaded, the route is just a document and opening another chapter
  changes nothing about the audio.
- `isPlaybackJob = playerJobId === jobId` gates **everything**: every player
  output the reader reads is neutralised when false (`playIntent`,
  `hasEnded`, `currentTimeSeconds`, `renderedDurationSeconds`, `playerState`,
  …), `activeProgress` becomes empty, and the two writer effects (job metadata
  and stream manifest) return early. Do not add a player read in `ReaderPage`
  that skips this gate; that is how another chapter's buffer or spinner shows up
  on this one.
  - In that mode the playbar shows the document's rendered audio
    (`downloadableChunks`) and the position playback would resume from, instead
    of a live playhead.
  - Transport actions on a chapter that is not loaded first **load it there**:
    Play loads and starts it; a seek/jump loads it *paused* (only Play starts
    audio). Both are explicit actions on this document, so switching is
    intended — nothing implicit ever touches the playing chapter.
- **The transport belongs to the player, not the page.** `player/transport.ts`
  owns `resumePlayback`, `pausePlaybackIntent`, `seekToJobSeconds` and
  `skipPlaybackBy`; the playbar, the phone dock, the mini-player, the keyboard
  and the lock screen all call them, so no surface can disagree about which
  chapter a position belongs to. `seekToJobSeconds` is the only seek
  implementation (anchor + offset together, reopening when the target is not
  loaded), and `skipPlaybackBy` keeps the "a negative stream target is an
  earlier chunk" rule.
- **Both player surfaces show the chapter that is playing**: the mini-player
  (non-reader routes) is labelled "Now playing" with the chapter's name and
  clock, and the reader's playbar shows a "Now playing: <title>" chip plus the
  playing chapter's timeline whenever the page is showing a different document.
  `now-playing.ts` (`useNowPlaying()`) is the one view model behind them.
- The document's own play action is the **"Play this chapter"** button in the
  reader header, shown only while the player has another chapter open. Chunk
  jumps in the text load this document *paused* at that chunk.
- In that mode the bar hides the document-only chrome (stepper, up-next,
  download, render-to-end), because those describe the *page* while the bar is
  labelled with the *playing* chapter. Those actions are reachable by opening
  the chapter; moving them into the reader header is the natural follow-up.
- **Two writer effects stay**, both gated on `isPlaybackJob`:
  `openJob` for metadata (a job becomes terminal while it is loaded, and the
  player's end/auto-advance rules read `isTerminal`/`nextJobId`) and `setSource`
  for the stream manifest (the scheduler appends chunks while you listen).
  Dropping the metadata sync left a finished job playing forever; dropping the
  manifest sync left the reader spinning on a chunk that had already arrived.
- **Setting the anchor moves its offset**: `setAnchorIndex(index, offsetSeconds)`
  writes both. The player maps a pending seek through
  `jobSeconds - anchorOffsetSeconds` and the playbar adds the offset back to the
  stream clock, so an index without its offset both seeks to the wrong place and
  counts the offset twice.
- **A load can be overtaken.** `loadJobIntoPlayer` takes an epoch
  (`beginPlayerLoad`/`isPlayerLoadCurrent`); `closePlayer()` and
  `resetPlayerStore()` bump it. A response that lands after logout therefore
  writes nothing instead of resurrecting the previous chapter. Keep that check
  after every `await` in a loader.
- `MiniPlayer` is the transport on non-reader routes. The reader page showing a
  *different* chapter currently has no "now playing" indicator beyond its own
  controls — that is a known gap, not a bug to work around by re-coupling.

Tests: `player/load.test.ts` (anchor/offset, finished-job restart, idempotent
re-load, epoch guard, no activation for a paused load),
`PlayerProvider.auto-advance.test.tsx` (the loader is called; the route follows
only when the reader showed the ending chapter), and
`ReaderPage.test.tsx` → “browsing another chapter never interrupts the one that
is playing”.

### The stream is a playlist, and its source is derived (`player/playlist.ts`)

The store vocabulary above (`openJob`/`setStream`/`setAnchorIndex`) was replaced
by the playlist model, which is what the code now implements:

- **One continuous stream across chapters.** Opening a chapter *replaces* it
  (`setPlaylist`), and continuing into the next chapter *appends* to it
  (`appendChapter`, driven by `player/stream.ts`), so a chapter boundary is a
  cursor moving across the stream (`setCurrentChapter`) rather than a new
  playback session. `PlaylistChapter` carries the job's whole timeline
  (`timelineChunks`), the part of it this stream carries (`chunks`, from
  `audioStartSeconds`), and **its media source** (`initSegmentUrl` +
  `mimeType`).
- **The stream's source is the origin chapter's, derived on every rebuild.**
  `buildPlaylistManifest(chapters)` reads `chapters[0]`; nothing stores a copy.
  This is load-bearing: `GET /api/jobs/{id}/manifest` reports
  `init_segment_url: null` until the job's first chunk has been packaged
  (`router.get_manifest` checks the file on disk), so a listener who presses
  play on a brand-new live job opens a chapter with no init segment. A copy
  frozen at open time stayed `null` forever — the init segment was never
  fetched, the stream never primed, and the reader sat on “Loading audio…”
  while the timeline happily showed the awaited chunk arriving.
- **Both chapter writers refresh the source.** `ReaderPage`'s chapter sync
  (`createChapter` from its own manifest) and `refreshChapterChunks` (the pump)
  record the current `init_segment_url`/`mime_type`; an absent URL never erases
  a known one. `setPlaylist`/`appendChapter`/`syncChapter` are the only writers.
- **The origin chapter also owns the stream key's `audio_epoch`**, so a full
  re-render of the chapter the element was opened with rebuilds the stream. A
  later chapter's epoch change does not (the appended audio is not re-fetched).

Tests: `player/playlist.test.ts` (the origin's source wins; chunk renumbering),
`player/player-store.test.ts` (source derived from chapters; a source that
appears after opening is picked up), `player/stream.test.ts` (a manifest that
only later gains an init segment), `player/load.test.ts` (a job with no init
segment yet), and `ReaderPage.test.tsx` → “starts a live job whose first chunk
arrives after play was pressed” (it fails if the source is frozen: the init
segment is never requested).

### Chapter transitions (one end signal, one advance)

Advancing to the next chapter was unpredictable — sometimes the start, sometimes
a saved position, sometimes **two** chapters. All three causes are worth keeping
in mind, because each one is easy to reintroduce:

1. **There was more than one "the chapter ended" signal.** `hasEnded` from the
   hook, a `terminalPlaybackAtEnd` heuristic in the provider (playhead at the end
   + terminal + intent), and the browser's `ended` event each tried to decide.
   They disagreed around seeks, restores and pauses. Now **`hasEnded` is the only
   signal**: the hook sets it from the `ended` event and from its MSE reconcile
   (which the 500ms playback heartbeat keeps running with the screen off), and
   the provider only reads it. Do not add a second at-the-end rule.
2. **The end flag outlived its chapter.** The provider mirrors the hook's outputs
   in a layout effect, so for one commit an incoming job could be paired with the
   outgoing chapter's `hasEnded`. The hook now clears it in a **layout** effect on
   every stream-key change (that effect is declared after `streamKey` and runs
   before the provider's mirror), and the provider additionally tracks the end
   per `(job id, occurrence)`, so a carried-over end can never advance the new
   chapter. That race is why two chapters were skipped whenever both were about
   the same length.
3. **The next chapter resumed instead of starting.** `loadJobIntoPlayer` defaults
   to the saved position, which is right for "open this chapter" and wrong for
   sequential listening. Auto-advance passes `positionSeconds: 0` explicitly, so
   a transition is deterministic regardless of that chapter's read state.

`resolveAutoAdvance` still owns the rest of the decision (terminal job, the
*real* end rather than the end of the contiguous run before a gap, a server
`next_job_id`, continuous play), and the route follows only when it was showing
the chapter that ended.

Tests: `PlayerProvider.auto-advance.test.tsx` (one load per end, `positionSeconds:
0`, the carried-over-end guard), `media-source.test.tsx` (“a new stream starts
not-ended”), `transport.test.ts` (seek/skip through the anchor) and
`player/load.test.ts` (resume vs. finished vs. explicit position).

### Ending a chapter: desktop and phone disagree (the end matrix)

The same build advanced chapters on desktop Firefox and hung on a phone, and the
reason is that engines end an MSE stream in four different ways. All four are
handled in `useMediaSourcePlayer`; there is no fifth place to add:

| what the engine does | where it is handled |
|---|---|
| fires `ended` (Firefox desktop) | `handleEnded` → `setHasEnded(isTerminal)` |
| fires `pause` at the end, no `ended` (Chromium/Android) | `handlePause` decides **immediately** (see below) |
| keeps `paused === false` and simply stops advancing | the reconcile's `bufferedStreamEnded` / `pausedAtRenderedEnd` |
| stops **near** the end with no event, and its final buffered timestamp disagrees with the manifest's summed chunk durations | the bounded **terminal stall** rule |

Two traps are worth remembering:

- **The pause handler must decide before anything clears the intent.** The
  provider's `pause` handler sets `playIntent: false` for a terminal job (that is
  how the play button returns to “Play”), after which no later tick can tell “the
  listener paused” from “the stream ran out”. So `handlePause` checks
  terminal + intent + no pending seek + at the rendered end + nothing buffered
  ahead *inside the event*. Listener order cannot break it, because
  `playIntentRef` only changes on the next commit.
- **The terminal stall rule is bounded and one-way.** For a terminal chapter the
  hook remembers when a *wanted* playhead last stopped moving within
  `TERMINAL_STALL_RANGE_SECONDS` (1.5s) of the end, and calls it finished after
  `TERMINAL_STALL_MS` (1.5s). It is measured in elapsed time, not ticks, so a
  2fps phone and a 60fps desktop behave the same, and a resumed seek or a brief
  hiccup clears it. Do **not** loosen this into “the playhead stopped” for
  non-terminal jobs: that is producer starvation, which belongs to the stall
  banner, and to the scheduler.

`hasEnded` is authoritative once set: the player-state derivation returns
`ended` before the “playhead is at the very end” inference, so a chapter that
stopped 0.8s short still reads as finished instead of “ready”.

Tests: `media-source.test.tsx` → “recognizes a mobile MSE pause at the terminal
end without ended”, “a self-pause at the end ends the chapter before the intent is
cleared”, and “a terminal chapter whose playhead freezes near the end still ends
(no event at all)” (the last one sets the buffered end 0.8s short of the manifest
on purpose, so only the stall rule can fire).

### The audio element lives in a shadow root (media-speed extensions)

**Symptom that started this:** in Firefox the speed presets highlighted, the
playbar badge said 2×, and the audio and clock stayed at 1×. Vivaldi was fine.
Incognito Firefox was fine too. It was not the browser and not the app — it was
the **Video Speed Controller** extension (0.6.3.3) with *Audio* enabled and
*Force last saved speed* on.

What that extension does, and why no page can win against it:

- it discovers media with `document.querySelectorAll("video,audio")` (audio
tags only when its `audioBoolean` setting is on) and stores `el.vsc`;
- with `forceLastSavedSpeed: true` it registers a **capture-phase**
  `document.addEventListener("ratechange", …)` that sets
  `video.playbackRate = settings.lastSpeed` (default 1) for any rate change it
did not originate, then calls `event.stopImmediatePropagation()` — so our own
  `ratechange` handler never even runs;
- it also re-forces its stored speed on `play` and `seeked`. Its per-`currentSrc`
  memory is useless here because MSE changes the `blob:` URL on every stream
  rebuild, so it falls back to 1×.

Re-asserting the rate on a tick or on `ratechange` cannot fix this: every write
fires `ratechange` again, the extension's handler runs first (capture) and stops
propagation, and the two sides ping-pong. Do not "fix" this by re-adding
per-tick enforcement.

The fix is to be undiscoverable: `ShadowAudio` hosts the element in a shadow root.
`document.querySelectorAll` and `MutationObserver` do not cross shadow
boundaries, so the extension never attaches and its capture-phase guard has
nothing to guard. Verified against a copy of that exact profile (extension
active, `audioBoolean: true`, `forceLastSavedSpeed: true`): no `.vsc-controller`,
`document.querySelectorAll("audio").length === 0`, element rate 2, media clock
2.007–2.012, real audible output captured from the PipeWire sink, and a chunk
jump that keeps 2×.

Rules that are easy to break:

- The element is created **imperatively inside a `useLayoutEffect`**, not
  portalled and not rendered by React. That ordering is load-bearing: the player
  hook's effects run later in the same commit and need `audioRef.current` to
  attach media listeners and open the MediaSource. A portal would only exist
  after a second render, so the hook would mount against `null` and never retry.
- The host `<div>` must be rendered for **every** reader state (loading, error,
  loaded) for the same reason the old light-DOM element was: identity across the
  loading → loaded transition.
- `document.querySelector("audio")` no longer finds the reader's element, by
  design. Tests use the `readerAudio()` helper in `ReaderPage.test.tsx`,
  `ShadowAudio.test.tsx` pins both the opacity and the single-element identity,
  and a `ReaderPage` test asserts `document.querySelectorAll("audio")` is empty.
  If you move the element back into the light DOM, those tests fail — that is
  the point.
- Consequence to accept: the extension's own shortcuts (S/D/G) do nothing on the
  reader page, because it never sees a media element there. The reader's speed
  control (persisted per device) is the one that applies.

Debug recipe: the profile of a reporter can be exercised without touching it —
copy `prefs.js`, `extensions.json`, `extension-preferences.json`, `extensions/`,
`storage/default/moz-extension*` and `storage-sync-v2.sqlite*` into `/tmp`, then
launch system Firefox through Selenium/geckodriver with `-profile /tmp/…`
(remove `lock`/`.parentlock` first). The extension's own settings live in
`storage-sync-v2.sqlite` and can be read with `strings`.

### Static waveform playbar (replaces the old live analyser)

The waveform is **static** — it never vibrates with playback. It is built from
backend-computed peaks, not live audio analysis.

How it works:

- `server/app/media/peaks.py` computes per-chunk max-amplitude peaks (256 bins,
  normalized per chunk) from the WAV during packaging and writes a small JSON
  file next to each `.m4s` segment. The binning is vectorised with numpy: the
  original per-sample Python loop held the GIL for ~44 ms per 12 s chunk (and
  stalled the API for a whole batch). `tests/unit/test_peaks.py` keeps that
  original implementation as a reference and asserts exact equality, so a
  rewrite cannot quietly change the waveform geometry
- each chunk response carries `peaks_url`, served by the router
- `useChunkWaveforms` fetches peaks per written chunk (keyed by `index:version`;
  reprocessing bumps the version and re-fetches) and exposes a
  `Map<chunkIndex, Float32Array>`
- `WaveformTimeline` renders thin pill bars at a px-based resolution that adapts
  to the container width; playback progress is the amber fill sweeping
  left-to-right as the playhead passes
- chunks without peaks yet (or unrendered) render a dim deterministic
  placeholder; missing/failed chunks keep the broken-signal pattern

Styling knobs (`BAR_WIDTH_PX`, `BAR_GAP_PX`, `MIN_BAR_HEIGHT`, …) live in a
single tunable constants block at the top of `WaveformTimeline.tsx`.

Do **not** reintroduce a live Web Audio analyser for the playbar visualization —
`useWaveformAnalyser.ts` was intentionally deleted. If playback visuals drift,
the fix belongs in the peaks pipeline or the timeline rendering, not in live
capture.

### Scroll-linked compaction (playbar + app navbar)

Both sticky bars collapse as the page scrolls. The progress value is a CSS custom
property written straight to the DOM by `web/src/hooks/useScrollProgress.ts`
(`--scroll-progress` on the reader's sticky wrapper, `--navbar-progress` on the
header) — **not** React state — and every size/opacity is a `calc()` on it.

This is load-bearing, not a style preference. The previous version kept
`scrollProgress` in `useState` and computed px values in JS, so every scroll
frame re-rendered the page (the shell's state re-rendered the route too) *and*
re-laid-out the whole document, because the collapsing bar is a sticky box in
normal flow. On Android the bar stuttered and visibly flickered while shrinking.

Rules and the traps behind them:

- Never route scroll progress back through state. Write the variable; let CSS
  interpolate. `scrollProgressFor` is pure and unit-tested, and `attachRef` writes
  immediately so a late-mounted bar (the reader renders a loader first) is correct.
- No threshold booleans in the compaction path. There used to be three
  (`compact = progress > 0.95` dropping waveform labels/separators,
  `maxHeight: 50px | 0px` on the metadata row, `border`/`boxShadow` presence).
  Each was an on/off blink whenever scrollY sat near its threshold, which is
  exactly where a fling or the mobile URL-bar collapse leaves it. Labels stay
  mounted and fade with opacity (`WaveformSlot`'s `fadeLabels`; the conveyor and
  phone dock opt out), and rows collapse with an interpolated `max-height`.
- Never animate `backdrop-filter` (or `transition-all`) from a continuously
  changing value. The reader's background layer did, restarting a 300ms blur
  transition on a full-bleed layer every frame — a phone-GPU flicker generator.
  It is now a static surface faded by opacity, which costs nothing because the
  surface is 0.95 opaque anyway.
- `html { overflow-anchor: none }` in `styles.css` is required. The bars' heights
  are functions of scroll position, so Chrome's scroll anchoring “corrected” the
  shrink by scrolling back up, which changed the progress, which re-expanded the
  bar: a feedback loop that flipped it between sizes mid-shrink. Disabling it is
  safe here because nothing is inserted above the viewport (chunks append below).
- Sizes travel as CSS length strings (`shrink(48, 36)`) through
  `TransportControls` / `PlayButton` / `SkipButton`; the phone dock passes fixed px.
  `shrink()` lives in `Playbar.tsx` and keeps the tunable endpoints in one block
  (20→0 padding, 80→40 timeline height, 48→36 play, 36→28 skip, 12→8 gaps).
- `e2e/smoke.spec.ts` → “the playbar shrinks continuously with scroll instead of
  flipping states” pins the scroll offset (anchoring), the half-way geometry and
  the fully compact geometry. jsdom cannot check `calc()`, so that test is the real
  guard; do not replace it with a unit assertion.

### Smart follow (a converging scroll, never a timer)

`reader-follow.ts` (pure geometry) + `useReaderFollow.ts` (the loop) + 
`ReaderFollowButton.tsx` (the control). Follow keeps the **spoken point** inside a
comfortable band (18–82% of the area between the chrome and the bottom inset) and
re-centres it at 38% when it leaves. It is a device-local setting
(`ReaderSettings.smartFollow`, off by default), and any manual scroll intent
pauses it.

The spoken point is `chunkTop + chunkHeight * progress`, **not** the chunk's top.
Reading speed inside a block is not uniform, so `progress` (the fraction of that
chunk's audio already played) is only an approximation — but a chunk can be
several screens tall, and aligning its top is what made “show me where I am”
land on the first line of a long chunk instead of the sentence being spoken.
`forceAlign` (ignore the band, always re-centre) is set only when the active
chunk **changed**; resuming follow mid-chunk checks the band first, so an already
visible reading position is left alone.

**Follow is a converging loop, and that is the whole fix for “it jumps a bit and
stops”.** Chunk blocks are `content-visibility: auto` with
`contain-intrinsic-size: auto 160px`, so a block that has never been on screen
reports an *estimate*, and the document height changes as blocks along the jump
get measured. Measured in Chromium on a 1000-block document (504px real blocks):
the first computed target was 150,995px while the true position was 437,547px,
and a single native smooth scroll lands exactly on its (wrong) target. So one
`scrollTo` can never be right for a long jump, and the old code's single
movement is why each toggle of the button moved the page a bit further.

The loop: evaluate → scroll → **wait for the page to stop** → evaluate again.
Invariants:

- **The settle signal is the position, not a timer.** `watchForSettle` polls the
  actual `scrollY` on animation frames and settles after
  `SETTLE_QUIET_FRAMES` (2) frames without movement. `scrollend` is deliberately
  not used: Safari only got it in 26. `SETTLE_MAX_FRAMES` (≈3s) releases the
  latch if nothing ever moves.
- **The latch must be released and re-evaluated.** Clearing the pending target
  without re-running the evaluation is exactly the reported bug: while paused no
  dependency changes, so the hook sat idle until the user toggled it. The
  `useReducer` counter (`noteSettled`) re-runs the effect with fresh layout — do
  not turn the settle path back into a bare ref reset.
- **Never retarget a movement in flight.** While a pending target exists the
  effect returns early; retargeting on every playback tick is what produced the
  earlier jitter (commit 6e9340e).
- **Long distances are jumped, not animated** (`ANIMATED_JUMP_MAX_VIEWPORTS`,
  1.5 × viewport). Interpolating a book-length correction takes seconds — the
  same jump needed 11 × 1.6s smooth hops, versus 2 × ~50ms instant steps — and
  an instant step also lets the browser resolve the skipped-content estimates
  much faster. Short corrections keep `behavior: "smooth"` so following stays
  calm while listening.
- **`MAX_FOLLOW_STEPS` (8) bounds the chain** so a layout that never settles
  cannot scroll forever. It resets when the active chunk changes, when the band
  is satisfied, and when follow is switched off.
- A viewport **resize** (URL bar collapsing, orientation change) moves the band
  without scrolling, so it re-triggers one evaluation, rAF-coalesced.

jsdom has no layout, so the geometry is pinned by `reader-follow.test.ts` and the
loop by `useReaderFollow.test.tsx` (synthetic rects that move as the page lands —
including “finishes the jump once the page comes to rest, even while paused”).
There is no e2e for it: the reader's active chunk comes from real playback, and
Playwright's bundled Chromium cannot decode the AAC chunks the API serves.

### The open job's title in the app header (`NavbarJobTitle`)

The header labels the document once the reader's own `<h2>` has scrolled away.
`NavbarJobTitle` sits beside the compact brand and fades in on the **same**
reader scroll progress the playbar compacts on (`* 1.5`, so it is fully opaque
around 150px of the 220px range).

- **The title travels through a tiny external store**, not a prop and not the
  zustand workspace store: `web/src/state/reader-title.ts` (`setReaderTitle` /
  `getReaderTitle` / `subscribeReaderTitle`), consumed by
  `hooks/useReaderTitle.ts` (`useSyncExternalStore`). `ReaderPage` is the only
  writer — it publishes `job.title` and clears it on unmount (in a separate
  unmount-only effect, so changing the title does not flash `null`). Only
  navigation touches it, so the shell re-renders per route, never per scroll.
- **The progress is mirrored onto `<html>`.** `useScrollProgressVar({ alsoWriteRoot:
  true })` writes `--scroll-progress` to the document as well as the reader's
  sticky wrapper, and removes it on unmount. Custom properties inherit down the
  tree and never sideways, and the header is a sibling of `<main>`, so the
  wrapper's copy is unreachable there. Do not route this through React state or
  a second scroll listener — the existing rAF-coalesced writer is the whole point.
- **The fade is a Tailwind arbitrary value, not an inline style**:
  `opacity-[calc(var(--scroll-progress,0)*1.5)]`. Inline styles beat every
  selector, so an inline opacity would make `focus-visible:opacity-100`
  impossible and leave keyboard users focused on invisible text. The class
  bundle lives in one `TITLE_CLASSES` constant so the pair cannot drift.
- **The divider is the button's left border**, not a sibling element: a sibling
  hairline stayed visible at progress 0 (a stray `|` beside the brand), and
  `sm:border-l`/`sm:pl-2` drops it on phone widths where every pixel goes to the
  title.
- **Clicking scrolls to the top** (`window.scrollTo`, `smooth` unless the OS asks
  for reduced motion). It is deliberately not reader state and not navigation:
  the header needs nothing from the reader but the string, and the top of the
  document is where the expanded title and full controls are.
- **On phones the brand wordmark hides** (`hidden sm:inline`) whenever a title is
  present; the icon stays as the home link. At 375–390px the icon + wordmark +
  title + nav tabs + badge + theme toggle do not fit, and the title truncated to
  a couple of characters. The title itself truncates with an ellipsis and keeps
  the full name in `title=`.
- **The title text is now duplicated on a reader page** (header + page heading),
  which is expected. Playwright's `getByText("Playwright job")` is therefore
  ambiguous in e2e — use `getByRole("heading", …)` for the page heading, as the
  reader/settings-dialog specs do.
- **Never put an `sr-only` span inside a truncated control.** `sr-only` is
  `position: absolute`; a `<button>` is not a positioned ancestor, so the button's
  `overflow: hidden` does not clip it — it laid out at the end of the *untruncated*
  title and widened the document to ~830px on a phone. The accessible-name suffix
  therefore lives in `aria-label` (`"<title> — back to the top of the document"`,
  which keeps the visible label inside the accessible name), not in the DOM.
- **A too-long title must never widen the phone layout.** Ellipsis comes from
  `truncate`; the reader's own `<h2>` additionally has `min-w-0` + `break-words`
  (an unbroken title's min-content width is its longest word). When the document is
  wider than the viewport, the sideways scroll carries the *sticky* header and
  playbar — only as wide as the viewport — out of view entirely, which reads as
  “the top bar disappeared when I scrolled”. No global `overflow-x: hidden` masks
  this: `e2e/smoke.spec.ts` → “a long job title truncates instead of widening the
  phone layout” asserts `scrollWidth <= innerWidth`, the ellipsis metrics, that the
  heading stays inside the viewport, and that both sticky bars are at `top: 0`/
  ~56px after scrolling with `scrollX === 0`.
- **Grid tracks need `minmax(0, …)` around anything that can truncate.** A bare `fr`
  track — and an implicit one, i.e. a plain `grid` with no `grid-cols-*` at that
  breakpoint — takes its automatic minimum from the item's **min-content** size, and
  a `truncate` (nowrap) title contributes the whole string. `JobsPage`'s
  `lg:grid-cols-[1.2fr_1fr]` therefore stretched the phone jobs list to 805px. It is
  now `grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]`,
  `AdminPage`'s two-column grid got the same treatment, and `QueueInspector` already
  did it. Guarded by e2e → “a long job title truncates in the jobs list instead of
  widening the page” (`document.scrollWidth <= innerWidth`, the card's right edge,
  and the ellipsis metrics on `[data-testid="job-card-title"]`).
- Tests: `NavbarJobTitle.test.tsx` (empty state, tooltip/name, the fade+focus
  classes, both scroll behaviours), `reader-title.test.ts` (dedupe, blank →
  null), `App.test.tsx` (the header follows the store), `useScrollProgress.test.tsx`
  (the `<html>` mirror and its removal), `ReaderPage.test.tsx` (publish on load,
  clear on unmount), and `e2e/smoke.spec.ts` → “the header fades in the open job's
  title as the playbar compacts” (resolved opacity 0 → 0<n<1 → 1, click returns to
  the top, and no phone-width overflow). jsdom cannot resolve `calc()`, so that
  e2e test is the real guard.

### Playhead coordinate rule (protect against a seek-position bug)

`WaveformTimeline` renders slots in **job-timeline coordinates** (0 = the job's
first chunk). Its playhead prop (`playheadSeconds`) and playable-range prop
(`renderedDurationSeconds`) MUST be passed in those same coordinates.

The player's `currentTimeSeconds`/`renderedDurationSeconds` are
**stream-normalized** — the media stream resets to 0 at the playback anchor —
so they must be shifted by `anchorOffset` before reaching the timeline.
`useNowPlaying` owns this conversion (`playheadSeconds`/`timelineSeconds` are
`currentTimeSeconds + anchorOffsetSeconds`, clamped to the job's end), and
`ReaderPage` only forwards those numbers.

The bar is **job-anchored even when the stream only carries the tail**. A
chapter opened at the last chunk keeps the job's whole timeline, so jumping to
28:48 of a 30-minute job shows a strip that spans the job with the playhead at
28:48 — not a one-chunk strip that sweeps from 0. Two lists make that work and
must not be merged: `PlaylistChapter.chunks` is the **stream contribution**
(from `audioStartSeconds`, what the pump appends), while
`timelineChunks` is the **whole job**. `chapterAudioStartSeconds` is the job
second where the loaded audio begins; subtract it from `timelineSeconds` to get
a position inside the contiguous run (that is what `deriveActiveChunkProgress`
and the reader's spoken-chunk derivation expect).

Historical bugs this protected against: a stream-normalized position leaking
into the timeline (the fill jumped to the left after a seek), and an anchored
chapter being displayed from its anchor (the clock and strip disagreed). Do not
"fix" playhead drift by re-deriving positions inside `WaveformTimeline`; the
coordinate conversion belongs in `useNowPlaying`.

Drag-seeking commits exactly one `onSeek` on pointer-up; while dragging, the
fill previews the pointer position via local `dragPreviewSeconds` (standard
scrubber behavior). Do not add per-pointer-move `onSeek` calls — that used to
trigger a backend activation HTTP call on every drag frame.

The same rule applies to **playback reports**. `syncPlaybackState` sends
`seekOverride ?? audio.currentTime + anchorOffset` (job-timeline seconds) to
`/playback` and the `playback_sync` socket message, because the backend derives
`buffered_seconds`/`completed_seconds` against the job timeline. Reporting the
raw stream clock inflated the buffer by the anchor offset, which made a
configured lookahead cap look permanently unreachable after a seek or reload.

### Pending-seek ownership (player hook, not the reader)

Applying a timeline seek is owned by `useMediaSourcePlayer` via the
`pendingSeekSeconds` option (stream-normalized target) + `onSeekApplied`
callback. `ReaderPage` only converts the click position (original coords →
stream coords via `anchorOffset`) and clears its `seekOverride` state when the
hook reports the seek applied.

Historical bug this protects against: the seek application previously lived in
a `ReaderPage` effect that ran in the **same commit** as the player's
stream-reset effect (anchor change = stream rebuild). The reader's effect read
stale state from the old stream (primed + buffered), applied the seek against
the new, not-yet-opened MediaSource (clamped to 0), and consumed the pending
seek — so the first click on a different chunk always landed at the start of
that chunk, and only a second click landed at the real position.

The hook avoids this by gating the pending seek on `isStreamPrimedRef` /
`bufferedUntilRef`, which the stream-reset effect updates **synchronously**
(state closures are stale within the same effect flush; refs are not). The
pending-seek effect is defined after the stream-setup effect so it always runs
after the reset within a commit. Do not move seek application back into
`ReaderPage`; cross-component effect ordering cannot guarantee this.

While a seek is pending the stream is rebuilding and `currentTimeSeconds` is
stale (reset to 0 at the new anchor), so `ReaderPage` shows the seek target
itself as the display playhead (`displayTimeSeconds = seekOverride ??
currentTimeSeconds + anchorOffset`). Do not "simplify" that back to always
`currentTimeSeconds + anchorOffset` — it makes the fill snap to the start of
the anchored chunk on release and then jump to the seeked position once the
seek applies.

### Bounded streaming window (why the whole job is never buffered)

A job can be a whole book. Appending every rendered chunk into one
`SourceBuffer` filled the browser's MSE memory quota and produced, on a phone
(Chromium/Vivaldi on a Pixel 8 and WebKit on iOS both enforce it):

```
Failed to execute 'appendBuffer' on 'SourceBuffer': The SourceBuffer is full,
and cannot free space to append additional buffers.
```

`web/src/lib/media-window.ts` + `useMediaSourcePlayer` now keep a sliding
window instead:

- **ahead**: `STREAM_WINDOW_AHEAD_SECONDS` (240s) of audio past the playhead,
  topped up when less than `STREAM_WINDOW_REFILL_SECONDS` (30s) of that lookahead
  remains;
- **behind**: `STREAM_WINDOW_KEEP_BEHIND_SECONDS` (120s) retained so ←/→ skips
  and short re-listens never touch the network;
- everything older is dropped with `SourceBuffer.remove(0, playhead - 120)`.

Rules that are easy to break:

- **The window is a prefix, not an arbitrary slice.** `mode = "sequence"` lays
  segments back-to-back in append order, so only the *front* can be trimmed.
  Appends always continue forward from the last appended chunk; the pump keeps a
  `windowCursorRef` into `manifest.chunks` and rewinds it on a failed append so
  the quiet 3s `APPEND_RETRY_BACKOFF_MS` retry can pick the same chunk back up.
  Never retry from a reset cursor without clearing `pendingChunkIndexesRef` for
  the dropped queue entries — that leaves chunks permanently "in flight".
- **Eviction is serialized with appends** through `processingQueueRef`:
  `SourceBuffer.remove()` throws while an append is updating. Eviction runs
  after the queue drains and from the playback tick, and its end is always
  strictly behind the playhead, so it can never remove audio about to be heard.
- **A full SourceBuffer is recoverable, not fatal.** A `QuotaExceededError` (name
  or "SourceBuffer is full" message) triggers one aggressive eviction
  (`EMERGENCY_KEEP_BEHIND_SECONDS`, 10s) and a single retry of that chunk. When
  nothing can be freed the listener gets
  "This device ran out of audio buffer space. Reload the reader to continue."
  — never the raw browser text.
- **A seek outside the loaded audio is a stream reopen, not a clamped seek.**
  Reading back into evicted audio is impossible in sequence mode, so
  `ReaderPage` asks the hook (`isSecondsLoaded`) and, when the target is not
  loaded *and the anchor index did not change*, bumps `streamRestartKey`, which is
  part of `streamKey`. A different chunk reopens the stream anyway by changing
  the anchor. The pending seek then applies when the rebuilt window covers it.
- **`isLoadingAudio` is a distinct state from `isWaitingForData`.** It is true
  while a pending seek has not landed or a wanted stream has not primed, and it
  drives the play-button spinner and the "Loading audio…" pill. `isWaitingForData`
  means *the producer has not rendered far enough* and is what the stall banner
  keys off — a client-side fetch must never look like a producer stall. With
  nothing rendered yet the label stays "Preparing stream…".
- Skip buttons (`handleSkip`) try an in-stream seek first; a target *ahead* of
  the buffered end clamps and waits for the append, while a target *behind* the
  retained audio is converted back to anchor coordinates
  (`chunkIndexAtSeconds`) and reopens the stream.

Tests: `web/src/lib/media-window.test.ts` (thresholds/eviction math),
`web/src/lib/media-source.test.tsx` ("streaming window": window-bounded appends,
window extension as the playhead advances, eviction without a rebuild, loading
until an unloaded seek arrives, restart-key reopen, quota recovery + readable
failure), and `ReaderPage.test.tsx` ("a skip back into evicted audio reopens the
stream instead of clamping", with a MediaSource fake that counts instances).

### Chunk jump controls, skip buttons and keyboard shortcuts

Navigating a book-sized job needs controls that do not depend on the top
playbar's resolution, so the reader adds three:

- **per-chunk jump button** in each block's header row (`ReaderText.tsx`). It is
always rendered for every chunk (low emphasis, brightening on hover/focus) and
replaced by a non-interactive now-playing marker on the chunk currently playing.
The icon is a **curved return arrow** — the first version was an arrow pointing
down at a baseline, which the user read as a download button. The marker is
**four uneven equalizer bars** (`NOW_PLAYING_BAR_HEIGHTS`), not a play triangle,
because a triangle reads as "press play" rather than "this is what is playing".
Clicking routes through the same `handleSeekToChunk` path as a timeline click, so
play/pause state is preserved and a paused reader is never activated.
- **−10s / +10s** flanking play/pause, from `usePlaybackShortcuts`'
`SKIP_STEP_SECONDS`. Skips clamp to `renderedDurationSeconds` via the pure
`skipTargetSeconds`, so skipping past the end lands on the last playable position
and lets the player enter its waiting state instead of seeking into silence.
- **A back-skip is not bounded by the playback anchor.** `skipTargetSeconds`
returns a **negative** stream target, which means “audio in an earlier chunk”,
not “impossible position”: the MSE stream *starts* at the anchor, so
`handleSkip` sends anything `< 0` (or behind the retained window, or in a stream
that has not primed) through `handleSeekToChunk`, which re-anchors on
`chunkIndexAtSeconds(activeChunks, timelineTarget)` and reopens the stream
there. Clamping that target to 0 instead made the playhead stop at the anchor's
first frame, where every further press was a no-op — the reported “I can only go
back one chunk on mobile” barrier. Do not restore the lower clamp in
`skipTargetSeconds` or reintroduce a `Math.max(0, …)` before the reachability
check; `ReaderPage.test.tsx` → “repeated skip-backs cross into earlier chunks
instead of stopping at the anchor” pins it (it asserts a stream *reopen*).
- The mini-player (`web/src/player/MiniPlayer.tsx`) still clamps its own skip to
the stream start; its buttons are `hidden sm:flex`, so it is only reachable on
wide screens. Lifting “seek, reopening the stream when the target precedes the
anchor” into the player store is the right long-term home for both.
- **page-wide keyboard shortcuts** (`usePlaybackShortcuts`), attached to `window`
by design: the reader should never require clicking the controls first. The map is
`Space`/`K` toggle, `←/→` ±10s, `Shift+←/→` ±5s, `↑/↓` ±30s, `J`/`L` ±10s.

Rules that are easy to break:

- `resolvePlaybackShortcut` is a pure function so the whole map is tested without
a DOM. Handlers are held in a ref and the listener attaches once — the reader
re-renders ~20x/s during playback and resubscribing per render would add/remove a
window listener at that rate.
- Keys are ignored inside text entry, form widgets and any `[role="dialog"]` layer
(the settings panel owns the keyboard while it is open). Nothing else is ignored.
- Space and the arrows are therefore captured page-wide, so **Space no longer
scrolls the text**. That was a deliberate trade: shortcuts are consistent
regardless of focus.
- `PlayButton`/`SkipButton` (`PlaybackButtons.tsx`) and `TransportControls` are
shared by the top playbar and the phone dock. The play button's action follows its
**label** (`showPauseIcon ? onPause : onPlay`), so clicking a buffering play button
cancels the pending play rather than firing another activate request.

### Reader settings and account settings

`web/src/state/user-settings.ts` is the single external store
(`useSyncExternalStore`) for account settings. It hydrates from `GET /api/settings`
once per signed-in session (`App.tsx` hydrates, and resets on sign-out) and persists
patches with `PUT /api/settings`. `hooks/useUserSettings.ts` exposes the full
snapshot; `useReaderSettings()` returns the reader subset and `useSkipSteps()` derives
the transport steps.

- **Account-level:** remembered create-job model/voice, skip steps, playback speed,
  continuous play, motion mode, conveyor visibility/window, chunk jump buttons, and
  smart follow. They live on the user row (`UserSettingsService`,
  `app/users/settings.py`) and are edited by the reader dialog and **Settings →
  Playback**, which render the same `ReaderSettingsSections`.
- **Device-local:** only the streaming buffer window
  (`web/src/state/playback-buffer.ts`). It depends on the device's memory, so it is
  deliberately not synced. Do not move it onto the account.
- The store applies patches optimistically; a failed write leaves the local value and
  the next successful save wins. `sanitizeUserSettings` validates field by field.
- `conveyorWindowSize` is `"auto" | 3 | 4 | 5` in the UI and
  `"auto" | "3" | "4" | "5"` on the wire; `fromApiSettings`/`toApiPatch` convert at
  the boundary.
- `playbackRate` is stored as a preference but the player owns the live rate; the
  reader applies the stored value on open and persists every change — see “Playback
  speed”.
- The settings entry in the sidebar sits between Library and Trash. On settings routes
  its contextual list (`Playback`, `Voices`) replaces the folder tree; on library and
  trash routes the folder tree is shown.
- `resolveAnimatedMotion(mode, prefersReducedMotion)` is the single decision point
  combining the user's override with the OS preference; `useReaderMotion()` is its
  hook. Do not re-derive motion in a component.
- The panel is a **proper modal dialog built on the shared `Dialog`**
  (`web/src/components/dialog/`): the same centered card with a blurred backdrop
  at every width, and one shared body of `DialogSection` cards (Playback /
  Reading / Transport / Keyboard / Library). On a phone it is a near-full-screen
  card whose body scrolls between the pinned header and footer; there is no
  separate sheet layout any more, so there is one look, one dismissal model and
  one body of controls. The old implementation was a 288px anchored popover whose
  content ran off the bottom of the screen.
- `Dialog` owns every modal concern once, so a new dialog needs no plumbing:
  `createPortal` to `<body>`, `aria-modal` + `aria-labelledby`, a focus trap,
  Escape/backdrop dismissal, a reference-counted page scroll lock, focus
  restoration (`returnFocusRef`, defaulting to whatever had focus), and a blurred
  backdrop. `ConfirmDialog` is already just `Dialog` + a footer, which is the
  pattern to copy rather than re-implementing a modal.
- **Modals stack** (`lib/modal-stack.ts`). Escape closes only the topmost surface
  and the page scroll lock is reference counted, so a confirm opened from inside
  another dialog cannot dismiss both or unlock the page while the parent is
  open. `Dialog` registers on mount and unregisters in its cleanup.
- The panel uses native `input`s on purpose: the page-wide
shortcut handler leaves form controls alone, so radios/checkboxes keep their own
keyboard behaviour with no custom ARIA. Keep the label and the description
separate (`htmlFor` + `aria-describedby`) — wrapping both in one `<label>` made the
accessible name swallow the description. The switch rows and motion chips are
styled native controls (a transparent checkbox laid over its track, an
`sr-only` radio inside a chip), not `role="switch"` re-implementations.
- The gear lives in the playbar's top row, not the metadata row: the metadata row
fades out as the playbar compacts, and settings must stay reachable. Playback speed
is inside the panel (its first section), which is why the gear is now the only
extra control in that row; the playbar itself only carries a “1.5×” badge in the
metadata row when the rate is off 1×.
- **The dialog is modal at every width.** While it is open the reader page is
  scroll-locked, only the panel's body scrolls, and Tab cannot leave the panel.
- **The dialog is portalled to `<body>`**, and that is required, not stylistic.
  Rendered inline it inherited the sticky playbar wrapper's `z-30` stacking
  context, so the phone dock (root, `z-40`) painted over it and cut off the bottom
  of the panel — the shortcuts and the reset button were unreachable. The portal
  puts the backdrop at `z-[60]` and the panel above it, above the header
  (`z-50`), the dock and the sidebar.
- The panel is capped at `calc(100dvh - 3rem)` with the body scrolling inside it;
  the footer stacks on phones (full-width reset under the build id) and becomes a
  single row from `sm` up.
- **The old phone bottom sheet and its swipe-to-dismiss gesture are gone**
  (`useSheetDismissGesture`, `lib/sheet-gesture.ts` and its tests were deleted
  when phones moved onto the same dialog). Do not resurrect a second mobile
  layout: the e2e suite pins the same centered card at 390px.
- **Numeric fields hold a draft.** `NumberField` keeps its own input string and
  commits on blur/Enter, so the box can be cleared completely instead of snapping
  to its minimum, and leaving it empty restores the last committed number. Do not
  go back to writing every keystroke through to the store.

### "Render rest now" (manual lookahead override)

`web/src/features/reader/RenderToEndButton.tsx`, rendered through `Playbar`'s
`renderAheadSlot` in the top row (icon-only below `sm`).

- The scheduler renders every job to the end by default, so this is only
  load-bearing when an operator configured `render_ahead_seconds` (or a job was
  created while a cap was active). It calls
  `POST /api/jobs/{id}/render-to-end` with `{enabled: true}`, which sets
  `Job.render_to_end`; the scheduler reads that flag in `_needs_more_planning`.
- It is **not** a resume button. It never clears `PAUSED` and never touches
  playback: pause stays the one intentional stop. Do not "helpfully" reactivate
  the job here.
- It is idempotent and reflects server state (`render_to_end` is on the job
  summary, so every reader sees it), which is why the button goes inert rather
  than toggling back off. Showing it only while work remains would need the
  planner cursor, which the summary intentionally does not carry.

### Chunk conveyor (the sub playbar)

`web/src/components/ChunkConveyor.tsx` + `web/src/features/reader/conveyor-physics.ts`.

A **conveyor, not another timeline**: a fixed playhead marker sits at the
horizontal centre and the chunk track slides under it, so the strip's position IS
the timeline value being edited. This exists because the whole-document playbar
has no resolution on a phone.

Gesture contract (all of it pure and unit-tested in `conveyor-physics.ts`):

- drag the track 1:1 with the finger (**drag right = earlier audio**)
- a **tap** is not a drag: it moves the strip so the tapped point lands under the
playhead (`alignmentOffsetSeconds`, gated by `TAP_SLOP_PX`)
- a **flick** coasts with exponential friction, then an underdamped spring settles
it with a small overshoot. Touching during the glide cancels it and resumes the
drag.
- **playback is committed only when the strip is at rest and no pointer is down,
and only once per gesture.** Audio keeps playing throughout the scrub; only the
commit jumps. This is the whole point: audio never chases the finger and never
lands on a moving strip.
- `advanceConveyor` returns `restSeconds` exactly once, guarded by
`SettlingGesture.hasReportedRest`. Two bugs already came from getting this wrong:
the spring used to pull its *displacement* toward zero instead of pulling the
strip toward the commit target (so it settled at the drag position), and a settled
gesture re-reported rest on every subsequent frame.
- A fling stops at the **end of rendered audio**, not at the end of the document,
so it never overshoots into silence or needs a long snap-back. A deliberate *drag*
may be taken further and settles back.
- A **tap on a chunk that already has audio** may commit past the contiguous
rendered run (`allowsUnrenderedTarget`, set from the tapped slot's state via
`isRenderedState`), because that is an explicit request to go there — the same
thing a click on the main timeline does. Momentum never gets that allowance, and
a tap on a chunk with no audio clamps. `commitSeek` deliberately does NOT re-clamp
to rendered audio: the physics has already resolved the target, and clamping twice
is how the allowance got lost.
- Reduced motion drops the sliding, the inertia and the jiggle and advances one
chunk at a time instead.

Rendering rules:

- **One stationary Canvas2D viewport with native-resolution cached artwork.**
  `conveyor-canvas.ts` rasterizes each visible chunk's bars, background and label
  once into played/unplayed images, then stamps those rigid images at fractional
  positions. No DOM translation, identity filter, WebGL pipeline or UA sniff.
  The overview still uses `WaveformSlot`; geometry is in `waveform-style.ts`.
- Standalone reproduction: `scripts/diagnostics/conveyor-motion.html`. Open it
  directly in a browser; no server or dependencies are needed.
- Chosen by a **user-visible minimal reproduction**: at 5.2px/s every DOM shape
  jittered, even a single rectangle; SVG rectangles were smooth but rounded
  bars jittered; **all canvas vector rows were smooth**. At 20/60px/s the DOM
  problem became imperceptible. The user confirmed the real canvas reader's
  movement was perfectly smooth on the affected low-DPI display. The old
  `filter: opacity(1)` improved probe scores but not the actual symptom.
- **One painter/clock.** The playing rAF loop advances `advanceSmoothedPlayhead`
  (rate-aware, slowly corrected to ~20Hz reports). A layout effect paints
  paused, gesture and reduced-motion positions instead. Motion and fill use
  the same position. React reports must not repaint over the frame loop.
- Backing pixels follow `devicePixelRatio`, including monitor moves while
  paused. Measure the actual canvas content viewport: a 64px bordered wrapper
  contains a 62px canvas. CSS must not resize a wrongly sized backing image.
  Read CSS colors on layout/theme changes, not every frame.
- Binary search finds visible slots; peaks are lazily pooled/cached per scene
  (slots/peaks/scale). Only visible chunk images are retained. New peaks/slot
  states replace the scene; height, palette or density changes rebuild artwork.
  Never scan a book, re-pool peaks or re-rasterize contours on every frame.
- **Preserve native pixels.** Round texture backing dimensions up, then draw at
  `image.width / scaleX` and `image.height / scaleY`, NOT at the fractional slot
  width. The user found only native-density caching clean: direct vector redraw
  and 2×/3× caches all produced distracting edge crawl in BOTH Firefox and
  Vivaldi. Do not add supersampling as an assumed quality improvement.
- Played/unplayed artwork is clipped into disjoint regions at the same frame's
  playhead. No amber-over-muted double-compositing or per-pill clip stack.
- **Accepted visual trade-off (explicit user decision):** native cached 3px bars
  have confirmed smooth motion and clean edges, with slight brightness pulsing
  remaining on the low-DPI display. A tested linear-light WebGL prototype removed
  the pulse (~0.23% vs ~5.45% luminance variation) but looked softer/fuzzier while
  moving. The user preferred native Canvas2D and simplicity. Do NOT claim the
  pulse is eliminated or ship the rejected GPU pipeline. Fractional 2.125px gaps
  reduce synchronized edge coverage, but cannot guarantee constant luminance.
  Average sRGB code values are not emitted light; any brightness measurements
  must convert them to linear light first.
- Canvas content is decorative (`aria-hidden`); group/readout and main timeline
  keep their semantics. Gestures remain strip-level with touch-action pan-y;
  grabbing starts at the painted position, and seeking commits only at rest.
- Scale stays duration-proportional from average chunk duration; the reader
  still supplies the states/priority. No frontend scheduling derivations.

### Phone bottom dock

On phone widths (`(max-width: 767px)`) the transport and the conveyor move into
`ReaderDock.tsx`, fixed to the bottom in the thumb zone, and the top playbar keeps
the overview waveform, the clock and the settings gear (`showTransport={false}`).

- `useMediaQuery` takes an explicit `initiallyMatches` derived from
`window.innerWidth`, because jsdom reports every query as non-matching and the
first render would otherwise disagree with the CSS breakpoints.
- The dock adds `padding-bottom: env(safe-area-inset-bottom)` and the reader adds
bottom padding so the dock cannot cover the last text block.
- The diagnostic `ReaderSidebar` has no persistent phone toggle. Its overlay
  drawer opens from **Open details** in the reader title's existing ⋮ menu, while
  Smart Follow alone stays in the bottom-right above the dock. Keep diagnostic
  actions discoverable without competing with reading and playback controls.

### Playback ticks must not re-render the document

The player reports at ~20Hz. Only the active overview slot may re-render:

- `TimelineSlotItem` is memoized on primitives and receives `playheadForSlot`,
  constant for every slot except the one under playback.
- `ReaderPage` keys `timelineSlots` / `playedIndexes` on chunk states, not fill;
  `ReaderTextBody` is memoized. On 300 chunks, ~39–42ms/frame became ~17.3ms.
- The conveyor has no React slot list: its frame painter reads visible chunks
  only; a player report updates a ref without repainting it.
- Tests: `WaveformTimeline.test.tsx` counts slot renders; `ChunkConveyor.test.tsx`
  pins painter ownership/scene reuse; `conveyor-canvas.test.ts` covers fractional
  positions, fill, gaps, caching, book-sized bounded work and backing pixels.
  Playwright checks actual canvas pixels, theme/resize repaints, gestures and
  rigid native-image filtering at fractional positions/DPR 1, 1.5 and 2. The
  earlier <1% luminance experiment is not the chosen visual acceptance contract:
  the user explicitly preferred sharper native caching over linear-light filtering.

### Two historical bugs worth protecting against

1. **Never define a component inside `ReaderPage`.** `ReaderContent` was once
   defined inline, giving it a new identity on every render; during playback
   the reader re-renders ~20×/s, so React unmounted/remounted the whole content
   subtree (including the sidebar toggle button) on every tick, swallowing
   clicks. It now lives at module scope and takes props. If you add a new
   sub-render, keep it a module-level component.

2. **A finished terminal job must converge to "ended" without a browser
   `ended` event.** MSE does not always fire `ended` at the end of the stream.
   `useMediaSourcePlayer.updatePlaybackState` reconciles this: for a terminal
   job whose playhead is frozen at the end of the fully-buffered stream
   (within `TERMINAL_END_EPSILON_SECONDS`), it pauses the audio and clears
   `isActuallyPlaying`/`isWaitingForData`, which lets `ReaderPage` reset
   `playIntent` and clears the stuck spinner. Do not gate this on extra UI
   conditions in `Playbar` — fix it in the player/controller layer.

### Gap-aware playback model

The frontend intentionally supports the backend finishing chunks out of order.

Implemented behavior:

- timeline can show later written chunks even if earlier chunks are still missing
- automatic playback only follows the contiguous written run from the current playback anchor
- if chunks `1,2,3,6` exist, normal playback stops after `3` and waits for `4`
- chunks `4` and `5` show as expected-but-missing
- chunk `6` shows as ready-after-gap, but is not auto-played
- clicking a later ready chunk is allowed and creates a new playback anchor

This is intentional. Do not "simplify" it back to auto-skipping gaps unless the user explicitly asks.

### Timeline rendering model

The user strongly preferred the more continuous-looking playbar over the earlier equal-width chunk-slot version.

Current visual behavior:

- written chunks use real duration-based sizing
- missing/unrendered chunks use fixed placeholder sizing
- the bar should still feel like one continuous timeline rather than a row of disconnected boxes
- seeking within a playable chunk is granular and based on exact click/drag position

If changing the playbar, preserve that overall feel unless the user asks for a redesign.

### Completed-job local playback rules

Completed jobs behave differently from in-progress jobs.

Implemented behavior:

- completed jobs are local-only from the reader's perspective: the scheduler
  heartbeat is not sent and `JobManager.update_playback` never moves the
  position, buffer or totals of a terminal job
- the **listener flag is still tracked** (`is_active_listening`), because
  folder warming is derived from it (see “Scheduler: folder-aware warming”).
  Pausing clears it, and `expire_stale_listeners` expires it on terminal jobs
  too, so a closed tab cannot keep a successor warmed forever
- listening progress (position + heard chunks) still goes over HTTP: it is what
  makes read state and auto-advance/replay correct
- download remains available
- local playback after completion still needs to keep the custom play/pause button honest

Important historical lesson:

- reaching the end of a completed job should be treated as a real ended/paused state
- if the user then seeks on the timeline, that explicit seek may need to re-arm local playback intent immediately rather than waiting for inconsistent browser follow-up events

If you see bugs where the hidden audio plays but the button still says `Play`, or where the button says `Pause` after ending, look at the synchronization between:

- terminal-job audio events in `ReaderPage`
- `playIntent`
- explicit timeline seek handlers

### Render-stall banner (producer health in the reader)

A starved player used to spin "Buffering…" forever, even if the backend had
stopped producing for good. The reader now distinguishes "slow" from "stopped":

- `transport.ts` owns the pure decision, `isRenderingStalled(state,
  secondsSinceChunk)` (threshold `RENDERING_STALL_SECONDS = 25`). It is true only
  when playback is wanted (`playIntent`), actually starved (`isWaitingForData`),
  the job is non-terminal, and no new chunk has arrived for the threshold.
- `ReaderPage` tracks `lastChunkAtRef`, reset whenever the written-chunk count
  changes or the job changes, and re-checks on a 5 s poll while playing. Do not
  measure "since mount" — a deep buffer could run for minutes without a new
  chunk while healthy.
- `RenderingStallBanner` is dismissable and offers **Retry**, which re-fetches
  reader state and re-activates the job (`refreshReaderState` + `activateJob`)
  so scheduling resumes. A recovered producer clears the dismissal so a later
  stall is shown again.
- This is the frontend half of the scheduler's health signalling: a stalled or
  blocked producer is visible to the listener instead of an endless spinner.
  Recovery itself is automatic (see "A blocked dispatcher recovers by itself");
  the banner's Retry is the manual nudge, and Admin → **Reset provider** remains
  the manual escape hatch for a provider that keeps failing.

### Scheduler affinity guidance (jobs page + reader)

`GET /api/status` (`RuntimeStatusResponse`) exposes the scheduler's current
model/voice affinity plus the bounded affinity windows. These are dispatch hints,
not observations of audio.cpp load state. The store keeps the status fresh from
the `scheduler_state` WebSocket tick and `useRuntimeStatus()` fetches it once on
mount.

- `JobCreateForm` defaults to the user's remembered choice, then the scheduler
  affinity hint, then the application default. It filters every voice by model
  compatibility and never claims a remote package is loaded.
- `ReaderPage` can explain that a different package's requests currently have
  affinity while the viewed job has unwritten chunks. The message is about
  scheduler order, not remote GPU state.
- A custom voice ID is private. `/api/status` returns the current voice hint only
  when it is built in or owned by the requesting account.

Do not re-derive affinity in the frontend and do not rename it to remote
"residency" in user-facing copy. audio.cpp alone knows what is loaded.

### Remembered create-job defaults (`/api/settings`)

The model/voice a user picks in the create-job form is remembered per user and
becomes the form's default. It is account settings, not job or inference state:
`User.preferred_model_id` / `.preferred_voice_id` on the user row, read and written
by `app/users/settings.py` (`UserSettingsService`, one transaction per call,
`uow.users.save`), exposed by `GET`/`PUT /api/settings` and consumed through
`state/user-settings.ts` / `useUserSettings()`.

- The form's default order is **remembered choice → the account's effective default
  (`default_voice_id`, the seeded example) → first compatible voice**. For a model it
  is **remembered → catalog default**.
- `GET /api/settings` returns a derived `default_voice_id` (never stored) so the form
  agrees with what the server picks when a job omits the voice. `VoiceCatalog` accepts
  a seed-key alias but `POST /api/jobs` stores the resolved UUID.
- The form writes on a **select change** (literally "what I picked last"), not on job
  creation, so a selection survives even if the job is never submitted. The write is
  best-effort and never blocks submitting; unknown ids are rejected (`400` unknown
  model, `404` unknown voice) and store nothing.
- `null` fields mean "never chosen", which is why the form falls back to the account
  default. Do not write a default on the user's behalf — only an explicit selection is
  remembered.

### Missing job ids redirect home (and stale jobs are revalidated)

Unknown *paths* are handled by the catch-all route in `App.tsx`. A real route
(`/jobs/:jobId`) pointing at a job the backend no longer has is handled inside
`ReaderPage`:

- a `404` (`ApiError.status === 404`) sets `missingJobId`, and the render turns
  that into `<Navigate replace to="/" />`. `replace` keeps the dead URL out of
  history so Back does not bounce through it again.
- `missingJobId` stores the **id**, not a boolean, so navigating to a different
  job clears it during render instead of needing a reset effect.
- **never** redirect on a network error or a 5xx. "The job is gone" and "the
  server is unreachable" are different states: only the former is terminal. A
  transient failure must stay on the page and retry.

Revalidation, in priority order:

1. **On WebSocket reconnect.** The live client only returns through
   `reconnecting` after a real drop, so a first connect (`connecting` → `open`)
   is ignored (the initial load already fetched). A genuine reconnect means the
   server restarted, and since jobs are in-memory the one we hold may be gone,
   so `refreshReaderState("reconnect")` runs. This is the only thing that catches
   a job which vanished while the tab stayed open: a completed job has polling
   off and will never receive another event.
2. **Bounded fallback retry.** The initial load can still race a backend restart
   (the page reloads while the API is down), so the request fails with a network
   `TypeError` — no status at all. The reader retries up to
   `INITIAL_LOAD_MAX_RETRIES` times; a reconnect resets the budget. While inside
   that budget the UI shows a neutral "Reconnecting to the server…" state, not a
   red error, because a restart is the common cause; when the budget is spent it
   surfaces the real error instead of polling a dead backend forever.

Do not collapse the retry back into the job-loaded polling condition, and do not
replace it with a status check: the whole point is that the first response can
have no status. Keep the 404-vs-network split intact.

Jobs are persistent, but a missing or purged ID is still redirected to the
library. Only a real 404 triggers that redirect; network and server failures stay
visible and retryable.

### Reader text rendering (canonical text + upcoming tail)

The reader renders blocks derived from the canonical text, never from the raw
paste:

- one block per planned chunk (these carry the active/played styling, the refs
  used for scroll sync, and the chunk numbers)
- one trailing dimmed block for text the planner has not reached yet

That trailing block is load-bearing. Chunk planning is deliberately lazy
(`_needs_more_planning` keeps only a few chunks ahead), so before it existed a
long paste looked truncated: the DOM simply stopped after the last planned chunk.
`buildReaderTextSegments` renders the whole tail when it is under
`FULL_TAIL_RENDER_CHARS` (200k chars — covers chapters) and a bounded
`UPCOMING_PREVIEW_CHARS` preview above that (covers books without building a
multi-megabyte DOM).

Keep the chunk blocks' `content-visibility: auto` — a book accumulates thousands
of blocks and offscreen layout is what makes them expensive.

`ReaderChunkBlock` is **memoized**, because playback re-renders the reader ~20x/s
while at most a couple of blocks change state per tick. This only works while its
props stay stable: `onRegisterChunkRef` and `onJump` must be `useCallback`s in
`ReaderPage`. `ReaderText.test.tsx` pins the DOM-node-identity contract, and
`ReaderPage.test.tsx` pins it end to end during playback.

Each block exposes `data-chunk-block={index}` and
`data-chunk-state="active|played|idle"`, which tests and e2e use instead of
matching Tailwind class strings.

## How the system works

High-level pipeline:

1. User creates a job from pasted text or `.txt` upload.
2. `JobManager` stores canonical source text and job state through the database seam.
3. `ChunkPlanner` lazily emits startup/safety/steady-state chunks.
4. `SchedulerService` ranks renderable chunks across all jobs.
5. `SynthesisWorker` resolves the owner-authorized voice prompt and submits one chunk.
6. `AudioCppProvider` sends one bounded HTTP request and validates the returned WAV.
7. `MediaStore` packages WAV output into fragmented MP4 AAC segments via `ffmpeg`.
8. Backend serves authenticated manifest and init/media segment URLs.
9. Frontend appends segments with `MediaSource`.
10. WebSocket metadata events trigger authoritative HTTP reconciliation.

## Job, scheduler, and playback policy

Important behavior:

- jobs are containers; chunk tasks are what actually get scheduled
- paused jobs are excluded from **dispatch**, not just deprioritised:
  `JobManager.renderable_chunks()` skips them (a paused job always has
  plan-ahead chunks in `PLANNED`) and `mark_chunk_written` preserves `PAUSED`
  instead of rewriting it to `QUEUED`/`PLAYING`. **Pause is the only intentional
  stop**: by default every other job renders its whole text, and being far
  ahead of the listener never stops background inference.
- priority bands: `0` an active listener below `target_buffer_seconds` (60s)
  preempts everything; `1` an active listener between the target and the
  comfortable buffer (`max_prebuffer_seconds`, 300s) \u2014 keeps the listener ahead
  enough to raise speed or skip; `2` background jobs **and** listeners already
  at/above the comfortable buffer (they round-robin together); `99` paused.
  These bands are priority only; they do not stop planning.
- ordering is by **turn, not completion**: within band 2 an ahead-of-the-listener
  job renders alongside background jobs instead of stalling.
- jobs are scheduled fairly in **turns by amount of work**, not by absolute
  chunk index: the dispatch sort key uses a **per-job ordinal** (0 = that job's
  next chunk), so a job at chunk 500 and one at chunk 10 each contribute their
  next chunk. Within one job, chunks always render in index order — an index is
  never skipped except when a chunk is failed/skipped.
- dispatch is **one chunk per audio.cpp request**. Do not reintroduce local
  batching or infer audio.cpp request parallelism from the old Python provider.
- chunks are grouped by `(model, language, voice)` for request affinity and
  fairness. `_ordered_for_dispatch` owns both real dispatch order and the Admin
  queue ranking.
- scheduling remains buffer-aware.
- the render-ahead cap is **opt-in and off by default** (`render_ahead_seconds`,
  0 = unlimited). A positive value stops *planning* new chunks for a job once it
  has that much rendered audio buffered; `Job.render_to_end` overrides it.
- `is_active_listening` expires after `active_listener_timeout_seconds` without
  a playback report, so a closed tab cannot keep urgent priority forever.
- the planner keeps `plan_ahead_chunks` ready per job, but dispatch still sends
  exactly one chunk at a time.
- model and voice counters are **request-affinity hints**, not claims about
  remote residency. audio.cpp alone owns model loading, eviction, VRAM, and its
  five-minute idle-unload timer.

## Long documents and canonical text

This app is expected to swallow whole chapters and whole books, so the text
pipeline has two invariants that must not be broken casually.

### 1. `Job.source_text` is canonical and normalized exactly once

`app/chunking/normalize.py::normalize_source_text` runs **once**, in
`JobManager.create_job`. It collapses `\r\n`, space/tab runs and 3+ newlines, and
strips the ends. Everything downstream assumes that:

- `ChunkPlanner` reads `job.source_text` as-is and never normalizes
- `ChunkRecord.char_start` / `char_end` are plain indices into that string
- the frontend slices it directly (no `normalizeText` in the client)

Normalizing per chunk (or per render) makes long documents quadratic: a 3 MiB
book re-filtered the whole text on every `plan_next` (~500 s of pure regex work)
and on every reader render. Do not add a second normalization call site.
`server/tests/unit/test_normalize.py`, the planner coverage test, and
`web/src/features/reader/reader-model.test.ts` pin this split.

`ChunkPlanner.plan_next(text, offset)` is also **window-bounded**: it inspects
only ~1.2 targets past the cursor instead of slicing and scanning the whole
remainder, which would copy every remaining character once per chunk.

### Chunk lifecycle: who owns what

The chunk pipeline has exactly one owner per concern, and it is worth knowing
before touching any of it.

- **`ChunkPlanner` is pure.** `plan_next(text, offset) -> ChunkPlan | None` never
touches the job. `JobManager.add_planned_chunk` stores the chunk *and* advances
`job.planner_cursor` atomically, so a plan that is computed but never stored (an
aborted tick, a raised error) cannot silently skip a slice of the document — the
earlier version advanced the cursor before the chunk existed.
- **`ChunkStatus` sets live in `app/jobs/models.py`.** `PENDING_CHUNK_STATUSES`
and `UNFINISHED_CHUNK_STATUSES` are the only definitions; `queue_depth`,
`renderable_chunks`, the scheduler's approval loop and the admin snapshot all
import them. Do not re-list statuses at a call site (that is how five copies
drifted apart).
- **`Job` owns the live take.** `Job.chunks` keeps every record ever created
(history the queue inspector shows); `Job.active_chunks()` / `active_chunk(i)`
return the live take of each index and `Job.activate_chunk_version` is the only
writer of `deprecated`/`active_chunk_version`, so the two can never disagree.
Activating an older take without deprecating the newer one used to leave two
live records for one index — which duplicated timeline seconds, kept the
rejected take in the download, and let the reader pick the wrong one.
- **`JobManager._refresh_derived`** recomputes counts, `start_seconds`, the
playable run and `buffered_seconds` in one pass over the live takes. Every
mutation that can change them (write, failure, reprocess, take switch, voice
change) ends there, and derived values are **stored**, not recomputed per read:
`update_playback` runs ~20×/s and used to re-sort every chunk each time.
`buffered_seconds` is always `contiguous_written_seconds - playhead` (what the
listener can actually hear); the write path used to count written audio *after*
a gap, so a gap job's buffer read fuller than it really was.
- **`Job.total_chunks_emitted` is the number of distinct chunks**, derived from
`next_chunk_index`. It used to be `len(job.chunks)`, so one reprocess made a
25-chunk book report 26 chunks (the reader uses it as the document's size).
- **`JobManager.downloadable_chunks`** is the download range: live takes,
written, contiguous from index 0. Walking all records exported the rejected
audio and stopped the download at the first reprocessed index. It returns
*chunks*, not paths: `MediaStore.download_wav_paths` resolves where each take
lives (see "Rendered media is durable").
- **Each take has its own files.** The worker passes `chunk.version` to
`MediaStore.package_wav_chunk`, so a reprocess writes `00001_v1.{wav,m4s,peaks}`
and leaves `00001.*` alone, and the chunk/peaks routes honour `?v=` (the version
`chunk_to_response` embeds in the URL). The worker used to package every take
under the versionless name: versions were decorative on disk, so switching back
to the old take played the new audio.
- **`set_active_chunk_version` bumps `audio_epoch`.** The reader keys its media
stream on the epoch; without the bump a session that already buffered the old
take keeps playing it and the switch looks like a no-op. It does not reset the
playhead — a take swap is not a full re-render.

Coverage: `tests/unit/test_planner.py` (purity, window bound, exact tiling),
`tests/unit/test_jobs.py` (live vs superseded takes, counts, export, take
switch), `tests/unit/test_media.py` (per-version files), and
`tests/integration/test_api.py` (versioned segment serving, `active_chunk_version`
in the payload, reprocess inheriting the edited text, unknown version → 404).

### 2. Size limits live in one setting

`READFLOW_MAX_SOURCE_BYTES` (default 64 MiB) bounds one job's source text and is
also used as the multipart part limit. `POST /api/jobs` parses its own form
(`read_job_form`) instead of using FastAPI `Form(...)`/`File(...)` parameters,
because those always parse with Starlette's 1 MiB `max_part_size` — that default
made a long *paste* fail (`400 Part exceeded maximum size of 1024KB.`) while the
identical `.txt` upload succeeded. Starlette rewrites its own part-size breach
into a 400 before the route sees it, so `read_job_form` translates that specific
message into a 413 that names the configured limit.

## Exact audio.cpp Integration Contract

`server/app/synthesis/provider.py` is a deliberately small HTTP adapter. One
scheduler dispatch becomes one `POST /v1/audio/speech` request containing:

- the model catalog's stable remote id;
- one chunk's text and language;
- one base64 WAV reference plus its exact transcript;
- `response_format: "wav"`;
- a bounded `max_tokens` budget derived from the chunk length.

The adapter streams into a configured byte limit, validates PCM WAV structure and
metadata, rejects implausibly long output, and accepts the optional
`X-AudioCPP-RTF` metric. Validation responses never include upstream detail because
an upstream server could echo the private transcript. Timeouts are ambiguous:
the worker requeues without charging the chunk's permanent retry budget, and the
scheduler resets only its local HTTP adapter after backoff.

**audio.cpp never reports truncation, so the adapter infers it.** There is no EOS
flag in the response; the only observable signature of a sample that ran into
`max_tokens` is audio length. A capped take comes back exactly one codec frame
short of the budget, and a frame is **80 ms (12.5/s), not 1/12 s** — the
checkpoint is called "12Hz" but `CODEC_TOKENS_PER_SECOND = 12.5` is the measured
truth (a 640-token cap returns 51.12 s = 639 frames, and the POC's 655.28 s
runaway was 8192 frames). The old `12` made every capped take look 4% short, so
nothing was ever detected. `hit_token_budget` is length-only and uses the same
constant as `generation_budget`. A flagged take is re-asked **once**, alone, at
double the budget (capped at `MAX_SYNTHESIS_TOKENS`), which is the repair the
pre-audio.cpp `QwenProvider` had and the migration originally dropped. The retry
is opportunistic: when it also hits the budget, or when it comes back
implausibly long (`SynthesisBadAudioError`), the first take is kept and stays
`truncated=True`, so `SynthesisWorker` warns and records
`synthesis_truncated` telemetry instead of shipping a clipped ending silently.
Do not turn this into a retry loop — one bounded repair per chunk, then the
worker's normal per-chunk attempt policy decides what happens next.

Reference WAV base64 is cached in a small bounded LRU. Do not log request bodies,
source text, reference audio, or transcripts. Do not probe `/health` and claim a
model is warm: audio.cpp exclusively owns lazy loading, `max_loaded_models: 1`,
and the five-minute idle unload configured in `deploy/audio-cpp/server.json`.

The fake provider remains the deterministic CI/development path. It generates WAV
bytes off the event loop and obeys the same one-chunk catalog contract.

## Voice System

A voice is a reference recording plus its exact transcript. **Every voice is
account-owned**, including the bundled examples; there is no shared built-in
catalogue at runtime.

```text
<READFLOW_MEDIA_DIR>/users/<user-id>/voices/<voice-id>/
  ref.wav      reference audio (client always sends mono PCM WAV)
  ref.txt      the exact transcript
  meta.json    description + model assignment (a mirror; the DB is authoritative)
```

- `server/voices/{suzy,howard}` are **templates**. `VoiceTemplates` validates them at
  startup (missing files, empty transcript, invalid WAV, out-of-range duration all fail
  fast). `VoiceSeeder` copies each template into an account exactly once, tracked by
  `User.voices_seeded_at`; startup backfills accounts created before the feature. The
  copy is an ordinary voice: editable, re-recordable, deletable, and **never recreated
  after deletion** (`ensure_for_user` is a no-op once the marker is set). Tests create a
  template dir with a tiny generated WAV so the app fixture does not copy 7 MB per test.
- `VoiceStore` derives paths from `(user_id, voice_id)` and writes every file through
  `media/durable.py`. `meta.json` is a mirror for portability, never the source of
  truth for the API.
- Ids are plain UUIDv7s (`new_id()`); the old `custom_<uuid>` prefix is gone.
  `seed_key` (`suzy`/`howard`) exists only for seeding and default resolution and is
  never on the wire. `VoiceCatalog.require_for_user` accepts a seed key as a stable
  alias, but job rows always store the resolved UUID.
- Creation and reference replacement validate a 3–60 s PCM WAV, bounded
  name/description/transcript, and at least one assigned model.
  `ModelDefinition.supports_voice_cloning` gates which packages may be assigned;
  `require_compatible` enforces the assignment when a job is created, reprocessed, or
  its voice changes. `/api/settings` also returns a derived `default_voice_id` (the
  account's seeded example, usually Suzy) so the create form agrees with the server.
- Every repository read/write is owner-scoped; only the scheduler's `prompt_for` uses
  `get_any`, because it needs the owner from the row. A voice cannot be deleted while
  any of its owner's jobs references it.
- HTTP surface: `GET /api/voices`, `POST /api/voices` (multipart; repeated
  `model_ids`), `PATCH /api/voices/{id}` (metadata/transcript/assignment),
  `PUT /api/voices/{id}/reference` (new audio + optional transcript),
  `DELETE /api/voices/{id}`, `GET /api/voices/{id}/reference`.

The frontend records/uploads with `features/voices/useVoiceRecorder.ts` and
`lib/audio-wav.ts` (decode → mono 24 kHz → 16-bit PCM WAV), so the server's single
validated format does not leak into the UI. Voice management is one
`VoiceLibraryPanel`, rendered both at **Settings → Voices** and in the create-job
dialog.

## Model Lifecycle Rules

`ModelManager` tracks only ReadFlow's local adapter activity and error state. It
validates catalog membership, marks requests busy/idle, and can reset the local
HTTP client after an ambiguous failure. It does **not** know whether a remote
model is loaded and exposes no warm/evict operation.

audio.cpp owns the real lifecycle: the checked-in registry enables lazy loading,
keeps at most one model loaded, and unloads it after five idle minutes. Admin
settings must never recreate device, VRAM, concurrency, warm/evict, or idle-timeout
controls in ReadFlow.

## Media Delivery

Implemented via `MediaStore`.

Current media format:

- fragmented MP4
- AAC audio
- init segment plus `.m4s` media segments

Packaging path:

1. provider returns WAV bytes
2. the WAV is written **and kept** — it is the source for the lossless `.m4a` export
   (`build_export_file` re-encodes those WAVs), so do not "clean up" the `.wav` files
3. `peaks.py` derives the playbar bins from the same bytes (vectorised, see below)
4. `ffmpeg` converts WAV to fragmented MP4
5. the MP4 is split into init/media segments and then **deleted** (it is the only
   disposable intermediate)

Both packaging and the export run off the event loop (`asyncio.to_thread`). That is
load-bearing: packaging an 8-chunk batch inline held the loop for the batch's total
ffmpeg + peaks time, and a book-sized download froze every HTTP and WebSocket request
for the length of the re-encode (measured p99 1.54 s before, 1.0 ms after). Never move
`package_wav_chunk` or `build_export_file` back into the async path without offloading
them.

Rendered media is under
`READFLOW_MEDIA_DIR/users/<user-id>/audio/<job-id>/chunks/` (see "Rendered media is
durable" below). There is no retention cleanup daemon yet; purging a job from the
trash is what removes its directory. Every `MediaStore` path method takes `user_id`
first, so an operation always states whose audio it is touching.

### Rendered media is durable

**A finished chunk is finished.** Once a chunk's audio is on disk and marked `WRITTEN`, nothing in the system may render it again except an explicit user action (reprocess, voice change, full re-render). A restart resumes rendering instead of redoing it. That contract has three parts, and each one was added because the previous state silently broke it:

1. **The data root is required, never guessed.** `DataRoot` raises `MediaDirNotConfiguredError` (with `MEDIA_DIR_HELP`) when `READFLOW_MEDIA_DIR` is blank, so the server does not start, and `MediaDirNotWritableError` when the path cannot be created or written (the usual container cause: a root-owned volume while the api runs as UID 10001). It used to fall back to the system temp dir: `/tmp` is a tmpfs on Fedora and inside containers, so a reboot deleted 152 rendered chunks while Postgres still called them `WRITTEN`, and startup reconciliation (correctly) requeued every chunk of every job. `scripts/dev.sh` also checks the variable up front so the failure is one line instead of a traceback in `api.log`.
2. **Writes are atomic and flushed.** `media/durable.py::write_bytes_durable` writes to a temp file in the same directory, `flush` + `fsync`, `os.replace`, then fsyncs the directory. A `write_bytes` left a *short* file when the process died mid-write, and `chunk_files_exist` only asked whether the path existed, so truncated audio was accepted and served forever. Now a file that exists is a complete file.
3. **Paths are derived, never stored.** `chunks.segment_path` / `chunks.wav_path` are gone. `MediaStore` derives every path from `(user_id, job_id, index, version)`, and `MediaStore.chunk_files_exist(user_id, job_id, chunk)` is the single answer to "is this take's audio still playable?". It requires **both** the `.m4s` and the job's `init.mp4`: a media segment cannot be appended to a `MediaSource` without the codec init, so a job whose init vanished has no playable audio even with every segment present. Storing absolute paths made changing the data root (a new volume, a bind mount, a different dev root) indistinguishable from deleting every file.

Startup reconciliation (`app/jobs/recovery.py` + `JobManager.recover_after_restart`) therefore has exactly two jobs: requeue chunks left `RENDERING` (the batch died with the process, and the attempt is not charged), and requeue written takes whose audio is gone (clearing their duration/position). `RecoveryResult` reports `requeued_chunks` / `missing_audio_chunks`, and `app.py` logs both — "it is re-rendering everything again" must be answerable from the log. `server/main.py` configures `logging.basicConfig` because uvicorn configures only its own loggers, so every `app.*` INFO record (that summary included) used to be silently dropped.

**A restart that cannot see the audio must not re-render the library.** This
happened for real, twice (929 chunks on Dec 6, 628 on Dec 12): a process booted
with a media root it could not see, startup recovery concluded that *every*
written take had lost its audio, and it requeued the whole library while the
files sat on disk. Three defences now exist, and each one alone would have
prevented it:

1. **A census line at startup** (`MediaStore.census()`, logged by `app.py` before
   anything is reconciled): `Data root <path>: N user(s), M job(s), K media
   segment(s)`. A
   process looking at an empty volume prints zeros — the wrong root is readable
   from the log instead of inferred afterwards.
2. **Recovery refuses a whole-library loss** (`MediaLoss.is_suspicious`: at least
   `MASS_LOSS_MINIMUM_CHUNKS` (25) missing *and* at least half the written
   takes). `recover_after_restart` then applies only the repairs that can never
   be wrong — interrupted `RENDERING` chunks and a stale listener flag — and
   skips the pass that discards rendered work, returning `refused_mass_loss`
   so `app.py` logs an error naming `READFLOW_MEDIA_DIR` and how to override
   (`READFLOW_RECOVERY_ALLOW_MASS_LOSS=1`) when a volume genuinely died. It also
   logs one WARNING per affected job with its missing/total take count.
   Fail-closed on purpose: a wiring regression makes it refuse *more*, never
   destroy more.
3. **A requeue no longer destroys the duration.** Nothing reads a duration for a
   non-`WRITTEN` chunk (`Job.recompute_derived` sums written takes only), and a
   re-render overwrites it, so keeping it costs nothing — while it is the only
   record of what a file on disk was worth. Re-marking a wrongly requeued take
   `WRITTEN` is then lossless instead of needing a re-render (or ffprobe).

Deliberate non-goals, per the user: no adoption of orphaned audio whose DB write was lost, and no migration tooling for an old media root. Losing one in-flight batch (~8 chunks, under a minute of GPU) is acceptable; extra recovery paths are not. `_write_durable` and the derived-path rule are what make a restart cheap, and both are pinned by `tests/unit/test_media.py` (required root, atomic rename leaving the previous file and no debris, segment+init requirement) and `tests/unit/test_startup_recovery.py` (a restart with intact audio re-renders nothing; moving the data root does not lose audio; a missing init requeues the job; recovery is idempotent). `MediaStore.package_wav_chunk`/`build_export_file`/`remove_job` and the recovery callback all take the owner.

### Download formats

`GET /api/jobs/{job_id}/download?format=…` exports the rendered run in one of
`m4a` (default), `mp3`, `opus`, `flac` or `wav`. The query value is a `Literal`,
so an unknown encoding is a 422 rather than an ffmpeg failure.

- **`server/app/media/download_formats.py` is the only place that knows an
  encoding's ffmpeg arguments, file extension and media type.** The route reads
  the extension/type for the `FileResponse` and the store appends the codec args
  to the same `ffmpeg` invocation, so they cannot disagree. Adding a format is a
  new table entry — no new branch anywhere.
- **Every format is one generation from the same lossless per-chunk WAVs**, so
  none of them compounds loss. `wav` is the untouched model output (offered for
  debugging; a book is many gigabytes), `flac` is lossless at
  `-compression_level 12` (the maximum — the user explicitly chose the smaller
  file over encode speed), and the three lossy formats are single-pass encodes.
- `opus` is Ogg/Opus; ffmpeg resamples 24 kHz TTS to Opus's native 48 kHz, which
  is expected rather than a bug.
- The export is still **one** ffmpeg run, on a worker thread
  (`asyncio.to_thread`), under `EXPORT_TIMEOUT_SECONDS`. A format choice does not
  change the concurrency story, and FLAC/MP3 encode faster than AAC.
- The reader control is `web/src/components/DownloadButton.tsx`: a split button
  (main button = the default format, caret = "Download as…"). Its panel is
  **portalled to `<body>`** with fixed positioning from
  `lib/download-menu.ts`, because the playbar's metadata row sets
  `overflow: hidden` so it can collapse on scroll — an inline popover was
  clipped to its first row. The panel closes on Escape, an outside press, page
  scroll and resize (`DownloadButton.test.tsx` and `download-menu.test.ts` pin
  those behaviours and the placement math).
- `web/src/lib/download-formats.ts` holds the menu's labels/hints and must list
  the formats in the same order as the server table.
- Downloads still go through `fetch` → blob → anchor click, so the whole file is
  held in browser memory (unchanged from the m4a-only implementation). That is
  fine for chapter-sized jobs; if someone reports the tab dying on a book-sized
  WAV, the fix is to make the button a plain anchor to the endpoint (letting the
  browser stream to disk) rather than to bolt more state onto this control.

## Frontend Behavior and Current Caveat

Frontend uses relative API URLs:

- `/api/...` (HTTP)
- `/api/ws` (WebSocket)

Transport layer: `web/src/lib/transport.ts` (HTTP client), `web/src/lib/live-client.ts` (WebSocket).

Dev-server behavior (this is the setup `scripts/dev.sh` relies on):

- `web/vite.config.ts` defines an HTTP proxy for `/api`
- `web/vite.config.ts` defines a WebSocket proxy for `/api/ws`
- both proxy to `http://127.0.0.1:8000`, so the ports are effectively fixed
- local dev is a same-origin frontend talking to the backend through Vite

Important caveat:

- if proxy behavior changes, remember that HTTP and WS proxying are both required
- do not "fix" WS problems by hardcoding backend URLs into the frontend runtime unless the user explicitly wants that
- the preferred architecture is relative frontend paths with proxy/reverse-proxy ownership of upstream routing

### PWA rules (static shell, explicit update)

`vite-plugin-pwa` in `web/vite.config.ts` generates a Workbox service worker in
both production and Vite development. It is deliberately an **application-shell
cache only**: there is no runtime caching for `/api` or rendered media. Do not
add an audio/API cache casually; that would create authenticated-data staleness,
media retention and quota/eviction responsibilities that the current player
intentionally does not have.

`web/src/pwa/updates.ts` owns registration, and `PwaUpdatePrompt` is the only
update UI. It uses a waiting-worker prompt rather than automatic activation,
because an automatic reload destroys the active `MediaSource` and interrupts a
listener. The bottom-centre action is raised above the phone reader dock or the
mini-player; preserve that placement. A reverse-proxied phone dev origin must
be HTTPS (the operator already owns TLS); `localhost` is the browser-only
exception. A PWA helps resume and installation but does **not** guarantee that
screen-off browser streaming survives OS suspension — retain the reader's
visibility/reconnect reconciliation path. See “Background playback with the
screen off” for what the app itself has to do about that.

**A stale shell looks exactly like an unfixed bug.** The worker is registered in
*dev* too (`devOptions.enabled`), and `registerType: "prompt"` means a tab (or a
phone resuming a PWA hours later) keeps running the cached shell until the
waiting worker is accepted. So:

- `web/src/lib/build-info.ts` exposes `__BUILD_ID__`, injected by
  `vite.config.ts` (git sha in CI, otherwise the config-load timestamp). It is
  shown in the reader settings dialog (both layouts) and in the reader
  diagnostics drawer.
  **If that line is missing, the client is not running current code** — check
  that before investigating a “still broken” report.
- `pwa/updates.ts` re-checks for a new worker when the app becomes visible or
  the window regains focus, so a resumed PWA gets the update prompt instead of
  silently staying stale. It does not activate anything automatically (that
  would tear down the active `MediaSource`).

### Background playback with the screen off (phone)

Listening with the phone locked is the point of the app, and two browsers'
behaviour makes it fail in a way that looks like a network stall:

- **A hidden page receives no `requestAnimationFrame` callbacks at all.**
- **`timeupdate` stops as soon as the element stalls**, which is exactly what
  happens when the last buffered chunk of a job runs out (MSE usually does not
  fire `ended`).

So the frame-loop-only playback tick left *nothing* running between “the last
chunk finished” and “the listener turned the screen on”: the terminal-end
reconcile never fired, folder auto-advance never ran, and the streaming window
stopped being topped up. That is the reported “it sits on the next chapter until
I wake the phone”.

What guarantees background progress now:

- **`PLAYBACK_HEARTBEAT_MS` (500ms) interval** in `useMediaSourcePlayer` runs
  `updatePlaybackState` alongside the frame loop. It is what detects the end of
  the stream, feeds the auto-advance rule and keeps the window topped up while
  hidden. Browsers clamp hidden timers to ~1s, which is plenty; do not replace
  it with rAF, and do not gate it on `document.visibilityState`.
- **`mediaSession` integration** (`web/src/player/media-session.ts`, wired in
  `PlayerProvider`): the chapter title, play/pause, and next/previous chapter
  are available from the lock screen and headset buttons, and an active media
  session is how the OS recognises the page as background media instead of
  freezing it. Actions go through the same intent as the on-screen controls;
  unimplemented actions (`seekbackward`, `seekto`, `stop`) are registered as
  `null` so the lock screen never shows a dead control.
- **The element's state is adopted in both directions, because the OS may never
  call the app at all.** Chromium's MPRIS/hardware play-pause toggles the media
  element *directly* and never invokes the registered action handlers (verified
  on this machine: handlers registered, zero invocations, element paused). So a
  media-key pause left `playIntent` at `true` forever: the playbar showed
  “Starting…” with a spinner, the media session kept advertising "playing", and
  every later key press repeated the same pause. `useMediaSourcePlayer` now
  reports an **external pause** (via `onExternalPause`) — the element stopped
  after really playing, nothing in the app asked it to, the listener still
  wanted audio, and it was *not* the end of the rendered audio — and
  `PlayerProvider` clears the intent and reports it. A `play` the app did not
  start sets the intent again (the OS resumed the session). Two things are
  deliberately excluded from the external-pause report: our own pause
  (`pausePlayback`, a stream rebuild — flagged through `pausedByUsRef`) and a
  stop at the end of the rendered audio, which is producer starvation and must
  keep the intent so the next chunk resumes playback.
- Playback reporting already flushes on `visibilitychange`/`pagehide`, and the
  reader re-fetches on resume, so progress and job state reconcile after a
  suspension.

Still not guaranteed by any of this: an OS that kills the renderer outright
(memory pressure, vendor battery saviours). Nothing on the page can prevent
that; the resume path is what recovers afterwards. iOS Safari is weaker than
Android here because it suspends a non-playing page aggressively — that is one
of the reasons Chromium on Android is the reference target.

Tests: `media-source.test.tsx` → “reconciles the end of the stream while the
page is hidden (no animation frames)” (rAF is stubbed to never fire; the
heartbeat alone must produce `ended`), and `media-session.test.ts` for the
lock-screen surface.

## Local dev entry point: `scripts/dev.sh`

The user asked for one command that runs the app locally during development, so this script —
not `uvicorn` by hand, not `bun run dev` — is the canonical local run path. Keep it that way
in docs and in any new tooling.

Shape: `start` (default) · `restart` · `stop` · `status` · `logs` · `test` · `test-e2e` ·
`lint` · `typecheck` · `help`, plus `--fake`/`--real`, `--cpu`, `--localhost`,
`--no-server`, `--no-web`, `--no-follow`, `--access-log`, `--memory`, `--with-db`,
`--with-audio`, `--wipe-db`.

Design rules that are deliberate and easy to break:

- **Provider defaults to `audio_cpp` (real).** `--fake` (or `DEV_PROVIDER=fake`) is the
  opt-in for inference-free UI work; the env var is exported to the child process
  explicitly, so an inherited value cannot leak the other way. `--real` selects the
  private audio.cpp HTTP provider.
- **Inference is a container the script owns, exactly like the dev database.** One named
  container (`readflow-dev-audio-cpp`), started on demand, reused when it already exists,
  left running across `stop` (the same rule as `readflow-dev-pg`), removed by
  `stop --with-audio`. It mirrors the `audio-cpp` Compose service — same pinned image
  (`READFLOW_AUDIO_CPP_IMAGE`, or `READFLOW_AUDIO_CPP_CPU_IMAGE` with
  `DEV_AUDIO_BACKEND=cpu`/`--cpu`), same `deploy/audio-cpp/server.json` registry, same
  read-only `READFLOW_AUDIO_CPP_MODELS_DIR`, same `--idle-unload-ms`/`--max-loaded-models`/
  `--no-ui` flags — plus the loopback publish a native api needs. Compose keeps the service
  private on its own network instead; the two must not drift apart, so change both together.
- **Only a loopback `READFLOW_AUDIO_CPP_URL` is managed.** Anything else (the Compose
  hostname, a remote host, a hand-started container) is reported as external and is never
  started, stopped or removed by this script.
- **Model packages are checked before the container starts.** `audio_cpp_missing_models`
  reads the registry and names every missing GGUF, because audio.cpp boots happily against
  an empty `/models` and only fails the first request. The failure exits with
  `make install-models` (or a different `READFLOW_AUDIO_CPP_MODELS_DIR`) as the fix.
- **A failed GPU start prints the CDI command instead of running it.** A stale CDI spec
  after a driver update is the usual cause; regenerating it is privileged, so the script
  only prints `sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml` and suggests
  `DEV_AUDIO_BACKEND=cpu`.
- **Ports are hardcoded 8000/5173** and are *not* configurable on purpose: Vite's proxy
  target is compiled against 8000, so an `--api-port` flag would silently desynchronize the
  two halves. A busy port is reported (with `ss`-derived owner pid) and left alone.
- **The web dev server binds `0.0.0.0` by default** (`DEV_WEB_HOST`; `--localhost` opts out)
  so the reader is usable from a phone with no extra setup, and the start/status boxes print
  the LAN URL whenever the bind is not loopback-only. The api keeps uvicorn's loopback
  default: LAN clients reach it *only* through Vite's `/api` proxy, so never "fix" LAN access
  by binding uvicorn to `0.0.0.0`. Vite 6 already allows IP-address hosts; a *hostname*
  (Caddy etc.) must be listed in `server.allowedHosts`, which `web/vite.config.ts` feeds from
  `HOST_URL` in the gitignored repo-root `.env` — dev-only, nothing host-specific in git.
- **`.env` is the one local config file.** The script sources `$ROOT/.env` (gitignored;
  the same file compose and Vite read) with `set -a` before its defaults, so
  `DEV_PROVIDER`/`DEV_WEB_HOST`/`HOST_URL`/`READFLOW_*` can live there instead of on each
  command line. Precedence is switches → file → inherited shell: the file beats an inherited
  variable, and `--fake`/`--real`/`--localhost` still beat the file (the provider is passed to
  the api child explicitly, so a stale value cannot leak either way). Keep it sourced rather
  than hand-parsed — that is what supports `export`, quotes and comments, and the failure is
  reported with the file's own name instead of `set -e`'s bare "command not found".
- **Never kill by pattern.** Only pids this script recorded are signalled, and each child is
  started with `setsid` so `kill -TERM -<pid>` reaches `uv run` *and* the `uvicorn --reload`
  child. Process groups are why `stop` cannot take out an unrelated dev server.
- **The API has one portable uv environment.** `make install` runs `uv sync --group dev`;
  there are no CPU/CUDA/Flash extras because the API contains no inference runtime.
  `dev.sh` never syncs implicitly and launches with `uv run --no-sync`, so a restart
  cannot modify `site-packages`. audio.cpp installation and model packages remain
  outside this environment.
- **Signal handling is split.** `startup_signal` (installed before the first child) stops
  everything if the user interrupts during startup; `cleanup` (installed before `follow`)
  also removes the state file. `follow` backgrounds `tail -F` and `wait`s on it, because a
  foreground pipeline defers the trap until tail exits on its own — which never happens.
  An earlier version used a bare `wait` in cleanup, which hung forever once `tail` outlived
  the script's own signal.
- **Port probing uses `ss -ltnH "sport = :PORT"`,** not bash `/dev/tcp`: `/dev/tcp/::1/...`
  is not parseable and Vite happily binds IPv6-only (`[::1]`), which made a real listener look
  like a free port.
- Status output distinguishes "ours" (recorded pid) from "up but not started here" — the
  latter must never be presented as managed by the script.
- Logs live in `.dev-logs/` (gitignored) and are tailed with coloured `[api]`/`[web]`
  prefixes; `NO_COLOR=1` and non-TTY runs get plain output. Starting the stack
  **rotates** the previous `api.log`/`web.log` into `.dev-logs/archive/`
  (`DEV_LOG_RETENTION`, default 10, kept per stream) rather than truncating them —
  a truncated log once made an outage impossible to diagnose. The stable log paths
  are what `logs`/`status`/`report_failure` read, so rotation must move, not copy.

## Testing Strategy and Expectations

This repo was built with testing as a first-class requirement.

## Root commands

Use these first:

```bash
make test
make lint
make typecheck
make test-real-model
```

What they mean:

- `make test`: web tests + mocked server tests
- `make lint`: Biome check (lint + format + imports) + Ruff lint + Ruff format check
- `make lint-fix`: the fixing counterpart (`biome check --write`, `ruff check --fix`, `ruff format`)
- `make typecheck`: TypeScript + Pyright
- `make test-real-model`: opt-in real Qwen tests

## Server tests

Important files:

- `server/tests/conftest.py` (fixtures: `app_services` = process scope,
  `services` = the user scope plus read-only access to the graph, `client`
  authenticated as the seeded dev account, `anonymous_client` for the auth tests)
- `server/tests/contract/` (both adapters, migrations, whole-app-on-Postgres)
- `server/tests/properties/` (Hypothesis: the chunk dirty diff)
- `server/tests/integration/test_auth_api.py`, `test_admin_api.py`,
  `test_ws_routing.py`, `test_query_budget.py`
- `server/tests/integration/test_api.py`
- `server/tests/integration/test_real_model.py`
- `server/tests/unit/test_provider.py`
- `server/tests/unit/test_scheduler.py`
- `server/tests/unit/test_config.py`
- `server/tests/unit/test_voices.py`
- `server/tests/unit/test_jobs.py`
- `server/tests/unit/test_planner.py`

Note: `server/app/jobs/test_manager.py` and `server/app/jobs/test_models.py` used to be
in-app test modules that pytest never collected (`testpaths = ["tests"]`), so they
reported 0% coverage while looking like protection. They were deleted; the behavior
they described now lives in `tests/unit/test_jobs.py` with the real suite. Do not put
tests back under `server/app/`.

Important testing decisions:

- normal tests force `READFLOW_TTS_PROVIDER=fake`
- normal tests force `READFLOW_SCHEDULER_AUTOSTART=false`
- real-model tests are gated behind `READFLOW_ENABLE_REAL_MODEL_TESTS=1`

### Important historical lesson: do not reintroduce `TestClient`

During this conversation, backend tests initially hung due to a bad interaction between the current stack and `FastAPI TestClient` / sync dependency execution / lifespan behavior under Python 3.13.

The fix was:

- build services inside the app lifespan
- make the router dependency `async def services()`
- use `httpx.AsyncClient` with `ASGITransport`
- use `app.router.lifespan_context(app)` directly in tests

This was not theoretical. It was found by reproducing hangs and tracing live stacks.

Future agents should preserve this test harness unless there is a very good reason to change it.

## Real end-to-end without inference (fake provider)

The unit and Playwright suites mock the backend. Before calling a reader, queue or admin change
done, it is worth one pass against a real API. `scripts/dev.sh --fake` is the supported path,
but the ports are fixed (8000/5173), so stop any running dev stack first — or run the API on a
spare port and point a throwaway Vite config at it (same plugins, `server.proxy` → that port).

What the pass should prove: chunks arrive live, Play advances the media clock
(`document.querySelector('[data-testid="reader-audio-host"]').shadowRoot`), chunk-jump /
reload / far-seek keep playing, the admin Queue tab fills in, and a completed job's Download
yields an `.m4a`. Killing the API mid-reader is the cheapest way to exercise the WebSocket
reconnect + 404 revalidation path — it should land back on the jobs page.

## Real audio.cpp test

`make test-real-model` is intentionally small and gated. It selects the
`audio_cpp` marker, sends one real reference-conditioned request to the configured
`READFLOW_AUDIO_CPP_URL`, and validates the returned WAV. The audio.cpp service,
model registry, locked model package, and built-in voice files must be available.
ReadFlow itself never checks CUDA or imports Torch. A connection failure means the
separate inference service is unavailable; it is not evidence that the adapter's
request contract is wrong.

### Playback speed verification (real browsers)

`playbackRate` cannot be verified in jsdom (no decoder and no independent media
clock). Use a real browser and actual packaged AAC/MSE media. The audio.cpp PoC
successfully decoded the four-model mixed stream in the then-current Playwright
Chromium and Firefox builds, so do not repeat the older claim that Playwright
Firefox categorically cannot decode AAC. Codec support is build-dependent and
must still be measured in the exact browser used for a report.

The recipe that actually measures playback speed, used to retire the old
Firefox workarounds:

1. Generate MSE media the way the server does (`-c:a aac -b:a 128k
   -movflags frag_keyframe+empty_moov+default_base_moof+separate_moof`), split
   `ftyp`/`moov` into an init segment and the rest into a media segment.
2. Serve it, plus a page that builds a `MediaSource`, appends init + media in
   `sequence` mode and plays at 2×.
3. Automate **system** Firefox (Selenium + geckodriver, `-headless`, pref
   `media.autoplay.default=0`). Playwright cannot drive system Firefox.
4. Measure `(audio.currentTime delta) / (performance.now delta)` over ~3 s. A
   working 2× shows ≈2.0; the bug shows ≈1.0 with `audio.playbackRate === 2`.

Results for Firefox 155 and 158 (2026) on AAC/MSE: plain element 2× ≈ 1.89–2.0,
with `createMediaElementSource` ≈ 2.0, with `preservesPitch=false` ≈ 1.88,
non-MSE blob ≈ 1.9. App-level checks (real Qwen job, real chunks) gave 1.996
for a completed job, 2.004 while chunks appended, 2.03 with the speed chosen
before pressing play, and 2.002 after a chunk jump rebuilt the stream. Pitch
preservation survives both paths: an `AnalyserNode` shows 440 Hz at 2× with
`preservesPitch=true` and 880 Hz with it disabled.

## CI

GitHub Actions currently runs:

- `web-ci`
- `server-ci`
- `e2e`
- `Container check` (pull requests and pushes to main: build + boot `web` and
  the CPU `api`, verify migrations against a real Postgres)
- `Release` (manual dispatch only: compute the next version, run `CI` as a gate,
  build and push the CPU-only API and web images, create the tag and the GitHub Release)

It does **not** run tests against the separately deployed audio.cpp service.

That is intentional.

## Commands Agents Should Commonly Use

### Install

```bash
make install        # bun install (web) + portable API uv environment (server)
make install-models # install/check the four locked audio.cpp model packages
```

or per half:

```bash
cd web
bun install

cd server
uv sync --group dev
```

### Run the whole app (the normal path)

```bash
scripts/dev.sh              # api + web + the pinned audio.cpp container
scripts/dev.sh --fake       # api + web, deterministic provider; no inference service
scripts/dev.sh status|logs|restart|stop   # stop --with-audio removes the container
```

### Run backend alone

```bash
cd server
uv run uvicorn main:app --reload --port 8000
```

### Run backend in fake mode

```bash
cd server
READFLOW_TTS_PROVIDER=fake uv run uvicorn main:app --reload --port 8000
```

### Run frontend alone

```bash
cd web
bun run dev
```

## Important Environment Variables

Current useful env vars:

- `READFLOW_TTS_PROVIDER=audio_cpp|fake`
- `READFLOW_AUDIO_CPP_URL=<url>` (native default `http://127.0.0.1:8083`; a loopback
  URL is the container `scripts/dev.sh` starts, anything else is external)
- `READFLOW_AUDIO_CPP_MODELS_DIR=<path>` (the four locked GGUF packages the container
  mounts read-only; `DEV_AUDIO_BACKEND=cpu` swaps in the pinned CPU image)
- `HOST_URL=<hostname>` (dev/reverse-proxy only: Vite's allowed Host **and** the api's
  origin allowlist — `READFLOW_HOST_URL` is the same setting, so one value covers both)
- `READFLOW_SCHEDULER_AUTOSTART=true|false`
- `READFLOW_MEDIA_DIR=<path>` (**required**: the root of every account's durable data,
  i.e. `users/<uuid>/{audio,voices}`; `DataRoot` raises
  `MediaDirNotConfiguredError` with an actionable message and the server does not start
  without it)
- `READFLOW_VOICES_DIR=<relative path>` (the bundled example voice templates)
- `READFLOW_MAX_VOICES_PER_USER=<count>` (default 20)
- `READFLOW_MAX_SOURCE_BYTES=<bytes>` (default 64 MiB per job)

Runtime defaults live in:

- `server/app/core/config.py`

## Known Pitfalls

These are the main things future agents should know before making changes.

### 1. audio.cpp is the only inference runtime

The ReadFlow API has one CPU-only image and one portable uv environment. Do not
add Torch, Qwen, CUDA, FlashAttention, model files, or a Python inference fallback
to it. Production publishes two ReadFlow images only:

- `ghcr.io/tychart/readflow-api` — CPU-only application server
- `ghcr.io/tychart/readflow-web` — Caddy serving the SPA and proxying `/api`

The separately pinned audio.cpp image owns inference. Its four model packages are
installed on the host with `make install-models`, verified against
`deploy/audio-cpp/models.lock`, and registered by `deploy/audio-cpp/server.json`.
The model directory is mounted read-only and never baked into a ReadFlow image.

Do not remove or significantly change `server/Dockerfile` without preserving:

- build context **`server/`**, not the repo root;
- dependency layers before `COPY app/`;
- the migration entrypoint and Alembic files in the single runtime stage;
- bundled `voices/` templates and a writable `/data` for UID 10001;
- no Torch/CUDA/Flash packages or build targets.

**Podman GPU gotcha.** If audio.cpp fails with
`crun: cannot stat /usr/lib64/libEGL_nvidia.so.<old-version>`, the host CDI spec
is stale after a driver upgrade. Ask the user to regenerate it with the exact
privileged command documented in the deployment README; never attempt `sudo`
yourself. A real-inference test failure can also mean the separate audio.cpp
container or GPU device is unavailable, not that ReadFlow's HTTP adapter is bad.

### 3. WebSocket and transport ownership matter

The frontend transport layer went through several iterations.

Important lessons:

- keep frontend API and WS URLs relative (`/api/...`, `/api/ws`)
- let Vite or the eventual reverse proxy own upstream routing
- avoid hardcoded backend-origin fallbacks in frontend runtime code
- keep WebSocket connection ownership centralized rather than scattering socket lifecycles across components
- the socket is **lazily started**: `useAppBootstrap(enabled)` only connects when
  something needs live events (the jobs page watches live jobs; the reader
  watches non-terminal jobs). So "not connected and none wanted" is a real
  state. It is `idle` (`WebSocketStatus` lives in `types/events.ts`), and it is
  the store's default — never default to `connecting`, which claims an attempt
  that may never happen. `stop()` returns to `idle`. The navbar `ConnectionBadge`
  and the jobs panel both read this one status; do not let one of them translate
  it differently (the panel used to hard-code "idle" while the badge showed the
  raw `connecting`).

If debugging WS issues, inspect:

- `web/vite.config.ts`
- `web/src/hooks/useAppBootstrap.ts`
- `web/src/lib/live-client.ts`

### 4. Runtime state is ephemeral

Jobs, telemetry, and runtime admin changes are in memory only.

Do not assume restart persistence.

### 5. Voice switching re-queues pending chunks in place (and can re-render everything)

A voice change is **not** a discard. `JobManager.set_voice(job_id, voice_id,
rerender_written=False)`:

- bumps `plan_version`
- re-points every non-deprecated chunk in `_REVOICEABLE_STATUSES`
  (planned/queued/stale/failed/reprocessing, including exhausted retries) at the
  new voice **in place** — same index, same text, same timeline slot — and puts
  it back in `PLANNED` with a reset attempt budget
- leaves already-`WRITTEN` chunks alone, so they keep the voice they were
  actually rendered with (a partial change can leave a job mixed-voice)
- never mutates a `RENDERING` chunk. For a partial change it pins the in-flight
  chunk to the current `plan_version` so it is written as-is (old voice); for a
  full re-render it leaves the old `plan_version` in place, and
  `_requeue_superseded_chunk` (called from every terminal/requeue transition in
  `JobManager`) re-queues it under the current voice instead of writing it.

The old implementation flipped those chunks to `STALE` and nothing ever
re-planned them (the planner cursor only moves forward), so their text was
silently dropped and rendering "started" at the next new chunk. That behavior
must not come back.

`rerender_written=True` (reader dialog checkbox "Also re-render already-rendered
chunks", or the sidebar's "Re-render all rendered chunks" button) additionally
invalidates every chunk, resets the playback/timeline totals, and increments
`Job.audio_epoch`. That epoch is part of the segment and
peaks URLs and of the player's `streamKey` (`web/src/lib/media-source.ts`),
which is what makes the browser drop its buffered MSE stream and re-fetch
instead of replaying the superseded take. A partial change does **not** bump the
epoch, so it does not force a needless re-download.

`POST /api/jobs/{id}/voice` takes `{"voice_id": str, "rerender_written": bool}`.
The reader always confirms a voice change in a dialog; the dialog holds the
checkbox and names how many chunks it will rebuild. The same endpoint with the
job's **current** voice and `rerender_written=True` is the "Re-render all
rendered chunks" button, so choosing partial first is not a one-way door — a
later click rebuilds everything in the current voice. (`set_voice`'s
same-voice early return is bypassed whenever `rerender_written` is true.)

Also fixed alongside: `add_planned_chunk` derives the next index from
`max(index)+1`, not `len(job.chunks)`. Reprocessing appends a second record for
an existing index, so `len` outran the real index and the planner skipped
numbers, leaving a phantom gap.

### 6. Stream events carry summaries, not the document

`job_created` and per-chunk events (`chunk_ready`, `job_completed`) send
`JobSummaryResponse` only, and chunk events add a single `chunk` delta.
`activate`/`pause`/`resume` also return a summary. Full detail (with
`source_text` and the chunk list) comes from `GET /api/jobs/{job_id}` and from
`job_updated` events.

The frontend treats every streamed/returned job payload as a patch and merges it
over the detail it loaded over HTTP (`mergeJobPatch` / `buildManifestFromPatch`
in `ReaderPage.tsx`, `applyJobPatch` used by both the WS effect and the mutation
handlers). This exists because the previous shape re-sent the entire source text
and every chunk record on each event: streaming a book was O(chunks × book size)
of WebSocket traffic (~0.45 MiB per event measured on a 300 KB job; now ~1 KiB).
Do not put `source_text` or the full chunk list back into per-chunk events.

### 7. e2e fixtures must include `Chunk.version`

`ReaderPage` only renders chunks whose `version` matches the active version, and
`deriveActiveVersions` yields `undefined` for a chunk without one. Fixtures in
`web/e2e/smoke.spec.ts` that omit `version` therefore render an empty timeline
(that is what the "reader updates live" and gap-slot tests did before
`buildChunk` was introduced). Use the `buildChunk` helper when adding fixtures.

`JobDetail` fixtures also need the **right id**: `buildJob` hardcodes
`id: "job-1"`, so a second job built by spreading it must override `id`. The
reader ignores job data whose id is not the route's job (see “Listening
progress…”), which is what made the auto-advance e2e test expose a `job-2`
fixture that was still labelled `job-1`.

### 8. MSE/player bugs are often state-model bugs, not codec bugs

Recent playback bugs were often caused by stale or mismatched state, not by the media container itself.

Examples:

- waiting/loading UI not appearing because the hook only trusted browser media events
- completed-job seek/play button drift because local playback restarted without re-arming `playIntent`
- waiting state staying visible after completion because terminal transition cleanup was incomplete

Before assuming ffmpeg/MSE packaging is broken, inspect the interaction between:

- `playerState`
- `playIntent`
- `isWaitingForData`
- `isActuallyPlaying`
- `currentTimeSeconds`
- terminal/completed-job transitions

### 9. Settings and seeded voices are module/process state, so tests must reset them

`state/user-settings.ts` keeps a module-level snapshot. A test that saves a setting
leaks it into every later test in the same file, and `JobCreateForm` writes on every
select change. Call `resetUserSettings()` in `beforeEach` (and `cleanup()` before
resetting in a suite that toggles settings asynchronously, so the store notification
is inside `act`). Any suite that mounts `ReaderPage`/`Settings` and interacts with
controls needs the same reset.

On the server, the seeded voices have generated UUIDs, so tests must not compare
against `"suzy"`/`"howard"` after a resolved write. The `services` fixture exposes
`services.voice_ids` (`seed_key → id`) for that; the API still accepts a seed key as
an input alias, but rows store the UUID.

### 10. Playwright's `name` matching is substring-based

`getByRole("button", { name: "Play" })` also matches "Jump **play**back to chunk
3". Use `{ name: "Play", exact: true }` whenever a substring could collide — the
phone-dock test asserts a button count and would otherwise see six Play buttons.

### 11. Sibling stacking contexts hid the settings popover (now a portal)

The playbar's top row and metadata row are siblings. With both at `z-10` the
metadata row (later in the DOM) painted over the anchored settings popover, and
the Download button intercepted clicks on it. The top row is `z-20` for this
reason; a Playwright test caught it. The settings UI is no longer anchored at
all: `Dialog` portals to `<body>` at `z-[60]`, which is what keeps it above the
phone dock, the header and the sidebar. Keep new modals on that primitive.

### 12. Tests are typechecked — keep them that way

`bun run typecheck` runs three projects, and the third one is the test suite:
`tsconfig.build.json` (production source, tests excluded), `tsconfig.node.json`
(vite/vitest/playwright configs and `e2e/`), and `tsconfig.app.json` (`src` +
`setupTests.ts`, i.e. the unit tests). It is wired into `make typecheck` and CI.

That coverage is load-bearing. Test fixtures drift silently otherwise: a stale
prop name is accepted by React (unknown props are ignored), a type-only import
disappears at build time (esbuild strips it), and a fixture missing a field only
fails at runtime — or never. The cleanup that wired this in found ~137 errors:
stale `playButtonSizePx`-style prop names, unknown `animateNowPlaying` props,
`Chunk` fixtures without `char_start`/`char_end`, `JobManifest` fixtures without
`audio_epoch`, `AdminState` fixtures without `memory`, and `global` instead of
`globalThis`.

If a test needs a new fixture field, add it to the fixture builder rather than a
local cast. `web/src/test-utils/chunks.ts` (`buildChunk`, `buildChunks`,
`buildJobDetail`) is the shared source for reader fixtures and already carries
`version`, `peaks_url` and the character range; prefer it over a new inline
literal. Do not reintroduce `as unknown as` to silence a fixture error — that is
the drift this check exists to catch.

### 13. Do not nest ARIA sliders

The main timeline exposes chunk sliders. The conveyor handles gestures at strip
level; its canvas is decorative (aria-hidden). Do not add a second interactive
slider list inside it.

### 14. Auth, storage and deployment sharp edges

- **`add()` snapshots its values.** Finish a row before adding it; a mutation
  after `add()` is invisible in memory and lost in Postgres. The progress row
  does exactly this (`_ensure` returns an unsaved row, `_persist` writes once).
- **Do not query storage from a sort key, generator expression or comparator.**
  The repositories are coroutines, so the scheduler reads `summaries_all()` /
  `planned_chunks()` / `rendering_chunks()` once and threads the snapshot
  through (`Mapping[str, FolderJob]`). `tests/integration/test_query_budget.py`
  fails if an aggregate load creeps back onto the tick path.
- **`JobManager(database, user_id=None)` is system scope.** Its user-scoped
  operations raise through `_owner`; do not "helpfully" let a handler build one.
- **JSONB keys are strings, the domain's are ints.** `mapping.py` converts in
  both directions; a missed conversion silently drops heard marks.
- **A missing `Origin` header is allowed** (curl, tests). Do not tighten the CSRF
  check to require it, and do not break the Vite proxy: `HOST_URL` and
  `READFLOW_ALLOWED_ORIGINS` exist for exactly that.
- **`pg_dump` lives in the image, not on the dev host.** The admin backup
  endpoint answers 503 with a clear message when it is absent; use
  `scripts/backup.sh --compose` to dump through the container.
- **`route.route` paths in the 401 matrix are generated**, so a new endpoint
  without auth fails `test_every_non_public_route_requires_a_session`. Keep
  `/api/auth/logout` in its public allowlist (it is deliberately idempotent).
- **`READFLOW_MEDIA_DIR` is required and has no fallback.** It is the data root
  (`users/<uuid>/{audio,voices}`) and `DataRoot`/`MediaStore` derive every path from
  it. Tests set it per
  case (`server/tests/conftest.py` fixture `app`, `test_media.py`), and
  `MediaStore` raises `MediaDirNotConfiguredError` otherwise. Do not "improve"
  this with a temp-dir default: that is the bug (see "Rendered media is
  durable"), and do not store a chunk's path anywhere — derive it from
  `(job_id, index, version)` via `MediaStore`.

## Current User-Facing Pages

Auth pages (unauthenticated):

- `/setup` — first-run: create the administrator. Only reachable while the
  install has no accounts (the server answers 409 afterwards).
- `/login` — username/password; the server's generic error is shown verbatim,
  `next` returns to the requested page, and an off-site `next` is refused.

Library page (`/`, `/library/:folderId`):

- a nested folder tree (folders are the only grouping concept; they are
  ordered, nestable and playable)
- a folder pane with folders-first contents, manual order, per-row progress,
  read state and a render-status dot
- "New job" loads the same `JobCreateForm` in a modal, creating into the open
  folder; "New folder" and row rename use a small prompt dialog
- **Organize** mode: checkboxes, select-all, drag-to-reorder within the folder,
  a bulk bar (Move… / Read / Unread / Delete) and a Move dialog for moving
  across folders. Delete asks for confirmation; Move does not need to.
- search across folders and jobs plus All / Unread / In progress / Read filters
- Play folder resumes at the first job that is not read and opens the reader
  with `?play=1` (the reader starts playback once)
- a Trash route (`/trash`) with restore, delete-forever and empty-trash
- a phone drawer for the tree and the app-level mini-player from the player
  provider
- live refresh on `library_changed` / `job_progress` / job and chunk events,
  coalesced so a rendering burst causes one refetch

Trash page (`/trash`):

- **the same sidebar as the library** (`AppShell`), with Trash highlighted
  instead of Library; the page loads `GET /api/library` alongside `GET /api/trash`
  so the folder tree and its Trash badge are real. Without that snapshot (an
  initial load failure) it falls back to a sidebar-less error page.
- deferred folders/jobs with their subtree job count and deletion time
- a select-all checkbox in the bulk bar (native, with the real `indeterminate`
  property for a partial selection) beside the selection count
- restore selected (a folder restores its whole subtree)
- delete forever / empty trash, both behind a confirm

Reader page:

- view source text
- play/pause, with −10s / +10s skip either side
- jump playback to any chunk straight from its block in the text
- a chunk conveyor (sub playbar) for thumb-sized scrubbing, draggable and flickable
- monitor buffer progress
- change voice: pending chunks are rebuilt with the new voice in place; the
  confirm dialog reports the count and carries an "Also re-render
  already-rendered chunks" checkbox. A separate "Re-render all rendered chunks"
  button rebuilds the whole job for one consistent take later, without changing
  the voice
- inspect chunk statuses
- use a custom segmented timeline (the whole-document overview)
- support gap-aware playback and manual jump-to-later-ready chunks
- a dismissable "rendering seems stalled" banner with a one-click Retry when the producer stops
- keyboard control anywhere on the page (Space/K, arrows, J/L, and `[` / `]`
  for previous/next job in the folder)
- resumes at the saved listening position; heard chunks carry a small ✓ and a
  per-chunk ⋮ for jump/mark heard/mark-from-here
- a header ⋮ for mark-all/from-here read actions
- a "Job 3 of 8" stepper in the playbar, and an "Up next: <title>" chip with a
  continuous-play toggle
- auto-advance to the next job in the folder when a job ends (strict order,
  continuous play on by default); an "End of <folder>" card with Replay when
  the folder is finished
- reader settings (playback speed, motion, conveyor, jump buttons, window size) stored
  on the account and edited through the same `ReaderSettingsSections` the settings page
  uses, in one centered dialog at every width
- a phone bottom dock with the transport and conveyor in the thumb zone
- allow download of rendered contiguous audio as m4a, mp3, opus, flac or wav

Settings pages (`/settings/playback`, `/settings/voices`):

- the sidebar's top-level entries are **Library / Settings / Trash**. On a settings
  route the contextual list below them is `Playback` and `Voices` instead of the folder
  tree; library and trash keep the folders. `SettingsLayout` renders the shared
  `AppShell`.
- **Playback** — the same controls as the reader's settings dialog (speed, continuous
  play, motion, conveyor, jump buttons, smart follow, skip steps, device-local buffer
  window) plus a reset that writes the defaults back to the account.
- **Voices** — the account's voice list with reference-audio preview, model assignment,
  edit/delete, and a create dialog that records with the microphone or uploads audio.
  The client re-encodes to mono PCM WAV before sending.

Admin page:

- three tabs: **Overview** (ReadFlow-owned queue policy, scheduler/provider
  liveness, telemetry and API-host memory), **Queue** (the live synthesis queue
  inspector) and **Users** (create accounts, toggle admin, reset a password,
  disable/enable, download a database backup)
- inspect queue depth, current request, provider-adapter state and recent events
- reset ReadFlow's local HTTP adapter after an ambiguous upstream failure
- never claims to warm/evict remote models or manage audio.cpp memory

### Admin Queue tab (`web/src/features/admin/QueueInspector.tsx`)

A read-only-plus-actions inspector over the scheduler's work queue, built to make
scheduler behavior debuggable, not just pretty.

- `GET /api/admin/queue` (`SchedulerService.queue_snapshot()`) returns one
  `QueueJobGroup` per job with that job's **full chunk lifecycle** — written,
  rendering, planned, failed, stale — plus `written_chunks`/`pending_chunks`/
  `failed_chunks`, `unplanned_chars` (source text the planner has not reached),
  and `chunks_truncated`. Pending chunks carry the scheduler's own
  `priority_band/label/reason` and `rank`; `is_pending` tells the UI which rows
  the scheduler can still act on. Never re-derive priority in the frontend.
- The planner keeps `plan_ahead_chunks` chunks ready per schedulable job
  (default 16, Admin-tunable). This is only a planning window: dispatch is always
  one chunk/request. It lets the scheduler rerank immediately after each result.
- Rows are bounded server-side by `QUEUE_SNAPSHOT_CHUNK_LIMIT` (200/job); every
  pending chunk is always kept and the rest of the budget goes to the most
  recent history, with `chunks_truncated` set when history was dropped.
- The compatibility payload fields `active_batch` and `next_batch` each describe
  exactly one chunk/request. The UI calls them the request rendering now and the
  request up next; it must not imply native or concurrent batching.
- Each strip's one chunk row is a button (job title, index, text) that opens the
  same detail panel as the lifecycle rows below. It is read from the chunk data
  already in the snapshot, so the summary and lifecycle table cannot disagree.
  `RENDERING` remains a pending status and `_limit_chunks` never drops pending
  work.
- Each strip is a labelled `<section aria-label="Rendering now">`. The row
  stacks the job title above the chunk text and truncates both so the inspector
  cannot widen a phone viewport.
- Selecting a chunk opens a detail panel with its text, priority reason (for
  pending chunks) or rendered duration (for written chunks), metadata, version
  switcher, pause/resume, and chunk reprocess (edit text + voice). All actions
  reuse existing endpoints. The panel is a fixed-width (400px) sticky aside that
  only renders while a chunk is selected and has a close (×) button that clears
  the selection. The outer grid uses `minmax(0,1fr) 400px` (and `min-w-0` on
  both columns) so the table flexes to full width when the panel is closed — do
  not go back to unconstrained `fr` columns, which let the wide table squeeze
  the panel.
- Live refresh is push-driven: the scheduler broadcasts a lightweight
  `scheduler_state` tick with the active request summary, and the tab refetches
  full queue details only when the queue/request signature changes. Chunk text
  is never sent over that WebSocket event.
- `queue_snapshot()` stays provider-free. It collects the database snapshots it
  needs before building the response and never waits for audio.cpp or device
  telemetry, so an in-flight request cannot stall or split the view.

### Admin config validation (the knobs that can stall rendering)

`RuntimeConfig` owns valid ranges, and `POST /api/admin/config` validates the
**merged** config before applying anything. Validation is atomic and the request
model forbids extra fields, so a typo returns 422 rather than a misleading 200.
`plan_ahead_chunks = 0` is rejected because it would stop planning entirely.

The wire schema exposes only ReadFlow-owned queue policy. Device selection,
model-load timing, request concurrency, VRAM limits, and idle unload belong to
audio.cpp deployment configuration and are rejected by this endpoint.

### Admin system-resource readings

`server/app/telemetry/memory.py::MemoryStats` is the named snapshot shared by
the HTTP response and `memory_stats` socket event.

- `ram_used_mb` is host/namespace memory (`total - available`), excluding
  reclaimable cache; `ram_process_mb` is the ReadFlow API's RSS.
- A tighter cgroup limit and its cache-inclusive usage are reported separately.
  Do not compare cgroup usage to process RSS as if they were additive.
- `_mb` fields are binary MiB and the UI formats MiB/GiB explicitly.
- ReadFlow does not inspect audio.cpp's process memory or GPU allocator. Optional
  VRAM totals remain `null` when the provider cannot observe them; never
  fabricate zeros or reintroduce PyTorch allocator fields.
- Host RAM is the server/container host's view, not the browser device. No host
  PID mount, NVML, `nvidia-smi`, Torch, or elevated privilege is required.

Coverage lives in `test_memory.py`, provider tests, HTTP/socket parity checks,
Admin component tests and the desktop/phone resource e2e checks.

### A request failure requeues only its chunk

Dispatch selects one chunk. A transient or ambiguous upstream failure requeues
that chunk without charging a permanent attempt; a deterministic request/audio
failure follows the bounded per-chunk retry/failure policy. No local OOM
shrinking or partial-result batch path exists.

### Scheduler reliability: it must never die, and must never silently freeze

This was a real outage: a long job rendered a while, then stopped permanently
while HTTP kept serving. Root causes were structural, and all of them are now
load-bearing behavior that must not be "simplified" away.

- **`run_forever` isolates every tick.** Any exception from `run_once` is
  logged, recorded as a `scheduler_error` telemetry event, and retried on the
  next tick, with exponential backoff (capped at 5 s) so a persistent error
  cannot spin-log at the tick rate. Previously one uncaught error (ffmpeg
  `CalledProcessError`, a provider `RuntimeError`, a voice-prompt miss) escaped
  the while loop and killed the task for the life of the process. Do not move
  the `try/except` inside `run_once`; the whole tick must be covered.
- **The dispatch path catches every non-cancellation exception.** Permanent
  request/audio validation errors fail only that chunk; ambiguous transport
  failures requeue it without consuming the permanent retry budget.
- **Bounded per-chunk retries.** `ChunkRecord.attempts` counts failures;
  the failure handler calls `JobManager.mark_chunk_retry` until
  `chunk_max_attempts` (default 3, Admin-tunable), then
  `JobManager.mark_chunk_failed`. A failed chunk does **not** fail the job, so
  the rest of a book keeps rendering with a visible gap. Every terminal/requeue
  transition ends in `JobManager._settle_status`, the single place that decides
  a job's coarse status: a requeued chunk must put the job back to
  `queued`/`playing` instead of leaving it in `rendering` with nothing in
  flight (the reader and the queue inspector read that status literally).
- **Completion is decided by `Job.has_unfinished_chunks()`**, not
  `versioned_pending_chunks()`. The latter is always empty for ordinary
  (non-reprocessed) jobs, so the old check marked a job `completed` as soon as
  the planner reached the end of the text — even with queued chunks remaining.
- **Synthesis HTTP calls have a deadline.** `_synthesize_with_timeout` wraps the
  audio.cpp adapter in `asyncio.wait_for` using `synthesis_timeout_seconds`. A
  timeout is ambiguous, so the worker opens the local circuit breaker and the
  scheduler does not issue an immediate overlapping request.
- **Recovery resets only ReadFlow's local HTTP adapter.** The pure backoff policy
  in `app/scheduler/recovery.py` closes/recreates the client connection after an
  ambiguous failure. It never restarts audio.cpp, unloads its models, or manages
  remote VRAM. Admin retains **Reset provider** for the same local recovery.
- **Liveness is observable.** `/api/admin/state` and the `scheduler_state`
  WebSocket tick carry `running`, `last_tick_at`, `last_error`,
  `consecutive_errors`, plus `model_last_error`. The Admin Overview renders
  them, so a frozen scheduler is visible instead of looking like an idle one.
- **Nothing on the tick's path waits forever.** Resource probes, WebSocket
  broadcasts, synthesis HTTP, and both ffmpeg subprocesses are bounded. A
  sleeping client or wedged encoder cannot freeze the scheduling loop.

### An unavailable inference connection recovers safely

`app/scheduler/recovery.py` + `SchedulerService._supervise_dispatch` implement a
pure, unit-tested backoff policy. When an audio.cpp request times out, ReadFlow
requeues the chunk without charging its retry budget, opens the local circuit
breaker, and waits before resetting its own HTTP adapter. Repeated attempts use
exponential backoff capped at ×32. The policy does not restart audio.cpp, manage
its device, unload models, or infer remote readiness.

`test_run_forever_survives_a_failing_tick`,
`test_batch_failure_retries_within_budget_then_skips_chunk`,
`test_synthesis_timeout_flags_model_error_and_pauses_dispatch`, and the
`ModelManager` ERROR/`reset_provider` tests pin this.

## What Was Added During This Conversation

Future agents should know that the following were created or materially changed in this conversation:

- real Qwen provider implementation
- strict voice registry
- default real-provider runtime config
- exact Qwen model id and language defaults
- `howard` replacing old `male_default` contract
- server-side real-model test suite
- async `httpx`/ASGI server test harness
- root `README.md`
- current `Makefile` testing workflow
- Vite HTTP/WS proxy for same-origin local dev
- custom streaming reader/player with gap-aware playback
- static backend-computed waveform playbar (replaces the live Web Audio analyser)
- admin **Queue tab**: `GET /api/admin/queue` + `SchedulerService.queue_snapshot()`,
  per-job full chunk-lifecycle inspector (written/rendering/planned/failed +
  unplanned remainder) with active/next batch, priority reasons, version
  switching, and pause/resume/reprocess actions
- `plan_ahead_chunks` (default 16) exposed as a live Admin → Overview knob,
  replacing the old `inactive_job_ahead_chunks=1` window that kept background
  batches at one chunk
- audio.cpp integration dispatches one chunk per bounded HTTP request; the
  remote service owns device memory, model lifecycle, and idle unload
- server-side `.m4a` export for contiguous rendered audio
- completed-job local-only playback behavior
- long-document support: `READFLOW_MAX_SOURCE_BYTES` (64 MiB default) replaces
  Starlette's 1 MiB pasted-field limit, the source text is normalized once at
  job creation (`app/chunking/normalize.py`), planning no longer re-normalizes
  per chunk, the reader renders the unplanned tail as dimmed "Upcoming text",
  and per-chunk WebSocket events became summary + single-chunk deltas
- e2e smoke suite repaired (stale selectors and version-less chunk fixtures that
  had left 3 of 4 tests failing on `main`)
- bun-native toolchain (replacing npm repo-wide): `web/bun.lock` replaced
  `package-lock.json`, the root `package.json` lost its `concurrently`/`wait-on`
  dependencies (and the workspace), `web/package.json`'s `build` no longer shells out to
  `npm`, Makefile/CI/README/AGENTS all speak `bun`, and CI uses `oven-sh/setup-bun`
- `scripts/dev.sh`: one-command local stack (api + web, boxed status dashboard, coloured
  log prefixes, `--fake` toggle, `status`/`logs`/`restart`/`stop`, and wrapper commands for
  `make test|test-e2e|lint|typecheck`)
- `web/vite.config.ts` lost its redundant `test:` block, making `web/vitest.config.ts` the
  single source of truth for test config (this was a latent `npm`-only typecheck pass)
- `@vitest/coverage-v8` added as a devDependency — `vitest run --coverage` (and therefore
  CI's coverage step) previously failed with `Cannot find dependency '@vitest/coverage-v8'`

Newest round — reader navigation (four commits):

1. **Behavior-preserving refactor.** `ReaderPage.tsx` (1204 lines) split into
   `reader-model.ts` / `reader-text.ts` / `ReaderText.tsx` / `chunk-utils.ts`;
   `WaveformTimeline` split so the waveform look, the timeline geometry and the
   element-width measurement are reusable (`WaveformSlot.tsx`,
   `lib/waveform-timeline.ts`, `types/timeline.ts`, `hooks/useElementWidth.ts`).
   Test-integrity fixes: `versioning.test.ts` re-implemented ReaderPage's helpers
   in the test file and asserted three functions that existed nowhere in `src`;
   it was replaced with tests against the real modules. `timeline.ts` (dead since
   the timeline stopped seeking per chunk) was deleted. Two real bugs fixed: the
   version fallback picked the *first* chunk seen for an index instead of the
   highest, and the hook's media listeners never attached because `<audio>` was
   mounted only after the loading early-returns and got remounted.
2. **Chunk jump buttons, ±10s skip, page-wide shortcuts, reader settings.**
   Includes the settings store/popover, the shortcuts guide, and the shared
   `TransportControls`/`PlaybackButtons`.
3. **The chunk conveyor** — fixed-centre playhead strip with drag/tap/flick
   physics, commit-on-rest only, reduced-motion snapping.
4. **Phone bottom dock** plus the `useMediaQuery` hook, `transport.ts` state
   helpers and this documentation pass.

Test count over that round: 122 → 347 web unit/component tests, 4 → 8 Playwright
tests.

Reliability / throughput / stall round (three workstreams):

1. **Scheduler reliability.** The unsupervised `run_forever` loop (any tick
   exception killed rendering permanently), unbounded provider calls, the
   `LOADING` dead-end, whole-job failure on one bad chunk, and the
   premature-`completed` bug are all fixed and tested. See "Scheduler
   reliability: it must never die" above. Adds Admin → **Reset provider** and
   scheduler liveness in `/api/admin/state`.
2. **Throughput and priority.** `plan_ahead_chunks` (16) replaces the old
   one-chunk inactive window; priority bands give an active listener top
   priority until its comfortable buffer, then let it share the lowest band with
   background work; the VRAM soft/hard limits actually do something; idle unload
   waits for an empty queue. OOM handling now halves the batch until it fits
   instead of shrinking once.
3. **Reader stall banner.** `RenderingStallBanner` + `isRenderingStalled` give a
   starved listener a visible stall and a Retry instead of an endless spinner.
4. **Model/voice residency + add-job guidance.** `model_residency_batches` (10)
   and `voice_residency_batches` (3) keep the GPU from reloading a model every
   batch; `/api/status` + `JobCreateForm` default to the resident model/voice and
   warn/confirm before scheduling a different model; the reader names the
   blocking model/voice instead of only stalling silently.

Playback memory round (bounded streaming window):

1. **The player no longer buffers the whole job.** Appending every rendered chunk
   into one `SourceBuffer` hit the browser's MSE quota on phones
   (`The SourceBuffer is full, and cannot free space to append additional
   buffers`). `media-window.ts` + the hook now keep 240s ahead / 120s behind and
   evict the rest, with quota-error recovery and a readable failure message.
2. **Far seeks reopen the stream.** `streamRestartKey`, `isSecondsLoaded`,
   `seekWithinBuffered` and `isSecondsBehindRetainedAudio` let the reader detect
   "this audio was evicted / is not loaded" and reopen at the target instead of
   being clamped; skip buttons fall back to the anchor path via
   `chunkIndexAtSeconds`.
3. **Loading is its own state.** `isLoadingAudio` drives the spinner and the
   "Loading audio…" pill, kept separate from producer starvation so the stall
   banner cannot fire on a client-side fetch.

Container distribution round (two passes):

1. **Two images + end-user compose.** `server/Dockerfile` (api) and
   `web/Dockerfile` (Caddy + SPA); `compose.yml` pulls from GHCR, reserves the
   GPU, and keeps the HF cache in a named volume. The frontend stays same-origin
   because Caddy proxies `/api` + `/api/ws`.
2. **Build fixes.** The api build context is now `server/` (it used to be the
   repo root while COPY assumed `server/`, so it always failed); the missing
   `curl` in the CUDA base is installed; `libsndfile1-2` (nonexistent) is
   `libsndfile1`; `server/voices/` is baked in so `VoiceTemplates` can seed accounts;
   the app user moved to UID 10001.
3. **flash-attn without a compiler.** `torch` pinned to 2.9.0 (CUDA 12.8) so the
   prebuilt `cu12torch2.9` flash-attn wheel applies; the api Dockerfile became
   multi-target (`cuda` / `cpu`, flash via build arg) with a distro-matched
   builder. A real GPU job was rendered to prove it.
4. **Three api variants.** default CUDA/SDPA, `-flash`, and `-cpu`; every
   variant uses its locked uv profile (`cuda`, `cuda` + `flash`, or `cpu`), so
   the CPU image no longer has a separate `uv pip install` resolution path.
5. **compose builds from source.** `compose.yml`/`compose.cpu.yml` carry `build:`
   as well as `image:`, so `podman compose up -d --build` is the whole dev flow;
   `scripts/compose-smoke.sh` is the seconds-long image check.
6. **CI publishing.** `.github/workflows/release.yml` builds and pushes all
   variants to GHCR with buildx caches. It is manual-dispatch only (patch/minor/
   major); main pushes publish nothing.

Render-ahead / stall round:

1. **Listening no longer stops production.** The 300s active-listener prebuffer
   stop is gone; a job renders its whole text and only `pause` stops it. The
   lookahead is now an opt-in `render_ahead_seconds` cap (0 = unlimited) with a
   per-job `render_to_end` override (`POST /jobs/{id}/render-to-end`, reader
   "Render rest now"). `max_prebuffer_seconds` is now only a priority threshold.
2. **Buffer accounting in job coordinates.** The reader reports job-timeline
   seconds (`audio.currentTime + anchorOffset`), so `buffered_seconds` stops
   being inflated by the anchor offset and a cap can actually be released after
   a seek/reload.
3. **Stale listeners expire.** `active_listener_timeout_seconds` (60s) drops a
   job that stopped sending playback reports back to background priority;
   `update_playback(is_playing=True)` re-arms it.
4. **Pause now actually stops rendering.** `renderable_chunks()` excludes
   `PAUSED` jobs (they always have plan-ahead chunks, so merely deprioritising
   them kept the GPU busy) and `mark_chunk_written` no longer rewrites a paused
   job's status back to `QUEUED`/`PLAYING`. Idle model unload uses
   `has_renderable_chunks()`, so a paused job cannot pin VRAM.

Generation-budget round:

1. **Bounded `max_new_tokens` per batch.** The model default (2048 tokens ≈ 170s
   of audio *per sequence*) meant one degenerate sample stalled the whole batch
   for minutes, then hit the 300s synthesis timeout and froze the scheduler in
   `ERROR`. The budget now comes from the longest chunk's expected duration ×
   `synthesis_token_headroom` (see "Generation budget" under the Qwen contract),
   which also shrank the KV cache enough to stop the 8-chunk OOM on a 12 GB GPU.
2. **Targeted repair of a truncated chunk.** A chunk that hits the budget is
   re-generated alone (double budget, capped at 2048) instead of repeating the
   batch; a chunk that still truncates is surfaced via
   `RawSynthesisResult.truncated` → warning + `synthesis_truncated` telemetry.
   The audio.cpp migration dropped this (the adapter never set `truncated`); it
   was restored in `AudioCppProvider`, which infers a budget hit from audio
   length — see "audio.cpp never reports truncation" under "Exact audio.cpp
   Integration Contract".

Scroll-compaction round:

1. **The sticky bars are now CSS-driven.** `useScrollProgress` writes
   `--scroll-progress` / `--navbar-progress` onto the sticky element and every
   collapsing size is a `calc()` on it, so scrolling no longer re-renders React or
   re-lays-out the document per frame (see “Scroll-linked compaction”).
2. **No threshold flips left.** Waveform labels/separators fade instead of being
   unmounted above `progress > 0.95`, and the metadata row's `max-height`
   interpolates instead of snapping 50px → 0px.
3. **The animated backdrop blur is gone** from the reader's playbar background
   (static surface + opacity), which was re-rastering a full-bleed blurred layer
   every scroll frame on phones.
4. **`html { overflow-anchor: none }`** stops Chrome from “compensating” for the
   intentional shrink by scrolling back up — the feedback loop that made the bar
   flicker between expanded and compact, reproduced and then pinned by a new e2e
   test.
5. The navbar's expanded brand lockup is now decorative and
   `pointer-events-none` (the compact brand link beside it is the single
   accessible home link), so no scroll-derived state is needed for its
   interactivity.

Reader-settings sheet round (historical — the sheet was later replaced by the
same centered dialog at every width):

1. **The phone sheet no longer scrolls the page behind it.** Body scroll is locked
   while it is open (restored on close), the backdrop is `touch-none`, and the
   panel is `overscroll-contain`, so swipes move the sheet instead of the reader.
2. **Swipe down to dismiss**, with a grabber to advertise it. The gesture arms only
   at the panel's scroll top, so the settings list still scrolls; distance **or**
   flick closes it (`lib/sheet-gesture.ts`, `useSheetDismissGesture`).

Shared-dialog round:

1. **Reader settings is a proper modal dialog**, not a 288px anchored popover.
   Centered with a blurred backdrop, and the body is a two-column grid of
   `DialogSection` cards (Playback / Reading / Transport / Keyboard / Library)
   with the build id and reset in the footer. Follow-up: phones were moved onto
   the same centered card, and the bottom sheet plus its swipe gesture were
   deleted (see “Reader settings”).
2. **`components/dialog/Dialog.tsx` is the one modal primitive** (portal,
   `aria-modal` + `aria-labelledby`, focus trap, Escape/backdrop dismissal,
   scroll lock, focus restoration, blurred backdrop).
   `ConfirmDialog` was rewritten on top of it, which also removed its duplicated
   `confirm-dialog-title` id and gave it the missing focus trap, scroll lock and
   focus restoration.
3. **Modals stack** (`lib/modal-stack.ts`): Escape closes only the topmost
   surface and the scroll lock is reference counted, so a confirm opened from a
   dialog cannot dismiss both or unlock the page while its parent is open.
4. **Backdrop dismissal is a press on the backdrop**, not a click that may have
   started inside the panel, so dragging text out of a dialog no longer closes it.
5. **Every width uses the dialog**, phones included; the sheet layout, its
   swipe gesture and `lib/sheet-gesture.ts` are gone.
6. **Numeric fields keep a draft** and commit on blur/Enter, so a field can be
   cleared completely and an empty box restores the last committed number. This
   replaced writing `Number(value)` through to the store on every keystroke,
   where an empty string became `0` and got clamped to the minimum (the "it
   always keeps one digit" bug).

Job-anchored playhead round:

1. **The timeline spans the job, not the loaded tail.** A chapter now keeps
   `timelineChunks` (every active chunk of the document) separately from
   `chunks` (only what the stream carries from the anchor). Jumping to the last
   chunk of a 30-minute job shows 28:48 on the strip and clock instead of a
   one-chunk bar that started at 0:00, while the pump still appends only the
   tail.
2. **`chapterStartSeconds` became `chapterAudioStartSeconds`** (the job second
   where the loaded audio begins). `timelineSeconds` is now directly job
   seconds; the audio-start offset is only subtracted when mapping into the
   contiguous run.
3. **The chapter refresh respects the anchor.** `writtenRunFromManifest` takes
   the chapter's first contributed chunk, so a rendering chapter that resumed
   mid-job can no longer pull the job's earlier chunks into the element (they
   are not in it, so appending them played the wrong audio).
4. **The clock no longer double-counts a reprocessed chunk.** `knownDurationOf`
   sums the live take of each index; deriving it from the raw record list (which
   keeps superseded takes) inflated the job duration.

Trash navigation round:

1. **The Trash entry moved to the top of the library tree**, directly under
   Library, instead of being pushed to the bottom of the sidebar with
   `mt-auto`. Inside a folder it was below the fold whenever the pane had a few
   rows; the e2e test pins it inside the first viewport on a 30-job folder.
2. **The Trash page has a select-all checkbox** in the bulk bar, with a native
   `indeterminate` state for a partial selection, and the selection is pruned
   when a live refresh removes an entry so a stale id can never be restored or
   purged.
3. **The Trash route shares the library's sidebar** through a new
   `AppShell` (tree + phone drawer), with Trash as the highlighted entry.
   The shell also took over the open-folder expansion and drawer state from
   `LibraryPage`, so the two routes cannot drift.

Trash-confirmation round:

1. **Moving things to Trash asks first**, through the shared `ConfirmDialog`:
   row menu (job / folder + jobs / folder only) and the organize-mode bulk
   Delete. The copy comes from `trashConfirmation()` in `library-model.ts`:
   single items are named, selections are counted, and a folder always says its
   jobs come along.
2. **`ConfirmDialog` gained `tone` (danger = red confirm + red header badge) and
   an optional `icon`**, so destructive confirms read as destructive without
   every caller restyling a button. The Trash page's permanent delete uses the
   same tone.

Playback-speed round:

1. **Speed moved off the playbar into the reader settings panel** (its first
   section), which frees the top row — on a phone that row was squeezing the
   whole-document waveform to ~75px.
2. **One-tap presets** (0.75, 1, 1.25, 1.5, 1.75, 2) in a 3-column grid, for
   thumb-sized selection on a phone; the slider and numeric input stay for
   arbitrary rates.
3. **The rate is remembered per device** as `ReaderSettings.playbackRate`
   (0.1–4, sanitized), applied when a reader opens and reset by “Reset to
   defaults”.
4. **The playbar only shows a badge**, and only when the rate is not 1×, in the
   metadata row that already fades away on scroll.

Conveyor smoothness round:

1. Removed 20Hz CSS-transition retargeting; the conveyor has a rate-aware frame
   clock with slow correction to the media clock.
2. Kept playback ticks out of the document/overview subtrees with clamped slot
   playheads, memoization and stable chunk-state identities.
3. A Gecko identity filter improved probe scores but not the user's jitter.
   A minimal reproduction isolated slow DOM/rounded-SVG rendering; canvas
   vectors were smooth. Replaced the DOM strip with a stationary vector canvas.
4. The user confirmed smooth movement in the actual reader. Gestures and the
   backend/playback model stay unchanged; geometry is shared with the overview.
5. Direct per-frame vector rasterization left distracting contour crawl in
   both Firefox and Vivaldi. User comparison selected native-resolution cached
   artwork, NOT 2×/3× supersampling. The frame loop now stamps visible chunk
   images; cache residency is bounded to the visible slots.
6. Corrected the 64px-wrapper/62px-content backing mismatch and added immediate
   width measurement so initial drawing does not depend on observer delivery.
7. A linear-light GPU prototype removed the remaining brightness pulse but
   softened moving edges. The user explicitly chose native Canvas2D caching,
   original 3px bars and the simpler architecture, accepting slight low-DPI
   pulsing. Tests guard that chosen renderer; the GPU prototype is not shipped.

Biome migration round:

1. **ESLint + Prettier → Biome 2.6.4**, pinned in `web/package.json`. Root `biome.jsonc`
   (lint + format + import organization) is the only config; `eslint`, `typescript-eslint`,
   `globals` and both react eslint plugins are gone, and `web/eslint.config.js` with them.
2. **One-time reformat** at `lineWidth: 80` across ~90 files (formatting, import sorting,
   safe fixes). Behavior-preserving.
3. **Every finding triaged instead of suppressed**: a11y (`role="status"` on the connection
   badge, `type="button"` on the sidebar's action buttons, `aria-hidden` on decorative inline
   icons, an explicit timeline placeholder role), `useIterableCallbackReturn`, `useTemplate`,
   `useOptionalChain`, `useMathMinMax`, and the two dead `eslint-disable` comments converted
   to documented Biome suppressions. Only six genuine false positives are suppressed, listed
   in “Formatting and linting: Biome”.
4. **Selection/structure fixes instead of lint tricks**: the equalizer's fixed bar list gained
   explicit keys, and waveform bars are keyed by their absolute start time.
5. **Tooling wiring**: `make lint` / `make lint-fix`, `bun run lint|lint:fix|ci`, CI runs
   `biome ci`, `tsconfig.node.json` no longer lists the deleted eslint config, and `.vscode`
   settings/extensions are committed.
6. Verified: `biome check` clean, `tsc` clean, 525 vitest tests, 17 Playwright tests, `vite build`.

Frontend audit round (post-Biome):

1. **Silent failures fixed.** A failed admin config save only logged to the console; it now
   uses the same feedback banner as warm/evict/reset (and the banner's auto-dismiss timer is
   cleared on unmount). The create form's voices fetch had no `.catch()`, i.e. an unhandled
   rejection plus an empty select with no explanation; it now renders a `role="alert"` message.
2. **`api.request` header merge.** `...init` was spread *after* the computed `headers`, so any
   caller passing headers would silently drop the JSON `Content-Type`. Ordering fixed.
3. **Route-level `ErrorBoundary`.** One render error used to blank the entire app with no way
   to navigate out. The boundary lives inside the shell (nav stays usable) and `App` keys it by
   pathname, so navigating resets it. Covered by `ErrorBoundary.test.tsx`.
4. **The phone settings sheet is now a real modal.** It declares `aria-modal`, traps Tab
   (`hooks/useModalFocusTrap.ts`, with the wrap math unit-tested), and returns focus to the
   gear on every dismissal — backdrop and swipe included, not just Escape.
5. **Tests are typechecked.** `bun run typecheck` now runs `tsconfig.app.json` too, so the
   ~137 accumulated test-type errors are gone and cannot come back silently. Pitfall 12 was
   rewritten from “known debt” to “keep it green”.

Header-title round:

1. **The open job's title fades into the app header** as the reader's playbar compacts
   (`components/NavbarJobTitle.tsx`), so the document keeps a name once its own heading has
   scrolled away. It fades on the reader's existing `--scroll-progress` value, mirrored onto
   `<html>`, so the header still never re-renders per scroll frame.
2. **A three-function store carries it** (`state/reader-title.ts` + `hooks/useReaderTitle.ts`):
   the reader publishes `job.title` and clears it on unmount; the shell reads it once per
   route. Nothing else about the reader crosses into the shell.
3. **The fade is a utility class, not an inline style**, so `focus-visible` can reveal the
   label to keyboard users; clicking it scrolls back to the top of the document, and the
   brand wordmark steps aside for it on phone widths.
4. Two e2e specs that matched the page heading with `getByText("Playwright job")` were
   scoped to `getByRole("heading", …)`: the header now legitimately shows the same text.
5. **Drive-by fix found while checking the header on phone widths:** the compact brand's
   opacity was tied to `--navbar-progress`, whose cross-fade partner (the lockup) is `md:`
   only, so at the top of the jobs page below `md` the header rendered with **no brand at
   all**. It is now `opacity-100 md:opacity-[var(--navbar-progress,1)]`, pinned by an e2e
   test that reads the resolved opacity on a 390px jobs page.
6. **Follow-up: a long job title widened the phone layout.** The accessible-name suffix was
   an `sr-only` span inside the truncated header button; `sr-only` is absolutely positioned
   and the button is not a positioned ancestor, so it escaped `overflow: hidden`, laid out at
   the end of the full ~775px title and made the document 831px wide on a 390px screen. The
   sideways scroll then carried the sticky bars out of view (“the top bar disappeared”).
   The suffix is now `aria-label`; the reader's `<h2>` gained `min-w-0` + `break-words` (and a
   gap from the status chip); and a phone e2e test pins `scrollWidth <= innerWidth`, the
   ellipsis, and both sticky bars staying on screen after scrolling.
7. **Follow-up 2: the jobs list had the same sideways scroll for a different reason.**
   `JobsPage`'s `lg:grid-cols-[1.2fr_1fr]` (and the implicit single column below `lg`) took
   its automatic minimum from the truncated card title's min-content width, stretching the
   page to 805px on a 390px screen. Both tracks are now `minmax(0, …)` (`AdminPage`'s grid
   too), the card title keeps a `title=` tooltip and gained `data-testid="job-card-title"`,
   and an e2e test pins the no-overflow contract for the jobs list.

Inference-boundary simplification round:

1. ReadFlow no longer performs local VRAM admission, allocator telemetry,
   dynamic GPU batch sizing, model warm/evict, or idle unload.
2. Every dispatch is one chunk and one bounded audio.cpp HTTP request.
3. Ambiguous transport failures requeue without consuming the chunk's permanent
   retry budget; deterministic request/audio failures fail only that chunk.
4. Provider recovery resets only ReadFlow's local HTTP client with exponential
   backoff. audio.cpp remains a separately managed service.
5. `JobManager._settle_status` remains the single decision point that prevents a
   failed request from leaving a job stuck in `rendering`.

Chunk-pipeline round (simplify + fix the take bugs):

1. **One status vocabulary.** `PENDING_CHUNK_STATUSES` /
   `UNFINISHED_CHUNK_STATUSES` live in `app/jobs/models.py`; the five copies in
   `Job`, `queue_depth`, `renderable_chunks` and the scheduler are gone.
2. **The planner is pure and window-bounded.** `plan_next(text, offset)` returns
   a frozen `ChunkPlan`; `JobManager.add_planned_chunk` owns the cursor, so
   planning and storing are atomic. It no longer slices/scans the whole
   remainder per chunk (quadratic on a book) and its dead
   `estimated_duration_seconds` field is replaced by
   `app/chunking/estimate.py::estimated_speech_seconds`, shared with the
   provider's token budget.
3. **Live takes vs. superseded takes.** `Job.active_chunks()`,
   `Job.activate_chunk_version` (validates first, then flips `deprecated`),
   `JobManager._refresh_derived` (one pass for counts, timeline, playable run,
   `buffered_seconds`), `downloadable_chunks`, and `total_chunks_emitted` as a
   derived property. Reprocess/take-switch state used to double-count,
   over-report `buffered_seconds`, and truncate the download.
4. **Every take has its own media files** and `?v=` is honoured by the segment
   and peaks routes. This was a real, reproducible bug: a reprocess overwrote
   the take it replaced, so switching back played the new audio.
5. **`active_chunk_version` is in `JobDetailResponse`.** The reader already
   treated it as authoritative; the server never sent it, so
   `set-active-version` was a no-op client-side. Switching a take also bumps
   `audio_epoch` so the player rebuilds its stream.
6. **Reprocess acts on the live take** (not the first record for the index, which
   reverted an earlier text edit) and revives a completed job itself instead of
   relying on the route to remember.
7. **Duplication removed:** `BatchGroup` NamedTuple instead of bare
   `(model, language, voice)` tuples, `MediaStore._chunk_stem` instead of three
   copies of the version-suffix logic, pure path accessors (reads no longer
   `mkdir` under /tmp), slimmed `PackagedChunk`/`RenderedChunkResult`, one
   `_requeue_chunk` behind `mark_chunk_planned`/`mark_chunk_retry`, and the
   unobservable `Queued` chunk transition removed.
8. **The never-collected `server/app/jobs/test_*.py` modules were deleted** and
   their intent moved into `tests/unit/test_jobs.py`.

Folder-playback correctness round (after the first real listener report):

1. **Auto-advance now fires on the path playback actually takes.** The old rule
   was evaluated from the `ended`/`pause`/intent handlers; on MSE the browser
   usually never fires `ended`, and the terminal reconcile pauses the element,
   which clears `playIntent` first — so a finished folder job just stopped. The
   media hook now exposes `hasEnded` (set by both the `ended` event and the
   reconcile, which additionally requires that playback was actually wanted),
   the store mirrors it, and `PlayerProvider` has one effect that advances on
   that transition. See “Listening progress, position restore and auto-advance”.
2. **The end card tells the truth.** `ReaderEndCard` receives the next job and
   the continuous-play setting: a folder's first job ending now reads “Up next:
   …” with a Play next button instead of “This was the last job in the folder.”
3. **A finished job restarts instead of resuming at its end**, which was what
   made auto-advance cascade through already-read jobs
   (`resumePositionSeconds`).
4. **Autoplay follows the route, not the stale detail.** Navigating A→B keeps
   A's detail in state for a render; the `play=1` effect now waits for
   `job.id === jobId`, and `applyJobPatch` ignores patches that are not for the
   route's job. Before this, auto-advance consumed the flag against A and B
   opened paused.
5. **Auto-advance ignores a gap.** Advancement (and the end card) require the
   playable stream to reach the job's real end (`isAtJobEnd`), not merely the
   end of the contiguous run before a failed chunk.
6. **Completed jobs keep warming their folder successor.** Warming keyed on
   `playback_state.is_playing`, which a terminal job never reports, so the
   normal “finished book, next book still rendering” case never got band 1.
   The listener flag is now tracked on terminal jobs (and expires normally).
7. **Library UI fixes:** cross-kind drags (folder↔job) are ignored instead of
   sending a child set the server rejects; Shift-click ranges and “Select all”
   follow the visible list, not the hidden folder contents; “Play folder” is not
   offered at the root library (root jobs do not chain).
8. **Trash restore validates first and resolves destinations against the whole
   request**, so a folder and a separately-trashed child restore together
   correctly, in either order.

Create-job defaults round:

1. **The create form remembers the model and voice you picked last.** The
   selection is stored per user (`User.preferred_model_id/.preferred_voice_id`,
   `app/users/settings.py`) and shipped as `GET`/`PUT /api/settings`, so a
   user who is not on the global default no longer re-selects it for every job.
   The form writes on each select change, and the remembered choice now precedes
   the resident (GPU) one as the form's default. See “Remembered create-job
   defaults”.

Rendered-media durability round:

1. **A finished chunk survives a restart, always.** `READFLOW_MEDIA_DIR` is now
   required and `MediaStore` refuses to construct without it. The temp-dir
   fallback was the actual cause of “the server re-renders every chunk after a
   restart”: `/tmp` is a tmpfs, so a reboot deleted the audio while Postgres
   still marked the chunks `WRITTEN`, and reconciliation requeued all of them.
2. **Atomic, fsynced writes.** `_write_durable` (temp file → fsync → rename →
   directory fsync) replaces `write_bytes`, so a crash cannot leave a short
   file that the “is the audio there?” check accepts.
3. **The database stores no paths.** `chunks.segment_path` / `chunks.wav_path`
   are dropped (migration `f1ae16381a68`); `MediaStore` derives paths from
   `(job_id, index, version)`, and `chunk_files_exist` requires the segment
   *and* the job's `init.mp4`. Relocating the media root no longer looks like
   deleted audio. `JobManager.downloadable_chunks` returns takes, and the route
   resolves WAV paths through the store.
4. **Startup recovery is observable.** `RecoveryResult` reports how many chunks
   were requeued and how many had lost their audio, `app.py` logs both, and
   `server/main.py` configures `logging.basicConfig` so `app.*` INFO records
   are not swallowed by uvicorn's own logger config.
5. Explicit non-goals (user decision): no adoption of orphaned audio whose DB
   write was lost, and no migration tooling for an old media root — re-rendering
   one in-flight batch is cheaper than the extra machinery. See “Rendered media
   is durable”.

Release and container-correctness round:

1. **The CUDA image can migrate.** The `cuda` runtime stage had no `ENTRYPOINT`
   and no `alembic.ini` / `alembic/` / `docker-entrypoint.sh`, so the default GPU
   image served against an unmigrated database. Verified by booting
   `readflow-api:verify-cuda` (and `:verify-cpu`) against a real Postgres: the
   entrypoint logs "applying migrations" and `alembic_version` lands on the head
   revision. `server/tests/unit/test_dockerfile.py` now pins the invariant
   without needing a GPU build.
2. **Layer caching.** `uv sync --no-install-project` on the lockfiles only, then
   `COPY app/`, then a second sync. A Python edit no longer rebuilds the torch
   layer (the CPU image rebuilds in ~48 s from cache).
3. **A release system.** `Release` is a single manual workflow: it computes the
   next `vX.Y.Z` from the newest tag, gates on a real `CI` run, builds the four
   variants, then creates the annotated tag and the GitHub Release (generated
   notes + commit log + `compose.yml`, `compose.cpu.yml`,
   `readflow.env.example`). A push to `main` publishes nothing — an earlier
   version published all four images per push, which cost ~27 minutes each time
   for a release cadence of at most weekly.
4. **PR-time container check.** `Container check` builds `web` + the CPU `api`,
   asserts the migration entrypoint, boots the image against Postgres and verifies
   `alembic_version`, and checks the baked-in voices on the filesystem. It uses
   `cache-from` only so a PR cannot evict the shared cache.
5. **Rootless Podman.** `ipc: host` is replaced by a private 2 GB `/dev/shm` in
   both compose files and the quadlet units; the quadlet stack gained a private
   `readflow` network and by-name service URLs (the old loopback `DATABASE_URL`
   could never have worked inside a container); Postgres is no longer published;
   the backup unit uses `%h` instead of `/srv`.
6. **The smoke script works again.** `scripts/compose-smoke.sh` never set
   `READFLOW_MEDIA_DIR` (mandatory since the durability change) and asserted
   `/api/voices`, which requires a session; it now sets the media dir and checks
   the voice files in the image.

Smart-follow round:

1. **Follow converges instead of jumping once.** The settle latch released but
   nothing re-evaluated, so a paused reader stopped after one (mis-measured)
   movement and only continued when the button was toggled. The settle watcher
   now re-runs the evaluation, and it detects the stop from the actual scroll
   position on animation frames (no timer, no `scrollend`, which Safari lacks).
2. **The spoken point, not the chunk top**, is aligned, so resuming follow
   mid-chunk lands on the sentence being spoken; resuming when the point is
   already visible moves nothing.
3. **Long corrections are instant, short ones animate**, because a book-length
   jump needed 11 × 1.6s smooth hops versus 2 × ~50ms instant steps, and the
   instant step also resolves the `content-visibility` estimates faster.
   `MAX_FOLLOW_STEPS` bounds a layout that never settles.

Skip-back round:

1. **A back-skip can cross the playback anchor.** `skipTargetSeconds` no longer
   clamps its lower bound, so a target before the stream's first frame is
   reported as negative and `handleSkip` resolves it by re-anchoring on the
   containing chunk and reopening the stream. Before this, the clamp put the
   playhead at the anchor's start, where every further press was a no-op: the
   listener could go back exactly one chunk and then hit a wall.
2. The fake MSE stack in `ReaderPage.test.tsx` became `installFakeStream()`, so
   a test can count stream rebuilds and move the buffered window; the new
   regression test asserts a reopen rather than a clamp for repeated presses.

Background listening round:

1. **A locked phone advances chapters.** The playback tick also runs on a 500ms
   heartbeat, because a hidden page gets no animation frames and `timeupdate`
   stops when the element stalls at the end of a job. End detection, the
   auto-advance decision and the window top-up all ride on it.
2. **The OS media session is wired up** (`player/media-session.ts`): chapter
   title, play/pause and next/previous chapter on the lock screen and headset
   buttons, plus the "this page is background media" signal that keeps the
   renderer alive. Unimplemented actions are registered as null.
3. **Playback is no longer the route.** `player/load.ts` opens a job into the
   player; the reader only adopts a chapter when the player is idle, gates every
   player value behind `isPlaybackJob`, and offers Play for the chapter it is
   showing. Auto-advance loads the next job directly and only moves the route
   when the reader was showing the chapter that ended.
4. Two bugs the split exposed: the loaded job's metadata and stream manifest
   must still be kept in sync (gated), and `setAnchorIndex` must carry the
   anchor's offset.

Chapter-transition / player-surface round:

1. **One end signal, one advance.** The provider's `terminalPlaybackAtEnd`
   heuristic is gone; `hasEnded` (browser `ended` + the hook's reconcile on the
   playback heartbeat) is the only trigger, the hook clears it on every stream
   swap in a layout effect, and the provider tracks the end per (job,
   occurrence). Auto-advance now also starts the next chapter at 0.
2. **The player owns its surface.** `player/transport.ts` is the one
   resume/pause/seek/skip implementation; `now-playing.ts` is the one view
   model. The playbar, the phone dock and the mini-player describe the chapter
   that is *playing*, name it, and act on it — the reader page's document is
   visible in its heading and text, and starting it is the header's "Play this
   chapter" action.
3. **Anchors carry their offset** (`setAnchorIndex(index, offset)`), and
   `setStream` never patches one, so the seek mapping and the clocks cannot
   drift.

Live-job start round:

1. **A stream's media source is derived from its origin chapter, never copied.**
   `player-store.ts` used to keep a `streamSource` captured when the playlist was
   opened. Because `GET /api/jobs/{id}/manifest` reports
   `init_segment_url: null` until the job's first chunk is packaged, a listener
   who started a live job before its first render got a permanently source-less
   stream: the init segment was never fetched, nothing was ever appended, and the
   reader stayed on “Loading audio…” while the chunk counter and timeline updated
   normally. `PlaylistChapter` now carries `initSegmentUrl`/`mimeType`, the
   chapter sync effects refresh them, and `buildPlaylistManifest(chapters)` reads
   the origin chapter on every rebuild. Pausing and pressing play again could not
   recover it; only reopening the stream (a jump, or reloading the job) did.
2. **Verified in a real browser with real AAC/MSE media** (Playwright Chromium
   and Firefox can decode AAC; the e2e suite still fakes `MediaSource` so it
   stays codec-independent). Before the fix: `readyState 0`, no
   `/chunks/init` request, clock frozen. After: the init segment is fetched, the
   chunk appends and the clock advances. The regression test that runs in CI is
   the jsdom one, since a real-media browser test would need generated media at
   test time.

Media-key round:

1. **The element's play/pause is adopted, not just mirrored.** Chromium's
   MPRIS/hardware play-pause key toggles the media element directly and never
   calls the registered `navigator.mediaSession` handlers (verified on this
   machine: handlers registered, zero invocations). Nothing in the app cleared
   `playIntent`, so a media-key pause left the playbar on “Starting…” with a
   spinner, published `playbackState: "playing"` to the OS, and every later key
   press repeated the same pause — a deadlock, not just wrong copy.
   `useMediaSourcePlayer` now reports an **external pause** (`onExternalPause`)
   when the element stopped after really playing, the listener still wanted
   audio, no seek was pending, and it was not the end of the rendered audio;
   `PlayerProvider` clears the intent and reports it. A `play` the app did not
   start sets the intent, which is the other half of the same rule.
2. **Our own stops are never “external”.** `pausedByUsRef` flags
   `pausePlayback()` and the stream-rebuild pause, and is cleared on any
   `play`/`playing`; the intent survives a stop at the rendered boundary because
   that is producer starvation (it must resume with the next chunk) and a
   finished chapter is `hasEnded`'s job.
3. Verified on the real path: Playwright (headed Chromium) + `dbus-send` MPRIS
   `PlayPause`. Before: key 1 paused the element and the pill was stuck on
   “Starting…”, key 2 did nothing. After: key 1 → paused + “Ready”, key 2 →
   playing and the clock advancing, key 3 → paused again. Note that Chromium
   still toggles the element natively, so the reconciliation cannot depend on
   the handler being called.

Voice-editor safety round (a real phone report):

1. **The recorder can no longer ask twice, and it says what it is waiting for.**
   `useVoiceRecorder` had three real defects behind an Android Vivaldi report
   (“This site can't ask for your permission”): `status: "requesting"` rendered
   exactly like `idle` (so a tap looked like a no-op and invited a second one),
   a second `start()` could fire a concurrent `getUserMedia` (the condition that
   makes a browser refuse to show a prompt at all), and a `getUserMedia` that
   resolved after the editor closed started a recorder on a hidden stream.
   `activeRef` admits one attempt, `attemptRef` invalidates a late response
   (its tracks are stopped), and closing the dialog now cancels a pending
   request.
2. **Errors name the actual cause.** A single “Microphone access was refused.”
   covered every rejection, including the Android overlay/unfocused-window case
   where nothing was refused. `describeMicrophoneFailure` maps
   `NotAllowedError` (plus a `navigator.permissions` query, so “blocked in site
   settings” is distinguished from “the prompt was not completed”),
   `NotFoundError`, `NotReadableError`, `SecurityError` and `AbortError` to
   advice the listener can act on, and the button reads “Try again” afterwards.
   `MediaRecorder` construction/`start()` is guarded too: it used to leave the
   stream live and the UI stuck on “requesting”.
3. **Nothing is discarded by one tap.** The voice editor tracks a baseline
   (name, description, transcript, model assignment) plus any staged recording
   or upload, and every dismissal path — the close button, Cancel, the backdrop
   and Escape — goes through `requestClose`, which opens the shared
   `ConfirmDialog` (“Discard this voice?” / “Keep editing”). The copy names the
   audio when there is any (“Your recording (3.5s) and the rest of this form…”).
   A recording that is still running keeps running until the choice is made.
4. **Required fields are marked**, with `aria-required` carrying the real state
   and the asterisk generated as CSS (`after:content-['*']`) so it stays out of
   the label's text — that text is the control's accessible name.
5. **The create-job form asks for the model first**, then the voices that model
   is assigned to. Compatibility filtering already existed but read as a
   sibling choice; the voice select also explains a model with no compatible
   voice instead of rendering an empty dropdown next to a dead Create button.
6. **`NewJobDialog` moved onto the shared `Dialog`.** The bespoke modal's
   Escape listener was on `window` and its scroll lock was absent, so Escape
   inside the nested “Manage voices” dialog also closed the new-job dialog and
   threw away the just-pasted text. `Dialog` closes only the topmost surface.
   Verified on a 390px viewport with a fake microphone (record → 3.5s WAV →
   discard prompt → keep editing → Escape → discard), and the blurred-backdrop
   stacking was checked at three and four dialog levels (sharp once the 160ms
   entry animation settles — do not “fix” the transient).

## Agent Workflow Checklist

When making changes, use this checklist.

### If you change backend business logic

- run targeted server tests first
- then run `make test`
- then `make lint`
- then `make typecheck`

### If you change frontend logic

- **always finish with `bun run lint` in `web/` (Biome: format + lint + imports) — required**
- run targeted web tests first
- then run `make test`
- then `make lint` (Biome + ruff; a pure frontend change only needs the Biome half)
- then `make typecheck`
- if playback/media behavior changed, also run `bun run test:e2e` in `web/`

### If you change audio.cpp/provider/model/runtime logic

- rerun provider and scheduler tests immediately
- rerun the mocked server suite
- if the pinned audio.cpp service is available, rerun `make test-real-model`
- verify bounded responses, request timeouts, WAV validation, and sanitized errors
- be explicit about whether real inference, browser playback, and idle unload were verified

### If you touch dependency/runtime setup

- keep inference dependencies out of the ReadFlow API environment
- explain any change to the pinned audio.cpp images or model packages
- keep the ownership split: bun for JS/TS (`web/bun.lock`), uv for Python (`server/uv.lock`)
- never add an implicit `uv sync`/`uv run` that prunes an existing venv — `scripts/dev.sh`
  already guards this, and `make install` is the explicit sync path

## Roadmap Direction

Likely next steps, unless the user changes direction:

1. media retention: rendered audio is kept until purged, and nothing prunes the
   configured media root yet
2. improve admin telemetry depth
3. continue hardening reader/player edge cases (the conveyor and phone dock are
   the newest surfaces; gesture feel and small-screen layouts are the likeliest
   places for the next bug)
4. single-host deployment polish (CPU-only ReadFlow API/web images plus pinned
   audio.cpp Compose and Quadlet units are in place; signing and cleanup remain)
5. keep the four locked model packages and audio.cpp upgrade verification documented
6. auth niceties that were deliberately deferred: 2FA, email reset, an active
   session list, an audit log

## Bottom Line for Future Agents

If you only remember a few things, remember these:

- preserve the boring, centralized architecture
- keep backend scheduling/chunking logic on the server
- keep the frontend thin
- keep the audio.cpp HTTP contract aligned with the validated benchmark requests
- keep Torch, Qwen, CUDA and FlashAttention out of the ReadFlow API
- bun is the package manager for all JS/TS, uv for all Python; do not reintroduce npm
- `scripts/dev.sh` is the canonical way to run the app locally
- the Docker images (`server/Dockerfile` + `web/Dockerfile`) are the canonical production path, driven by `compose.yml`
- keep tests green and run them often
- run `bun run lint` (Biome) after every frontend change — it is the format + lint gate
- do not undo the async server test harness without very good reason
- a rendered chunk is durable: `READFLOW_MEDIA_DIR` is required, writes are
  atomic, and media paths are derived from `(job, index, version)` — never store
  or hardcode one
