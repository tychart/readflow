from __future__ import annotations

from functools import cached_property
from typing import Annotated, Literal

from pydantic import AliasChoices, BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class RuntimeConfig(BaseModel):
    """Runtime knobs, with the valid ranges expressed as field constraints.

    This model is the single source of truth for what the scheduler accepts: the
    admin update endpoint validates the *merged* config against it before
    applying anything, so a typo cannot reach the scheduler. In particular,
    `plan_ahead_chunks=0` would silently stop planning instead of failing loudly.
    """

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
    # How many chunks the planner keeps ready per schedulable job. This is a
    # planning window, not an inference batch size: dispatch remains one chunk.
    plan_ahead_chunks: int = Field(default=16, ge=1)
    # Failed render attempts before a chunk is marked failed and skipped. The
    # job keeps rendering its other chunks; only the chunk is abandoned.
    chunk_max_attempts: int = Field(default=3, ge=1)
    # Size each request's generation budget from the chunk's estimated duration
    # times this headroom. It is a safety margin, not a quality knob: audio.cpp's
    # high default allowed a degenerate sample to emit minutes of audio.
    synthesis_token_headroom: float = Field(default=1.4, gt=0)
    # Synthesis HTTP calls are bounded so one ambiguous upstream request cannot
    # block the queue forever. The scheduler pauses before retrying.
    synthesis_timeout_seconds: float = Field(default=300.0, gt=0)
    # Delay before resetting ReadFlow's local HTTP adapter after an ambiguous
    # upstream timeout. audio.cpp continues to own its process and models.
    # 0 disables automatic recovery entirely.
    dispatch_stall_seconds: float = Field(default=45.0, ge=0)
    # Request-affinity window before rotating to another model with pending
    # work. audio.cpp decides actual model loading and eviction.
    model_residency_batches: int = Field(default=10, ge=0)
    # Voice request-affinity window before another voice group gets a turn.
    voice_residency_batches: int = Field(default=3, ge=0)
    default_model_id: str = "qwen3_tts_0_6b_base_q8_0"
    default_voice_id: str = "suzy"
    default_language: str = "English"
    chunk_target_chars: int = Field(default=700, ge=1)
    estimated_chars_per_second: float = Field(default=18.0, gt=0)
    recent_events_limit: int = Field(default=50, ge=1)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="READFLOW_", case_sensitive=False)

    app_name: str = "ReadFlow"
    tts_provider: Literal["audio_cpp", "fake"] = "audio_cpp"
    # audio.cpp is a private inference service. It owns CUDA/model lifecycle;
    # Readflow only sends bounded speech requests and consumes WAV responses.
    audio_cpp_url: str = "http://127.0.0.1:8083"
    audio_cpp_reference_max_bytes: int = 5 * 1024 * 1024
    audio_cpp_max_response_bytes: int = 32 * 1024 * 1024
    # Every voice is owned by one account (seeded examples included), so this is
    # a per-account limit.
    max_voices_per_user: int = 20
    max_voice_bytes: int = 5 * 1024 * 1024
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
    # The bundled example voices (Suzy/Howard) that seed a new account. They are
    # templates, not runtime voices: each account gets an editable copy.
    voices_dir: str = "voices"
    # Root for every account's durable data, and **required**: `DataRoot`
    # refuses to construct without it. Layout is
    # `users/<user-id>/audio/<job-id>` and `users/<user-id>/voices/<voice-id>`,
    # so their location must be an explicit deployment decision (a bind mount or
    # a named volume) rather than a guess. It used to fall back to the system
    # temp dir, which is a tmpfs on most distributions: a reboot deleted every
    # rendered chunk while the database still called them `WRITTEN`, and startup
    # reconciliation re-rendered the whole library.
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
    # is accepted as an `Origin` host alongside `allowed_origins`. Both
    # spellings work, because `HOST_URL` is the name Vite reads from the same
    # `.env` for its allowed-host list: one value covers the whole dev/proxy
    # origin. `READFLOW_HOST_URL` wins when both are set.
    host_url: Annotated[
        str, Field(validation_alias=AliasChoices("READFLOW_HOST_URL", "HOST_URL"))
    ] = ""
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
