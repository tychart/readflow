"""Persistence entities that are not part of the scheduling domain.

`Job` and `ChunkRecord` stay in `app.jobs.models`: they are the scheduler's
working objects and the storage layer persists them as-is. Everything here is
data that only exists to be stored and queried.

No behaviour lives in this module. `Session`, in particular, is only the row:
what makes a session valid (absolute and idle expiry, rotation, revocation) is
the auth service's business, in `app/auth/`.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from app.core.identity import DEFAULT_USER_DISPLAY_NAME
from app.core.time import utc_now


@dataclass(slots=True)
class User:
    """An owner of jobs, folders, listening progress and trash.

    `username` is the login handle and is unique across the install. The first
    user created through `/api/auth/setup` becomes the admin; every later user
    is created by an admin. Users are disabled, never deleted, so their data has
    an owner for as long as it exists.
    """

    # Both are required: an account states its own id and login handle rather
    # than inheriting the development account (see app.core.ids).
    id: str
    username: str
    display_name: str = DEFAULT_USER_DISPLAY_NAME
    # argon2id encoded hash (see app.auth.passwords). Never logged, never
    # returned by an API.
    password_hash: str = ""
    is_admin: bool = False
    is_active: bool = True
    created_at: float = field(default_factory=utc_now)
    # Last model/voice picked in the create-job form, so the form can open with
    # the user's own choice instead of the global default. `None` means "never
    # chosen" and the form falls back to the scheduler's affinity hint.
    preferred_model_id: str | None = None
    preferred_voice_id: str | None = None
    # How far the skip controls move, per user (so the same account behaves the
    # same on every device). Seconds; kept in step with the player's clamps.
    skip_back_seconds: int = 10
    skip_forward_seconds: int = 10


@dataclass(slots=True)
class CustomVoice:
    """An account-owned reference voice.

    The WAV path is derived from ``(user_id, id)`` under the configured media
    root and is intentionally not persisted.
    """

    id: str
    user_id: str
    display_name: str
    reference_text: str
    reference_audio_bytes: int
    reference_audio_seconds: float
    description: str | None = None
    created_at: float = field(default_factory=utc_now)
    updated_at: float = field(default_factory=utc_now)


@dataclass(slots=True)
class Session:
    """One server-side login session.

    Only the SHA-256 of the presented token is stored, so a database read cannot
    be replayed as a login. `expires_at` is the absolute deadline; `last_seen_at`
    drives the idle deadline and is refreshed at most once a minute.
    """

    id: str
    user_id: str
    token_hash: bytes
    created_at: float = field(default_factory=utc_now)
    last_seen_at: float = field(default_factory=utc_now)
    expires_at: float = 0.0
