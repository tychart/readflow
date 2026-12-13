"""The one place row ids are minted.

Every persisted id is a **UUIDv7** string: sorted by creation time (so inserts
append to the primary-key index instead of scattering across it), 128 random bits
where ordering does not apply, and decodable back to its instant when reading a
log line or a URL.

Two deliberate exceptions, and nothing else may add a third:

- the session **token** (`app.auth.service`) is a bearer secret rather than an
  identifier, so it stays `secrets.token_urlsafe(32)`;
- `DEFAULT_USER_ID` (`"local"`) is the in-memory development account's fixture
  id, which is a fixed value by design (`dev.sh --memory`, the test suite).

`User.id` / `User.username` / `Job.user_id` / `Folder.user_id` carry no default
for the same reason: a row states its owner instead of inheriting the dev
account. Service constructors still accept `user_id=DEFAULT_USER_ID` because the
system scope and the in-memory tests construct them without an account.
"""

from __future__ import annotations

from uuid import uuid7


def new_id() -> str:
    """A fresh UUIDv7, as the string both the database and the wire carry."""
    return str(uuid7())
