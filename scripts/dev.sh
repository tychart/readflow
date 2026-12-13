#!/usr/bin/env bash
#
# ReadFlow — one-command local dev stack.
#
# Brings the whole app up from one terminal, both halves hot-reloading:
#   api   FastAPI/uvicorn on http://localhost:8000  (uv, --reload; sends real
#         synthesis requests to the pinned audio.cpp container it starts)
#   web   Vite on http://localhost:5173             (bun, HMR, /api proxied to :8000)
#         and on 0.0.0.0, so a phone or tablet on the same network can use it.
#         The api itself stays loopback-only and is reached through Vite's proxy.
#
# The api uses Postgres by default: `DATABASE_URL` from `.env` (or the default
# localhost URL). If that URL points at loopback and nothing is listening, a
# dev container `readflow-dev-pg` is started, migrated, and left running for the
# next start (`stop --with-db` removes it). Pass `--memory` to run the whole
# stack on the in-memory adapter instead: no database, nothing to migrate, and
# every row disappears on exit.
#
# Configuration: `.env` in the repo root is sourced when it exists (the same file
# compose and Vite read), so DEV_PROVIDER/DEV_WEB_HOST/HOST_URL and READFLOW_*
# overrides can live there instead of on every command line. Switches below win
# over the file, and the file wins over variables inherited from the shell.
#
# Usage:
#   scripts/dev.sh [start]     start api + web, then follow logs. Ctrl-C stops both.
#   scripts/dev.sh restart     stop a running stack, then start a fresh one
#   scripts/dev.sh stop        stop the api + web processes started here (the
#                              database and audio.cpp containers stay; remove them
#                              with --with-db / --with-audio)
#   scripts/dev.sh status      show what is up (ports, database, inference)
#   scripts/dev.sh logs        tail the api + web logs without starting anything
#   scripts/dev.sh test        make test       (web: bun/vitest · server: uv/pytest)
#   scripts/dev.sh test-e2e    make test-e2e   (Playwright)
#   scripts/dev.sh lint        make lint
#   scripts/dev.sh typecheck   make typecheck
#   scripts/dev.sh help
#
# Switches (env-var equivalent in brackets):
#   --fake              boot with READFLOW_TTS_PROVIDER=fake — instant,
#                       deterministic audio                           [DEV_PROVIDER=fake]
#   --real              run the pinned audio.cpp inference container, which
#                       this script starts and owns             [DEV_PROVIDER=audio_cpp]
#   --localhost         bind the web dev server to loopback only, so nothing
#                       else on the network can reach it         [DEV_WEB_HOST=localhost]
#   --no-follow         start in the background, don't tail logs       [DEV_NO_FOLLOW=1]
#   --no-server         skip the api                                   [DEV_NO_SERVER=1]
#   --no-web            skip the frontend                              [DEV_NO_WEB=1]
#   --access-log        show uvicorn per-request access logs           [DEV_ACCESS_LOG=1]
#   --memory            use the in-memory adapter: no database         [DEV_MEMORY=1]
#   --with-db           with 'stop': also remove the dev Postgres container
#   --with-audio        with 'stop': also remove the audio.cpp container
#   --cpu               run audio.cpp on its CPU image instead of CUDA
#                                                              [DEV_AUDIO_BACKEND=cpu]
#   --wipe-db           delete every row: drop and recreate the schema, then
#                       migrate again. Combine with 'stop --with-db' to delete
#                       the dev volume as well, so the next start builds a
#                       brand-new cluster. There is no undo.
#   NO_COLOR=1          plain output (also automatic when not a TTY)
#
# The ports are fixed at 8000 (api) and 5173 (web) because Vite's /api proxy is
# compiled against 8000; if either port is taken the script says so and leaves
# that process alone rather than guessing.
#
# Notes:
#   * The web dev server binds 0.0.0.0 by default (opt out with --localhost); the api
#     still binds 127.0.0.1, so LAN clients only reach it through Vite's /api proxy.
#     Authentication still applies; use HTTPS through a trusted reverse proxy
#     before exposing a hostname outside the local network.
#   * Logs live in .dev-logs/ (gitignored); run state lives in .dev-logs/dev.state.
#     Starting the stack rotates the previous api.log/web.log into
#     .dev-logs/archive/ (newest DEV_LOG_RETENTION=10 kept per stream) so an
#     earlier failure is still diagnosable.
#   * Inference is a container this script owns, exactly like the dev database:
#     one named container (`readflow-dev-audio-cpp`), reused when it already
#     exists, left running across `stop`, and removed by `stop --with-audio`.
#     The image, model root and backend are the values the Compose files read
#     (READFLOW_AUDIO_CPP_IMAGE, READFLOW_AUDIO_CPP_MODELS_DIR,
#     DEV_AUDIO_BACKEND=cuda|cpu), so a native run and a container run cannot
#     disagree about what is pinned. The four locked packages must be installed
#     first (`make install-models`). A READFLOW_AUDIO_CPP_URL that is not
#     loopback is an external service and is never started or stopped here.
#   * Nothing is ever killed by pattern — only the pids this script recorded, each
#     in its own session so `uvicorn --reload`'s children go with it.
#   * `uv sync` is the only operation that changes an existing Python environment.
#     On first use this script installs the API's portable dependencies. Inference
#     remains in audio.cpp. Every later process launch is `uv run --no-sync`, so a
#     restart never mutates the environment under WatchFiles.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER_DIR="$ROOT/server"
cd "$ROOT"

# --- .env ----------------------------------------------------------------------
# One local configuration file for the whole checkout: `.env` at the repo root is
# also what compose and Vite read, so DEV_* settings, HOST_URL and READFLOW_*
# overrides can all live there. Sourcing it means the file beats values inherited
# from the shell, while the switches parsed below still beat both. `|| exit`
# because a syntax error in the file would otherwise surface from `set -e` as a
# bare "command not found" naming no file.
if [[ -f $ROOT/.env ]]; then
  set -a
  . "$ROOT/.env" || { printf '  ✖ cannot read %s\n' "$ROOT/.env" >&2; exit 1; }
  set +a
fi

LOG_DIR="$ROOT/.dev-logs"
API_LOG="$LOG_DIR/api.log"
WEB_LOG="$LOG_DIR/web.log"
STATE_FILE="$LOG_DIR/dev.state"
# Previous runs are archived here instead of being truncated on start. The
# stable api.log/web.log paths are kept for `logs`/`status`; only the newest
# LOG_RETENTION archives per stream are retained.
LOG_ARCHIVE_DIR="$LOG_DIR/archive"
LOG_RETENTION="${DEV_LOG_RETENTION:-10}"

api_port=8000
web_port=5173
# Serving the web on the LAN by default is what makes the reader usable from a phone
# without any extra setup. Vite proxies /api itself, so the api needs no LAN bind.
web_host="${DEV_WEB_HOST:-0.0.0.0}"
provider="${DEV_PROVIDER:-audio_cpp}"
memory_mode="${DEV_MEMORY:-0}"
with_db=0
wipe_db="${DEV_WIPE_DB:-0}"
no_server="${DEV_NO_SERVER:-0}"
no_web="${DEV_NO_WEB:-0}"
no_follow="${DEV_NO_FOLLOW:-0}"
access_log="${DEV_ACCESS_LOG:-0}"
api_foreign=0
web_foreign=0
api_url="http://localhost:$api_port"
web_url="http://localhost:$web_port"

# --- database ----------------------------------------------------------------
# One URL decides the adapter. `--memory` wins, then `.env`'s DATABASE_URL, then
# the loopback default that `make db-up` also uses.
PG_CONTAINER="${DEV_PG_CONTAINER:-readflow-dev-pg}"
PG_VOLUME="${DEV_PG_VOLUME:-readflow-dev-pgdata}"
PG_IMAGE="${READFLOW_PG_IMAGE:-docker.io/library/postgres:18}"
PG_USER="${POSTGRES_USER:-readflow}"
PG_PASSWORD="${POSTGRES_PASSWORD:-readflow}"
PG_DB="${POSTGRES_DB:-readflow}"
database_url="${DATABASE_URL:-postgresql+psycopg://${PG_USER}:${PG_PASSWORD}@127.0.0.1:5432/${PG_DB}}"
db_started_here=0
db_mode=""

# --- inference (audio.cpp) ---------------------------------------------------
# One named container this script owns, started on demand like the dev database
# and removed by `stop --with-audio`. AUDIO_IMAGE is picked after the switches
# are parsed, because `--cpu` (DEV_AUDIO_BACKEND) selects a different pinned
# image. A relative model root is resolved against the repo, so the bind mount
# does not depend on the caller's working directory.
AUDIO_CONTAINER="${DEV_AUDIO_CONTAINER:-readflow-dev-audio-cpp}"
AUDIO_CONFIG="$ROOT/deploy/audio-cpp/server.json"
AUDIO_MODELS_DIR="${READFLOW_AUDIO_CPP_MODELS_DIR:-$ROOT/data/audio-cpp-models}"
[[ $AUDIO_MODELS_DIR == /* ]] || AUDIO_MODELS_DIR="$ROOT/${AUDIO_MODELS_DIR#./}"
AUDIO_IMAGE=""
audio_backend="${DEV_AUDIO_BACKEND:-cuda}"
audio_cpp_url="${READFLOW_AUDIO_CPP_URL:-http://127.0.0.1:8083}"
audio_mode=""
with_audio=0

# --- output ------------------------------------------------------------------
if [[ -t 1 && -z ${NO_COLOR:-} ]]; then
  BOLD=$'\e[1m'; DIM=$'\e[2m'; OFF=$'\e[0m'
  YEL=$'\e[1;33m'
  C_FRAME=$'\e[2;36m'; C_LABEL=$'\e[36m'; C_OK=$'\e[1;32m'; C_BAD=$'\e[1;31m'
  C_API=$'\e[1;36m'; C_WEB=$'\e[1;35m'; C_ACCENT=$'\e[1;33m'
  COLOR=1
else
  BOLD=; DIM=; OFF=; YEL=; C_FRAME=; C_LABEL=; C_OK=; C_BAD=; C_API=; C_WEB=; C_ACCENT=
  COLOR=""
fi

info() { printf '%s\n' "  ${C_ACCENT}▸${OFF} $*"; }
ok() { printf '%s\n' "  ${C_OK}✔${OFF} $*"; }
warn() { printf '%s\n' "  ${YEL}⚠${OFF} $*" >&2; }
die() { printf '%s\n' "  ${C_BAD}✖${OFF} $*" >&2; exit 1; }
hint() { printf '%s\n' "  ${DIM}$*${OFF}"; }

_DASHES='──────────────────────────────────────────────────────────────────────────────────────────'
dashes() { printf '%s' "${_DASHES:0:${1:-0}}"; }

# --- box drawing -------------------------------------------------------------
# Each row is kept twice: a plain copy (for width maths) and a coloured copy.
LABEL_W=9
_box_title=""
_box_plain=()
_box_print=()

box_open() {
  _box_title="$1"
  _box_plain=()
  _box_print=()
}

box_row() {
  local label="$1" plain="$2" printed="${3:-$2}" padded
  padded="$(printf "%-${LABEL_W}s" "$label")"
  _box_plain+=("  $padded $plain")
  _box_print+=("  ${C_LABEL}${padded}${OFF} ${printed}")
}

box_close() {
  local w=0 row
  for row in "${_box_plain[@]:-}"; do ((${#row} > w)) && w=${#row}; done
  ((w += 2))
  local dashes_n=$((w - ${#_box_title} - 3))
  ((dashes_n < 1)) && dashes_n=1
  printf '\n'
  printf '%s╭─ %s%s%s %s╮%s\n' \
    "$C_FRAME" "$BOLD" "$_box_title" "$OFF$C_FRAME" "$(dashes "$dashes_n")" "$OFF"
  local i
  for i in "${!_box_plain[@]}"; do
    printf '%s│%s%*s%s│%s\n' \
      "$C_FRAME" "${_box_print[$i]}" "$((w - ${#_box_plain[$i]}))" "" "$C_FRAME" "$OFF"
  done
  printf '%s╰%s╯%s\n' "$C_FRAME" "$(dashes "$w")" "$OFF"
}

# --- probes ------------------------------------------------------------------
have() { command -v "$1" >/dev/null 2>&1; }

port_open() {
  local p=$1 a
  # `ss` covers IPv4, IPv6 and any bind address in one shot; bash's /dev/tcp only
  # speaks IPv4 literals reliably ("::1" is not parseable there).
  if have ss; then
    if [[ -n $(ss -ltnH "sport = :$p" 2>/dev/null) ]]; then
      return 0
    fi
    return 1
  fi
  for a in 127.0.0.1 ::1; do
    if (exec 3<>"/dev/tcp/$a/$p") 2>/dev/null; then
      { exec 3>&- 3<&-; } 2>/dev/null || true
      return 0
    fi
  done
  return 1
}

# Port probe for an explicit host (the database URL may name one).
port_open_raw() {
  local p=$1 host=${2:-127.0.0.1}
  [[ $host == "::1" ]] && host="::1"
  if (exec 3<>"/dev/tcp/$host/$p") 2>/dev/null; then
    { exec 3>&- 3<&-; } 2>/dev/null || true
    return 0
  fi
  return 1
}

http_status() {
  local url=$1
  if have curl; then
    curl -s -o /dev/null -m 2 -w '%{http_code}' "$url" 2>/dev/null || true
    return 0
  fi
  # No curl: speak just enough HTTP/1.0 over bash's /dev/tcp.
  local rest host port path line
  rest=${url#*://}
  host=${rest%%/*}
  path=/${rest#*/}
  [[ $path == "/$rest" ]] && path=/
  port=80
  if [[ $host == *:* ]]; then
    port=${host##*:}
    host=${host%%:*}
  fi
  { exec 3<>"/dev/tcp/$host/$port"; } 2>/dev/null || return 0
  printf 'GET %s HTTP/1.0\r\nHost: %s\r\n\r\n' "$path" "$host" >&3
  read -r line <&3 || true
  { exec 3>&- 3<&-; } 2>/dev/null || true
  printf '%s' "${line##* }"
}

code_2xx() { [[ $1 == 2* ]]; }
# `/health` is the only unauthenticated route, so it is the only one a readiness
# probe can use: everything else under /api answers 401 without a session.
api_ready() { code_2xx "$(http_status "$api_url/health")"; }
web_ready() {
  local code
  code="$(http_status "$web_url/")"
  code_2xx "$code" || [[ $code == 3* ]]
}

port_owner() {
  have ss || return 0
  ss -ltnpH "sport = :$1" 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2
}

# True unless a bind address is loopback-only, i.e. nothing else can reach it.
host_binds_lan() {
  case "${1:-}" in
    "" | localhost | 127.* | "::1" | "[::1]") return 1 ;;
    *) return 0 ;;
  esac
}

# The host's primary LAN address, best-effort. Every probe here can fail (no
# default route, an unusual toolchain) — that just means we print nothing. Each
# probe ends in a pipeline so `set -e` sees awk's status, not the failing tool's.
lan_ip() {
  local ip=""
  if have ip; then
    ip=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }')
    if [[ -z $ip ]]; then
      ip=$(ip -4 -o addr show scope global 2>/dev/null | awk 'NR == 1 { split($4, a, "/"); print a[1] }')
    fi
  fi
  if [[ -z $ip ]] && have hostname; then
    ip=$(hostname -I 2>/dev/null | awk '{ print $1 }')
  fi
  printf '%s' "$ip"
  return 0
}

# Prints the web URL other devices can use, or nothing when the server is
# loopback-only or no LAN address is derivable.
lan_url() {
  local host=$1 ip
  host_binds_lan "$host" || return 0
  ip=$(lan_ip)
  [[ -n $ip ]] && printf 'http://%s:%s' "$ip" "$web_port"
  return 0
}

# --- spinner -----------------------------------------------------------------
SPIN_FRAMES='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'

# wait_ready <label> <timeout-seconds> <predicate…>
wait_ready() {
  local label=$1 timeout=$2
  shift 2
  local frame=0 started=$SECONDS
  while :; do
    if "$@"; then
      [[ -n $COLOR ]] && printf '\r\e[K'
      ok "$label ${DIM}($((SECONDS - started))s)${OFF}"
      return 0
    fi
    if ((SECONDS - started >= timeout)); then
      [[ -n $COLOR ]] && printf '\r\e[K'
      return 1
    fi
    if [[ -n $COLOR ]]; then
      frame=$(((frame + 1) % ${#SPIN_FRAMES}))
      printf '\r  %s %s' "${C_ACCENT}${SPIN_FRAMES:$frame:1}${OFF}" "$label"
    fi
    sleep 0.25
  done
}

# --- run state ---------------------------------------------------------------
state_get() {
  [[ -f $STATE_FILE ]] || return 0
  awk -v k="$1" '$1 == k { sub(/^[^ ]+ /, ""); print; exit }' "$STATE_FILE"
}

state_write() {
  {
    printf 'provider %s\n' "$provider"
    if [[ $provider == audio_cpp ]]; then
      printf 'audio_url %s\n' "$audio_cpp_url"
    fi
    printf 'api_port %s\n' "$api_port"
    printf 'web_port %s\n' "$web_port"
    printf 'web_host %s\n' "$web_host"
    printf 'api_pid %s\n' "$api_pid"
    printf 'web_pid %s\n' "$web_pid"
    printf 'database %s\n' "$db_mode"
    printf 'database_url %s\n' "$( ((memory_mode)) || echo "$database_url")"
  } >"$STATE_FILE"
}

alive() { [[ -n ${1:-} ]] && kill -0 "$1" 2>/dev/null; }

# --- process control ---------------------------------------------------------
pids=()
api_pid=""
web_pid=""
proc_pid=""
follow_pid=""

# start_proc <workdir> <logfile> <command…>
# Runs the command in its own session (setsid) so that signalling -pid reaches
# `uv run` *and* the uvicorn reloader child it spawns.
start_proc() {
  local dir=$1 log=$2
  shift 2
  if have setsid; then
    (cd "$dir" && exec setsid "$@") >"$log" 2>&1 &
  else
    (cd "$dir" && exec "$@") >"$log" 2>&1 &
  fi
  proc_pid=$!
  pids+=("$proc_pid")
}

kill_tree() {
  local pid=$1 sig=${2:-TERM}
  [[ -n $pid ]] || return 0
  kill "-$sig" "-$pid" 2>/dev/null || kill "-$sig" "$pid" 2>/dev/null || true
}

stop_pids() {
  local pid i any
  for pid in "$@"; do kill_tree "$pid" TERM; done
  for ((i = 0; i < 30; i++)); do
    any=0
    for pid in "$@"; do alive "$pid" && any=1; done
    ((any)) || return 0
    sleep 0.2
  done
  for pid in "$@"; do
    if alive "$pid"; then
      warn "pid $pid ignored SIGTERM — sending SIGKILL"
      kill_tree "$pid" KILL
    fi
  done
  return 0
}

# --- preflight ---------------------------------------------------------------
preflight() {
  have uv || die "uv is required for the api — https://docs.astral.sh/uv/"
  have bun || die "bun is required for the web — https://bun.sh/"
  have ffmpeg || warn "ffmpeg not found — synthesis will fail while packaging audio"

  local voice f missing=()
  for voice in suzy howard; do
    for f in ref.wav ref.txt meta.json; do
      [[ -f "server/voices/$voice/$f" ]] || missing+=("server/voices/$voice/$f")
    done
  done
  if ((${#missing[@]})); then
    die "voice assets missing: ${missing[*]}"
  fi

  # `uv sync` owns environment changes. The API itself is portable and has no
  # local Torch/CUDA profile; audio.cpp owns all inference dependencies.
  if [[ ! -x server/.venv/bin/python ]]; then
    info "server/.venv missing — running ${BOLD}uv sync --group dev${OFF}"
    (cd server && uv sync --group dev)
  fi

  if [[ ! -x web/node_modules/.bin/vite ]]; then
    info "web dependencies missing — running ${BOLD}bun install${OFF}"
    (cd web && bun install)
  fi
}

# --- database ----------------------------------------------------------------
# url_host_port <url> <default-port> — host and port without needing python.
url_host_port() {
  local url=$1 default_port=$2
  local rest=${url#*://}
  local authority=${rest%%/*}
  authority=${authority##*@}
  local host=${authority%%:*}
  local port=${authority##*:}
  [[ $host == "$authority" ]] && port=$default_port
  printf '%s %s\n' "$host" "$port"
}

db_host_port() { url_host_port "$1" 5432; }

db_is_local() {
  local parsed host port
  parsed=$(db_host_port "$database_url")
  host=${parsed%% *}; port=${parsed##* }
  [[ $host == "127.0.0.1" || $host == "localhost" || $host == "::1" || $host == "postgres" ]] && return 0
  return 1
}

db_reachable() {
  local parsed host port
  parsed=$(db_host_port "$database_url")
  host=${parsed%% *}; port=${parsed##* }
  [[ $host == "postgres" ]] && host=127.0.0.1
  port_open_raw "$port" "$host"
}

ensure_database() {
  if ((memory_mode)); then
    db_mode="memory"
    info "database: ${BOLD}in-memory${OFF} ${DIM}(--memory; every row is lost on exit)${OFF}"
    hint "the seeded development account is local / readflow-local-dev"
    return 0
  fi

  if ! db_is_local; then
    db_mode="postgres"
    info "database: ${BOLD}postgres${OFF} ${DIM}(${database_url%%\?*})${OFF}"
    return 0
  fi

  db_mode="postgres"
  if db_reachable; then
    ok "database: postgres already listening"
  else
    have "$(container_engine)" || die "no podman or docker to start the dev database (or pass --memory)"
    local engine; engine=$(container_engine)
    info "starting dev postgres (${PG_CONTAINER})"
    "$engine" volume inspect "$PG_VOLUME" >/dev/null 2>&1 || "$engine" volume create "$PG_VOLUME" >/dev/null
    if "$engine" container inspect "$PG_CONTAINER" >/dev/null 2>&1; then
      "$engine" start "$PG_CONTAINER" >/dev/null
    else
      "$engine" run -d --name "$PG_CONTAINER" \
        -e "POSTGRES_USER=$PG_USER" -e "POSTGRES_PASSWORD=$PG_PASSWORD" \
        -e "POSTGRES_DB=$PG_DB" -e TZ=UTC \
        -v "$PG_VOLUME:/var/lib/postgresql" \
        -p "127.0.0.1:5432:5432" "$PG_IMAGE" >/dev/null
    fi
    db_started_here=1
    local waited=0
    # Wait for the *final* server: a fresh volume runs initdb behind a temporary
    # socket-only server, and `pg_isready` answers during that phase too. A TCP
    # query with the configured credentials is the first moment the app can
    # actually connect, and it also proves the password matches.
    until "$engine" exec -e PGPASSWORD="$PG_PASSWORD" "$PG_CONTAINER" \
        psql -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -tAc 'select 1' >/dev/null 2>&1; do
      sleep 0.5
      waited=$((waited + 1))
      if ((waited > 240)); then
        die "postgres did not accept connections (see '$engine logs $PG_CONTAINER')"
      fi
    done
    ok "dev postgres is ready"
  fi

  info "applying migrations"
  local migration_log; migration_log=$(mktemp)
  if ! ( cd "$SERVER_DIR" && READFLOW_DATABASE_URL="$database_url" UV_CACHE_DIR="${UV_CACHE_DIR:-/tmp/readflow-uv-cache}" \
        uv run --no-sync alembic upgrade head ) >"$migration_log" 2>&1; then
    warn "the migration failed:"
    tail -n 12 "$migration_log" | sed 's/^/      /' >&2
    if grep -qiE "password authentication|authentication failed|role .* does not exist" "$migration_log"; then
      # The usual cause: the container predates a `.env` change (e.g. it was made
      # by `make db-up` before those credentials existed).
      warn "the database rejected these credentials"
      hint "the running container was created with different POSTGRES_* values."
      hint "recreate it from .env with:  scripts/dev.sh stop --with-db --wipe-db && scripts/dev.sh"
    fi
    rm -f "$migration_log"
    die "database migration failed"
  fi
  rm -f "$migration_log"
  ok "schema is up to date"
}

container_engine() {
  if command -v podman >/dev/null 2>&1; then echo podman
  elif command -v docker >/dev/null 2>&1; then echo docker
  else echo ""
  fi
}

# Drop and recreate the schema, then migrate again.
#
# The DDL goes through SQLAlchemy rather than `psql`, because the host is not
# guaranteed to have a Postgres client (this machine does not — the client only
# exists inside the container). It works for any reachable URL, local or remote.
wipe_database() {
  if ((memory_mode)); then
    info "database: in-memory, nothing to wipe"
    return 0
  fi
  if ! db_reachable; then
    die "the database is not reachable, so it cannot be wiped (start it first)"
  fi
  info "wiping the database ${BOLD}${database_url%%\?*}${OFF}"
  if ! (
    cd "$SERVER_DIR" &&
      DATABASE_URL="$database_url" UV_CACHE_DIR="${UV_CACHE_DIR:-/tmp/readflow-uv-cache}" \
        uv run --no-sync python - <<'PY'
import asyncio
import os

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine


async def main() -> None:
    engine = create_async_engine(os.environ["DATABASE_URL"])
    try:
        async with engine.begin() as connection:
            await connection.execute(text("DROP SCHEMA IF EXISTS public CASCADE"))
            await connection.execute(text("CREATE SCHEMA public"))
    finally:
        await engine.dispose()


asyncio.run(main())
PY
  ) >/dev/null 2>&1; then
    die "wiping the database failed"
  fi
  ok "schema dropped"
  info "applying migrations"
  ( cd "$SERVER_DIR" && DATABASE_URL="$database_url" UV_CACHE_DIR="${UV_CACHE_DIR:-/tmp/readflow-uv-cache}" \
      uv run --no-sync alembic upgrade head >/dev/null ) || die "database migration failed"
  ok "fresh schema is up to date"
  hint "every account and job is gone; the next visit shows /setup"
}

stop_database() {
  local engine; engine=$(container_engine)
  [[ -z $engine ]] && return 0
  if "$engine" container inspect "$PG_CONTAINER" >/dev/null 2>&1; then
    "$engine" rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
    if ((wipe_db)); then
      "$engine" volume rm -f "$PG_VOLUME" >/dev/null 2>&1 || true
      ok "removed the dev postgres container and its $PG_VOLUME volume"
      hint "the next start creates a brand-new cluster and shows /setup"
    else
      ok "removed the dev postgres container (the $PG_VOLUME volume is kept)"
    fi
  fi
}

# --- inference (audio.cpp) ---------------------------------------------------
# The pinned inference service is started the same way the dev database is: one
# named container this script owns, reused when it already exists, and removed
# with `stop --with-audio`. Compose runs it on a private network instead; a
# native api can only reach it through a published loopback port.

# "host port" for the configured URL, using the scheme's default port when the
# URL omits one (a URL without :8083 must not publish 8083).
audio_cpp_host_port() {
  local default_port=80
  [[ $audio_cpp_url == https://* ]] && default_port=443
  url_host_port "$audio_cpp_url" "$default_port"
}

audio_cpp_url_local() {
  local host
  host=$(audio_cpp_host_port)
  host=${host%% *}
  [[ $host == 127.0.0.1 || $host == localhost || $host == "::1" ]]
}

audio_cpp_ready() { code_2xx "$(http_status "$audio_cpp_url/health")"; }

audio_cpp_container_running() {
  local engine; engine=$(container_engine)
  [[ -n $engine ]] || return 1
  "$engine" container inspect -f '{{.State.Running}}' "$AUDIO_CONTAINER" 2>/dev/null | grep -qx true
}

# Packages the checked-in registry names that are not on disk. audio.cpp starts
# happily with an empty /models and then fails the first request, which is the
# worst possible place to discover a missing 3 GB package.
audio_cpp_missing_models() {
  local rel
  while IFS= read -r rel; do
    [[ -f $AUDIO_MODELS_DIR/${rel#/models/} ]] || printf '%s\n' "${rel#/models/}"
  done < <(grep -o '"/models/[^"]\+"' "$AUDIO_CONFIG" 2>/dev/null | tr -d '"' || true)
}

# The usual reason a GPU container will not start on a driver-updated host.
# Regenerating the CDI spec is privileged, so this only prints the command.
audio_cdi_hint() {
  printf '    on a GPU host the usual cause is a stale CDI spec after a driver update:\n' >&2
  printf '      sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml\n' >&2
  printf '    or run the CPU backend:  %sDEV_AUDIO_BACKEND=cpu scripts/dev.sh%s\n' "$BOLD" "$OFF" >&2
}

ensure_audio_cpp() {
  if [[ $provider == fake ]]; then
    audio_mode=fake
    return 0
  fi

  # Anything that is not loopback belongs to the operator (a Compose service, a
  # remote host, a hand-started container): ReadFlow must not touch it.
  if ! audio_cpp_url_local; then
    audio_mode=external
    info "inference: ${BOLD}external${OFF} ${DIM}${audio_cpp_url}${OFF}"
    if audio_cpp_ready; then
      ok "the external audio.cpp is reachable"
    else
      warn "audio.cpp is not reachable at $audio_cpp_url"
      hint "this script never manages a non-loopback service; start that one yourself"
    fi
    return 0
  fi

  audio_mode=managed
  local engine parsed port missing
  engine=$(container_engine)
  [[ -n $engine ]] || die "no podman or docker to start audio.cpp — or pass --fake to work without inference"
  parsed=$(audio_cpp_host_port)
  port=${parsed##* }

  if [[ ! -f $AUDIO_CONFIG ]]; then
    die "the audio.cpp model registry is missing: $AUDIO_CONFIG"
  fi
  missing=$(audio_cpp_missing_models)
  if [[ -n $missing ]]; then
    printf '  %s✖%s audio.cpp model packages are missing from %s\n' "$C_BAD" "$OFF" "$AUDIO_MODELS_DIR" >&2
    printf '%s\n' "$missing" | sed 's/^/      /' >&2
    die "install them with ${BOLD}make install-models${OFF} (about 11.4 GB), or point
  READFLOW_AUDIO_CPP_MODELS_DIR at a registry that already has them"
  fi

  if port_open "$port"; then
    if audio_cpp_container_running; then
      ok "inference: audio.cpp already up ${DIM}($AUDIO_CONTAINER on :$port)${OFF}"
    else
      warn "something else listens on :$port — not starting the dev audio.cpp"
      hint "port :$port belongs to pid $(port_owner "$port") — not started by this script"
    fi
    return 0
  fi

  if ! "$engine" image inspect "$AUDIO_IMAGE" >/dev/null 2>&1; then
    info "pulling the pinned audio.cpp image ${DIM}($audio_backend backend, several GB)${OFF}"
    "$engine" pull "$AUDIO_IMAGE" >/dev/null || die "could not pull $AUDIO_IMAGE"
  fi

  # Mirror of the compose service (deploy/audio-cpp/server.json is the registry,
  # models are read-only, audio.cpp owns loading and idle unload), plus the
  # loopback port a native api needs.
  local device_args=()
  [[ $audio_backend == cpu ]] || device_args=(--device nvidia.com/gpu=all)
  local audio_cmd=(
    server --config /etc/audio-cpp/server.json
    --host 0.0.0.0 --port 8080
    --backend "$audio_backend" --models-root /models
    --idle-unload-ms 300000 --max-loaded-models 1 --min-free-memory-mb 512
    --no-ui --log
  )
  local output
  if "$engine" container inspect "$AUDIO_CONTAINER" >/dev/null 2>&1; then
    info "starting the dev audio.cpp container ${DIM}($AUDIO_CONTAINER)${OFF}"
    output=$("$engine" start "$AUDIO_CONTAINER" 2>&1) || {
      printf '%s\n' "$output" >&2
      die "could not start $AUDIO_CONTAINER (recreate it with: scripts/dev.sh stop --with-audio)"
    }
  else
    info "starting the dev audio.cpp container ${DIM}($AUDIO_CONTAINER, $audio_backend on :$port)${OFF}"
    output=$("$engine" run -d --name "$AUDIO_CONTAINER" \
      -p "127.0.0.1:$port:8080" \
      -v "$AUDIO_CONFIG:/etc/audio-cpp/server.json:ro,Z" \
      -v "$AUDIO_MODELS_DIR:/models:ro,Z" \
      "${device_args[@]}" \
      "$AUDIO_IMAGE" "${audio_cmd[@]}" 2>&1) || {
      printf '%s\n' "$output" >&2
      audio_cdi_hint
      die "could not start audio.cpp"
    }
  fi

  if ! wait_ready "audio.cpp ready on $audio_cpp_url" 60 audio_cpp_ready; then
    "$engine" logs --tail 20 "$AUDIO_CONTAINER" 2>&1 | sed 's/^/      /' >&2
    die "audio.cpp did not become healthy — see the log above"
  fi
}

remove_audio_cpp() {
  local engine; engine=$(container_engine)
  [[ -n $engine ]] || return 0
  if "$engine" container inspect "$AUDIO_CONTAINER" >/dev/null 2>&1; then
    "$engine" rm -f "$AUDIO_CONTAINER" >/dev/null 2>&1 || true
    ok "removed the dev audio.cpp container (${AUDIO_CONTAINER})"
  fi
}

# --- stack pieces ------------------------------------------------------------
start_api() {
  if (($no_server)); then
    info "skipping api (DEV_NO_SERVER=1)"
    return 0
  fi
  # The api refuses to start without a durable media root (there is no temp-dir
  # fallback, because /tmp is a tmpfs: a reboot would delete every rendered
  # chunk and startup reconciliation would re-render the whole library). Say so
  # here, once, instead of letting the child print a traceback into api.log.
  if [[ -z ${READFLOW_MEDIA_DIR:-} ]]; then
    die "READFLOW_MEDIA_DIR is not set — rendered audio must live on a durable path.
  Add it to $ROOT/.env (see .env.example). Containers mount a volume at
  /rendered-audio; a native run needs an absolute path you own, e.g.
    READFLOW_MEDIA_DIR=$ROOT/data/rendered-audio"
  fi
  # /rendered-audio is a container mount point and does not exist on the host.
  if ! mkdir -p "$READFLOW_MEDIA_DIR" 2>/dev/null || [[ ! -w $READFLOW_MEDIA_DIR ]]; then
    die "READFLOW_MEDIA_DIR=$READFLOW_MEDIA_DIR cannot be written.
  /rendered-audio only exists inside the container. For a native run use an
  absolute path you own ($ROOT/data/ is gitignored):
    READFLOW_MEDIA_DIR=$ROOT/data/rendered-audio"
  fi
  # A tmpfs root looks fine until the machine reboots, and then every rendered
  # chunk is gone while the database still calls it WRITTEN.
  if [[ $(findmnt -no FSTYPE --target "$READFLOW_MEDIA_DIR" 2>/dev/null) == tmpfs ]]; then
    warn "READFLOW_MEDIA_DIR=$READFLOW_MEDIA_DIR is on tmpfs: a reboot deletes every rendered chunk."
    hint "move it to a real filesystem, e.g. READFLOW_MEDIA_DIR=$ROOT/data/rendered-audio"
  fi
  if port_open "$api_port"; then
    api_foreign=1
    warn "something already listens on :$api_port — leaving it alone"
    local owner; owner=$(port_owner "$api_port")
    [[ -n $owner ]] && hint "port :$api_port belongs to pid $owner — not started by this script"
    return 0
  fi

  local flags=(--reload --port "$api_port" --no-access-log)
  (($access_log)) && flags=(--reload --port "$api_port" --access-log)

  # Setup above owns synchronization. Never let a hot-reload process mutate
  # site-packages: it would make WatchFiles restart the server mid-startup.
  local uv_args=(run --no-sync uvicorn main:app "${flags[@]}")

  info "starting api on ${BOLD}$api_url${OFF} ${DIM}(provider: $provider)${OFF}"
  local api_env=("READFLOW_TTS_PROVIDER=$provider")
  if ((memory_mode)); then
    # Explicitly unset it: an inherited DATABASE_URL would otherwise select
    # Postgres despite --memory.
    api_env+=("DATABASE_URL=" "READFLOW_DATABASE_URL=")
  else
    api_env+=("DATABASE_URL=$database_url")
  fi
  start_proc server "$API_LOG" env "${api_env[@]}" uv "${uv_args[@]}"
  api_pid=$proc_pid
  return 0
}

start_web() {
  if (($no_web)); then
    info "skipping web (DEV_NO_WEB=1)"
    return 0
  fi
  if port_open "$web_port"; then
    web_foreign=1
    warn "something already listens on :$web_port — leaving it alone"
    local owner; owner=$(port_owner "$web_port")
    [[ -n $owner ]] && hint "port :$web_port belongs to pid $owner — not started by this script"
    return 0
  fi

  info "starting web on ${BOLD}$web_url${OFF} ${DIM}(host: $web_host)${OFF}"
  start_proc web "$WEB_LOG" bun run dev -- --host "$web_host" --port "$web_port"
  web_pid=$proc_pid
  return 0
}

# --- log following -----------------------------------------------------------
_stream_reader() {
  local line file tag color prev=""
  while IFS= read -r line; do
    if [[ $line == "==> "*" <==" ]]; then
      file=${line#"==> "}
      file=${file%" <=="}
      case "$file" in
        */api.log) tag=api; color=$C_API ;;
        */web.log) tag=web; color=$C_WEB ;;
        *) tag=""; color="" ;;
      esac
      if [[ -n $tag && $tag != "$prev" ]]; then
        printf '\n%s── %s %s%s\n' "$C_FRAME" "$tag" "$(dashes 56)" "$OFF"
        prev=$tag
      fi
      continue
    fi
    if [[ -n $tag ]]; then
      printf '%s[%s]%s %s\n' "$color" "$tag" "$OFF" "$line"
    else
      printf '%s\n' "$line"
    fi
  done
}

follow() {
  local logs=()
  [[ -f $API_LOG ]] && logs+=("$API_LOG")
  [[ -f $WEB_LOG ]] && logs+=("$WEB_LOG")
  ((${#logs[@]})) || die "no logs yet — start the stack first"
  # Backgrounded + `wait` so a signal (Ctrl-C, or a plain `kill` of this script)
  # interrupts the tail immediately; a foreground pipeline would defer the trap
  # until tail exited on its own, which never happens.
  if [[ -n $COLOR ]]; then
    tail -n +1 -F "${logs[@]}" | _stream_reader &
  else
    tail -n +1 -F "${logs[@]}" &
  fi
  follow_pid=$!
  wait "$follow_pid" 2>/dev/null || true
  follow_pid=""
  return 0
}

tail_static() {
  local entry file label
  for entry in "$API_LOG:api" "$WEB_LOG:web"; do
    label=${entry##*:}
    file=${entry%:*}
    [[ -f $file ]] || continue
    printf '\n%s── %s %s%s\n' "$C_FRAME" "$label" "$(dashes 56)" "$OFF"
    tail -n 25 "$file"
  done
}

# --- lifecycle ---------------------------------------------------------------
cleanup() {
  trap - INT TERM EXIT
  [[ -n $COLOR ]] && printf '\r\e[K'
  [[ -n $follow_pid ]] && kill_tree "$follow_pid" TERM
  info "stopping api + web"
  stop_pids "${pids[@]:-}"
  rm -f "$STATE_FILE"
  ok "stopped"
}

# Ctrl-C during startup (before the log follow begins) must not orphan children.
startup_signal() {
  trap - INT TERM
  [[ -n $COLOR ]] && printf '\r\e[K'
  warn "interrupted — stopping what had started"
  stop_pids "${pids[@]:-}"
  rm -f "$STATE_FILE"
  exit 130
}

already_running() {
  local pid
  for pid in "$(state_get api_pid)" "$(state_get web_pid)"; do
    if alive "$pid"; then
      printf '%s' "$pid"
      return 0
    fi
  done
  return 0
}

choose_existing_action() {
  local pid=$1 ans
  existing_action=quit
  if [[ ! -t 0 || ! -t 1 ]]; then
    info "a dev stack is already running (pid $pid) — leaving it alone"
    hint "use: scripts/dev.sh {logs,status,stop}"
    return 0
  fi
  printf '\n'
  info "ReadFlow is already running (pid $pid)"
  printf '%s\n' \
    "  ${BOLD}1${OFF}) attach   follow that instance's logs here" \
    "  ${BOLD}2${OFF}) restart  stop it and start fresh from this terminal" \
    "  ${BOLD}3${OFF}) quit     do nothing"
  while :; do
    printf '  choice [1/2/3, default 1]: '
    IFS= read -r ans || ans=1
    case "$ans" in
      "" | 1) existing_action=attach; return 0 ;;
      2) existing_action=restart; return 0 ;;
      3) existing_action=quit; return 0 ;;
      *) printf '  (pick 1, 2 or 3)\n' ;;
    esac
  done
}

report_failure() {
  local which=$1 log=$2
  warn "$which did not come up — last log lines:"
  printf '\n'
  tail -n 20 "$log" >&2 2>/dev/null || true
  printf '\n'
}

# rotate_logs
# Archives the previous run's logs before a new run truncates them. Uses mv (not
# copy) because nothing else should still be writing to a log at this point, and
# only archives non-empty files so repeated failed starts do not pile up blanks.
rotate_logs() {
  local stamp name log stale stream
  stamp=$(date +%Y-%m-%dT%H-%M-%S)
  mkdir -p "$LOG_ARCHIVE_DIR"
  for name in api web; do
    log="$LOG_DIR/$name.log"
    [[ -s $log ]] || continue
    mv -f "$log" "$LOG_ARCHIVE_DIR/$name.$stamp.log"
  done
  # Keep only the newest LOG_RETENTION archives for each stream.
  for stream in api web; do
    while IFS= read -r stale; do
      rm -f -- "$stale"
    done < <(
      # shellcheck disable=SC2012  # archive names are generated by this script
      ls -1t "$LOG_ARCHIVE_DIR/$stream".*.log 2>/dev/null | tail -n +"$((LOG_RETENTION + 1))"
    )
  done
}

start() {
  mkdir -p "$LOG_DIR"

  local owner
  owner=$(already_running)
  if [[ -n $owner ]]; then
    choose_existing_action "$owner"
    case "$existing_action" in
      quit)
        info "leaving the running instance (pid $owner) alone"
        return 0
        ;;
      attach)
        trap - INT TERM EXIT
        info "attached to the running instance (pid $owner) — Ctrl-C ends only this view"
        follow
        return 0
        ;;
      restart)
        stop
        ;;
    esac
  fi

  api_pid=""
  web_pid=""
  pids=()

  # Preserve the previous run's output: truncating it made a past outage
  # impossible to diagnose. Archives live in .dev-logs/archive/.
  rotate_logs

  printf '\n'
  printf '  %sReadFlow%s %s· local dev%s\n' "$BOLD" "$OFF" "$DIM" "$OFF"
  preflight

  trap startup_signal INT TERM
  ensure_database
  ((wipe_db)) && wipe_database
  ensure_audio_cpp
  start_api

  # A browser tab from the previous run reconnects as soon as Vite comes back.
  # Do not expose Vite's proxy until the API can accept those HTTP/WebSocket
  # requests; starting both processes at once produced harmless but noisy
  # ECONNREFUSED errors for /api/auth/status and /api/ws on every restart.
  local failed=0
  if ((!no_server)) && [[ -n $api_pid ]]; then
    if alive "$api_pid"; then
      wait_ready "api ready on $api_url" 60 api_ready || {
        failed=1
        report_failure api "$API_LOG"
      }
    else
      failed=1
      report_failure "api (exited immediately)" "$API_LOG"
    fi
  fi
  if ((failed)); then
    warn "stopping what did start"
    stop_pids "${pids[@]}"
    rm -f "$STATE_FILE"
    die "start failed — fix the error above and rerun scripts/dev.sh"
  fi

  start_web

  if ((${#pids[@]} == 0)); then
    trap - INT TERM
    warn "nothing started — see the messages above"
    rm -f "$STATE_FILE"
    return 0
  fi
  state_write

  if ((!no_web)) && [[ -n $web_pid ]]; then
    if alive "$web_pid"; then
      wait_ready "web ready on $web_url" 60 web_ready || {
        failed=1
        report_failure web "$WEB_LOG"
      }
    else
      failed=1
      report_failure "web (exited immediately)" "$WEB_LOG"
    fi
  fi

  if ((failed)); then
    warn "stopping what did start"
    stop_pids "${pids[@]}"
    rm -f "$STATE_FILE"
    die "start failed — fix the error above and rerun scripts/dev.sh"
  fi

  local provider_txt="audio.cpp (remote inference)" provider_shown="${BOLD}audio.cpp${OFF} ${DIM}(remote inference)${OFF}"
  if [[ $provider == fake ]]; then
    provider_txt="fake (no model, instant)"
    provider_shown="${YEL}fake${OFF} ${DIM}(no model, instant)${OFF}"
  fi

  local api_plain="$api_url" web_plain="$web_url" api_txt="${C_OK}● up${OFF}  $api_url" web_txt="${C_OK}● up${OFF}  $web_url"
  if ((no_server)); then
    api_plain=skipped
    api_txt="${DIM}skipped${OFF}"
  elif ((api_foreign)); then
    api_plain="● up  $api_url (already running)"
    api_txt="${YEL}● up${OFF}  $api_url ${DIM}(already running)${OFF}"
  else
    api_plain="● up  $api_url"
  fi
  if ((no_web)); then
    web_plain=skipped
    web_txt="${DIM}skipped${OFF}"
  elif ((web_foreign)); then
    web_plain="● up  $web_url (already running)"
    web_txt="${YEL}● up${OFF}  $web_url ${DIM}(already running)${OFF}"
  else
    web_plain="● up  $web_url"
  fi

  # Only meaningful when this script started the web server: a foreign listener's
  # bind address is not ours to claim. The api needs no row of its own — LAN
  # clients reach it through Vite's proxy.
  local lan_plain="" lan_txt="" lan_addr
  if [[ -n $web_pid ]]; then
    lan_addr=$(lan_url "$web_host")
    if [[ -n $lan_addr ]]; then
      lan_plain="$lan_addr  (other devices)"
      lan_txt="${C_OK}${lan_addr}${OFF}  ${DIM}(other devices)${OFF}"
    fi
  fi

  box_open "ReadFlow dev · running"
  box_row "api" "$api_plain" "$api_txt"
  box_row "web" "$web_plain" "$web_txt"
  [[ -n $lan_plain ]] && box_row "network" "$lan_plain" "$lan_txt"
  box_row "provider" "$provider_txt" "$provider_shown"
  if [[ $audio_mode == managed ]]; then
    box_row "inference" "● up  $audio_cpp_url  ($AUDIO_CONTAINER)" \
      "${C_OK}● up${OFF}  $audio_cpp_url  ${DIM}($AUDIO_CONTAINER)${OFF}"
  elif [[ $audio_mode == external ]]; then
    if audio_cpp_ready; then
      box_row "inference" "● up  $audio_cpp_url  (external)" \
        "${C_OK}● up${OFF}  $audio_cpp_url  ${DIM}(external)${OFF}"
    else
      box_row "inference" "○ down $audio_cpp_url  (external)" \
        "${C_BAD}○ down${OFF} $audio_cpp_url  ${DIM}(external)${OFF}"
    fi
  fi
  box_row "logs" ".dev-logs/" "${DIM}.dev-logs/${OFF}"
  box_close
  if ((!no_server)) && [[ $provider != fake ]]; then
    hint "the model loads on the first synthesis — watch the api log for progress"
  fi
  hint "commands: status · logs · stop · restart · test · lint · typecheck"

  if [[ ! -t 1 || $no_follow == 1 ]]; then
    trap - INT TERM
    info "running in the background — stop with: scripts/dev.sh stop"
    return 0
  fi

  trap cleanup INT TERM EXIT
  printf '\n'
  info "following logs — Ctrl-C stops api + web"
  follow
  return 0
}

stop() {
  local tracked=() pid p owner
  for pid in "$(state_get api_pid)" "$(state_get web_pid)"; do
    [[ -n $pid ]] && tracked+=("$pid")
  done

  if ((${#tracked[@]} == 0)); then
    info "no tracked processes (no $STATE_FILE)"
    for p in "$api_port" "$web_port"; do
      if port_open "$p"; then
        owner=$(port_owner "$p")
        warn "something still listens on :$p${owner:+ (pid $owner)} — not started by this script, leaving it alone"
      fi
    done
    return 0
  fi

  info "stopping pids: ${tracked[*]}"
  stop_pids "${tracked[@]}"
  rm -f "$STATE_FILE"
  ok "stopped"
  return 0
}

status() {
  local api_up=0 web_up=0 owner tr=""
  local s_api s_web
  s_api=$(state_get api_pid)
  s_web=$(state_get web_pid)
  port_open "$api_port" && api_up=1
  port_open "$web_port" && web_up=1

  # `owner` is whoever is listening; `tracked` is ours. They differ when the
  # port was already held by another process (or by vite's child of `bun run`).
  local api_plain web_plain api_txt web_txt api_note="" web_note=""
  if ((api_up)) && [[ -z $s_api ]]; then api_note=" (not started here)"; fi
  if ((web_up)) && [[ -z $s_web ]]; then web_note=" (not started here)"; fi
  if ((api_up)); then
    owner=$(port_owner "$api_port")
    api_plain="● up   $api_url${owner:+  pid $owner}$api_note"
    api_txt="${C_OK}● up${OFF}   $api_url${owner:+  ${DIM}pid $owner${OFF}}${api_note:+ ${DIM}${api_note# }${OFF}}"
  else
    api_plain="○ down $api_url"
    api_txt="${C_BAD}○ down${OFF} $api_url"
  fi
  if ((web_up)); then
    owner=$(port_owner "$web_port")
    web_plain="● up   $web_url${owner:+  pid $owner}$web_note"
    web_txt="${C_OK}● up${OFF}   $web_url${owner:+  ${DIM}pid $owner${OFF}}${web_note:+ ${DIM}${web_note# }${OFF}}"
  else
    web_plain="○ down $web_url"
    web_txt="${C_BAD}○ down${OFF} $web_url"
  fi

  local overall=stopped
  ((api_up || web_up)) && overall=running

  printf '\n  %sReadFlow%s %s· status%s\n' "$BOLD" "$OFF" "$DIM" "$OFF"
  box_open "ReadFlow dev · $overall"
  box_row "api" "$api_plain" "$api_txt"
  box_row "web" "$web_plain" "$web_txt"
  if ((web_up)) && [[ -n $s_web ]]; then
    local sw_host sw_lan
    sw_host=$(state_get web_host)
    sw_lan=$(lan_url "$sw_host")
    if [[ -n $sw_lan ]]; then
      box_row "network" "$sw_lan  (other devices)" "${C_OK}${sw_lan}${OFF}  ${DIM}(other devices)${OFF}"
    fi
  fi
  if ((wipe_db)); then
    box_row "wipe-db" "next start" "${YEL}dataset will be wiped${OFF}"
  fi
  if [[ -n $(state_get provider) ]]; then
    local sp; sp=$(state_get provider)
    box_row "provider" "$sp" "${BOLD}$sp${OFF}"
    if [[ $sp == audio_cpp ]]; then
      local a_url a_plain a_txt
      a_url=$(state_get audio_url); [[ -n $a_url ]] || a_url=$audio_cpp_url
      if code_2xx "$(http_status "$a_url/health")"; then
        a_plain="● up   $a_url"
        a_txt="${C_OK}● up${OFF}   $a_url"
        if audio_cpp_container_running; then
          a_plain+="  ($AUDIO_CONTAINER)"
          a_txt+="  ${DIM}($AUDIO_CONTAINER)${OFF}"
        fi
      else
        a_plain="○ down $a_url"
        a_txt="${C_BAD}○ down${OFF} $a_url"
      fi
      box_row "inference" "$a_plain" "$a_txt"
    fi
  fi
  local s_db s_db_url
  s_db=$(state_get database)
  if [[ $s_db == memory ]]; then
    box_row "database" "in-memory" "${YEL}in-memory${OFF} ${DIM}(rows lost on exit)${OFF}"
  elif [[ -n $s_db ]]; then
    s_db_url=$(state_get database_url)
    if db_reachable; then
      box_row "database" "postgres up" "${C_OK}postgres${OFF} ${DIM}up${OFF}"
    else
      box_row "database" "postgres down" "${C_BAD}postgres${OFF} ${DIM}down${OFF}"
    fi
    [[ -n $s_db_url ]] && hint "database: $s_db_url"
  fi
  if [[ -n $s_api || -n $s_web ]]; then
    tr="api ${s_api:-—} · web ${s_web:-—}"
    box_row "script pids" "$tr" "${DIM}$tr${OFF}"
  fi
  box_close

  if ((!api_up && !web_up)); then
    hint "not running — start it with: scripts/dev.sh"
  elif [[ -n $s_api || -n $s_web ]]; then
    hint "stop it with: scripts/dev.sh stop"
  else
    hint "these ports are held by processes this script did not start"
  fi
  return 0
}

logs() {
  mkdir -p "$LOG_DIR"
  if [[ ! -f $API_LOG && ! -f $WEB_LOG ]]; then
    die "no logs yet — run 'scripts/dev.sh' first"
  fi
  if [[ -t 1 ]]; then
    info "tailing logs — Ctrl-C to stop"
    follow
  else
    info "not a terminal — showing the last lines of each log"
    tail_static
  fi
}

make_target() {
  local target=$1
  have make || die "make is required for '$target'"
  info "running ${BOLD}make $target${OFF}"
  printf '\n'
  make "$target"
}

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
  exit 0
}

# --- dispatch ----------------------------------------------------------------
cmd=start
args=("$@")
i=0
while ((i < ${#args[@]})); do
  a="${args[$i]}"
  case "$a" in
    start | up | stop | restart | status | logs | test | test-e2e | lint | typecheck | help | -h | --help)
      cmd="$a"
      ;;
    --fake) provider=fake ;;
    --real) provider=audio_cpp ;;
    --localhost) web_host=localhost ;;
    --no-server) no_server=1 ;;
    --no-web) no_web=1 ;;
    --no-follow) no_follow=1 ;;
    --access-log) access_log=1 ;;
    --memory) memory_mode=1 ;;
    --with-db) with_db=1 ;;
    --with-audio) with_audio=1 ;;
    --cpu) audio_backend=cpu ;;
    --wipe-db) wipe_db=1 ;;
    -*) die "unknown option '$a' — try 'scripts/dev.sh help'" ;;
    *) die "unknown command '$a' — try 'scripts/dev.sh help'" ;;
  esac
  i=$((i + 1))
done

case "$provider" in
  audio_cpp | fake) ;;
  *) die "DEV_PROVIDER must be 'audio_cpp' or 'fake' (got '$provider')" ;;
esac

# The Compose files pin two images (GPU and CPU); the backend selects which.
case "$audio_backend" in
  cuda)
    AUDIO_IMAGE="${READFLOW_AUDIO_CPP_IMAGE:-ghcr.io/0xshug0/audio.cpp@sha256:57af55e5b1d8a5e5eec4bedefaf635a506ee900bd3c7f70f6bda50f36831be37}"
    ;;
  cpu)
    AUDIO_IMAGE="${READFLOW_AUDIO_CPP_CPU_IMAGE:-ghcr.io/0xshug0/audio.cpp@sha256:1e7bb0ec1888b088939f1551afb2ec2a004d7bc277e61c0c9762fe79782d9de4}"
    ;;
  *) die "DEV_AUDIO_BACKEND must be 'cuda' or 'cpu' (got '$audio_backend')" ;;
esac

case "$cmd" in
  start | up) start ;;
  # With --with-db the volume is gone, so removing it *is* the wipe.
  stop) stop; ((with_db)) && stop_database; ((with_audio)) && remove_audio_cpp; ((wipe_db && !with_db)) && wipe_database; exit 0 ;;
  restart) stop; ((with_db)) && stop_database; ((with_audio)) && remove_audio_cpp; start ;;
  status) status ;;
  logs) logs ;;
  test) make_target test ;;
  test-e2e) make_target test-e2e ;;
  lint) make_target lint ;;
  typecheck) make_target typecheck ;;
  help | -h | --help) usage ;;
esac
