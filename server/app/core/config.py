from __future__ import annotations

from functools import cached_property
from typing import Annotated, Literal

from pydantic import AliasChoices, BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class RuntimeConfig(BaseModel):
    """Runtime knobs, with the valid ranges expressed as field constraints.

    This model is the single source of truth for what the scheduler accepts: the
    admin update endpoint validates the *merged* config against it before
    applying anything, so a typo cannot reach the scheduler. That matters
    because two of these values can silently stop all rendering rather than fail
    loudly — `plan_ahead_chunks=0` means the planner never queues a chunk, and a
    `0` in the batch candidates means the scheduler dispatches an empty batch.
    """

    device: Literal["auto", "cpu", "gpu"] = "auto"
    idle_unload_seconds: int = Field(default=300, ge=0)
    # Priority threshold, not a stop: an active listener with at least this much
    # audio buffered shares the lowest priority band with background work.
    max_prebuffer_seconds: int = Field(default=300, ge=0)
    target_buffer_seconds: int = Field(default=60, ge=0)
    # While a folder is playing, the next job in that folder is warmed up to
    # this many seconds of contiguous audio (medium priority) so advancing to it
    # is a short gap instead of a fresh stall. 0 disables folder-aware warming.
    up_next_prebuffer_seconds: int = Field(default=120, ge=0)
    # Opt-in lookahead cap. 0 (the default) means a job renders its whole text
    # and only an explicit pause stops it. A positive value stops *planning* new
    # chunks once the job has that many seconds of rendered audio buffered; the
    # plan-ahead window already in flight still finishes, so the real lookahead
    # overshoots by up to `plan_ahead_chunks` chunks. A job can opt out of the
    # cap for itself via `render_to_end` (reader: "Render rest now").
    render_ahead_seconds: int = Field(default=0, ge=0)
    # How long a job keeps counting as "actively listened" without a playback
    # position report. The reader syncs every ~3s while playing, so this only
    # expires a tab that was closed or stopped reporting; the job drops back to
    # background priority and keeps rendering.
    active_listener_timeout_seconds: float = Field(default=60.0, gt=0)
    planning_tick_seconds: float = Field(default=0.2, gt=0)
    # How many chunks the planner keeps ready per schedulable job. Must be at
    # least the largest batch candidate, otherwise no single job can fill a
    # batch and the GPU runs undersized batches. Inactive (background) jobs use
    # the same window so they render at full batch size too.
    plan_ahead_chunks: int = Field(default=16, ge=1)
    batch_candidates_small_model: list[Annotated[int, Field(ge=1)]] = Field(
        default_factory=lambda: [8, 7, 6, 5, 4, 3, 2, 1], min_length=1
    )
    batch_candidates_large_model: list[Annotated[int, Field(ge=1)]] = Field(
        default_factory=lambda: [6, 5, 4, 3, 2, 1], min_length=1
    )
    vram_soft_limit_mb: int = Field(default=9000, ge=0)
    vram_hard_limit_mb: int = Field(default=11000, ge=0)
    # Failed render attempts before a chunk is marked failed and skipped. The
    # job keeps rendering its other chunks; only the chunk is abandoned.
    chunk_max_attempts: int = Field(default=3, ge=1)
    # Size the per-batch generation budget from the longest chunk's estimated
    # duration times this headroom. It is a safety margin, not a quality knob:
    # Qwen's own default (2048 tokens ≈ 170s of audio) is what a single
    # degenerate sample used to consume, and a batch runs until its slowest
    # sequence, so one bad sample stalled the GPU for minutes.
    synthesis_token_headroom: float = Field(default=1.4, gt=0)
    # Deadlines for the provider's single worker thread. A model load can
    # legitimately include a first-time download, so it gets a much larger
    # budget than a synthesis batch. A timeout flags the model as errored and
    # pauses dispatch; automatic recovery resets the provider after
    # `dispatch_stall_seconds` (or an operator can do it sooner from Admin).
    model_load_timeout_seconds: float = Field(default=900.0, gt=0)
    synthesis_timeout_seconds: float = Field(default=300.0, gt=0)
    # Self-recovery for a scheduler that has work but cannot dispatch (see
    # `app/scheduler/recovery.py`). Once dispatch has been blocked this long
    # while chunks are pending, the scheduler drops what blocks it — the
    # resident model for a memory block, the provider thread for an errored one
    # — doubling the wait after each attempt. This is what prevents the "GPU
    # full, queue frozen, nothing logged" state that used to need a manual Admin
    # evict. 0 disables automatic recovery entirely.
    dispatch_stall_seconds: float = Field(default=45.0, ge=0)
    # How many consecutive batches a model stays resident before the scheduler
    # will rotate to a model with pending work. A model swap unloads/reloads all
    # weights (and clears the voice prompt cache), so this floor is what keeps
    # competing models from thrashing the GPU.
    model_residency_batches: int = Field(default=10, ge=0)
    # Voice switches do not reload the model (only a cached per-voice prompt),
    # so a voice group only needs to stay on for a few batches before another
    # voice group gets a turn.
    voice_residency_batches: int = Field(default=3, ge=0)
    default_model_id: str = "Qwen/Qwen3-TTS-12Hz-0.6B-Base"
    default_voice_id: str = "suzy"
    default_language: str = "English"
    chunk_target_chars: int = Field(default=700, ge=1)
    estimated_chars_per_second: float = Field(default=18.0, gt=0)
    recent_events_limit: int = Field(default=50, ge=1)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="READFLOW_", case_sensitive=False)

    app_name: str = "ReadFlow"
    tts_provider: Literal["qwen", "fake"] = "qwen"
    # Postgres connection string (psycopg3 async driver). Unset means "keep every
    # row in process memory", which is the adapter tests and `dev.sh --memory`
    # use. Selecting the adapter is this one setting; nothing above the storage
    # seam knows which one it has.
    #
    # Both spellings work: `DATABASE_URL` is the conventional name compose,
    # `scripts/dev.sh` and `alembic` use, and the READFLOW_ form stays consistent
    # with every other setting.
    database_url: Annotated[
        str | None, Field(validation_alias=AliasChoices("READFLOW_DATABASE_URL", "DATABASE_URL"))
    ] = None
    scheduler_autostart: bool = True
    voices_dir: str = "voices"
    # Root for rendered audio, and **required**: `MediaStore` refuses to
    # construct without it. Rendered chunks are the expensive, durable output of
    # this app, so their location must be an explicit deployment decision (a
    # bind mount or a named volume) rather than a guess. It used to fall back to
    # the system temp dir, which is a tmpfs on most distributions: a reboot
    # deleted every rendered chunk while the database still called them
    # `WRITTEN`, and startup reconciliation re-rendered the whole library.
    media_dir: str | None = None
    # Budget for the scheduler's cache of canonical job source text, in
    # characters. Reading a book-sized row on every tick is pure overhead and the
    # text never changes, so it is cached; this bounds what that costs.
    source_cache_chars: int = 64 * 1024 * 1024
    # Largest source text (UTF-8 bytes) accepted for a job, whether pasted or
    # uploaded. Also used as the multipart part limit, because Starlette's
    # default (1 MiB) silently made the paste path far stricter than uploads.
    # 64 MiB covers full-length books (War and Peace is ~3 MiB of text) with
    # plenty of headroom while still bounding in-memory jobs.
    max_source_bytes: int = 64 * 1024 * 1024
    # Startup recovery refuses to requeue a *whole library* of rendered takes
    # whose audio it cannot find, because that is nearly always a wrong or empty
    # media root rather than real loss. This is the operator's override.
    recovery_allow_mass_loss: bool = False
    # ── Auth and sessions ──────────────────────────────────────────────────
    # auto: Secure only when the request arrived over HTTPS (honours
    # X-Forwarded-Proto). always/never force it, for odd proxy setups.
    cookie_secure: Literal["auto", "always", "never"] = "auto"
    # Extra origins allowed to make state-changing requests: comma separated
    # scheme://host[:port]. The request's own Host is always allowed.
    allowed_origins: str = ""
    # Hostname the app is served on behind a reverse proxy (dev/proxy only). It
    # is accepted as an `Origin` host alongside `allowed_origins`.
    host_url: str = ""
    # 30 days absolute, 7 days idle. A session that is used every day still
    # expires a month after login, which bounds the damage of a stolen token.
    session_absolute_seconds: float = 30 * 24 * 60 * 60
    session_idle_seconds: float = 7 * 24 * 60 * 60
    # Failed logins before a (client, username) pair is locked out, and the
    # window those failures are counted in.
    login_throttle_failures: int = 5
    login_throttle_window_seconds: float = 300.0
    # Registrations are admin-only regardless; this exists so a deployment can
    # refuse account creation outright.
    allow_registration: bool = False
    runtime: RuntimeConfig = Field(default_factory=RuntimeConfig)

    @property
    def is_postgres(self) -> bool:
        return bool(self.database_url)

    @cached_property
    def chunk_mime_type(self) -> str:
        return 'audio/mp4; codecs="mp4a.40.2"'


def get_settings() -> Settings:
    return Settings()
