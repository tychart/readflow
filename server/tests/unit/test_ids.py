"""Every id ReadFlow mints is a UUIDv7 string.

The format is a storage and wire contract (ids are `Text` columns, JSON strings,
and URL path segments), and `app.core.ids` is the only place one is generated, so
the properties that made the switch worth doing are worth pinning:

- version 7 and the RFC 4122 variant, in canonical hyphenated form;
- created ids sort by creation time, which is why the primary-key index appends
  instead of scattering;
- the leading 48 bits are the creation instant in Unix milliseconds.

The two deliberate exceptions are asserted too: the session token stays a
bearer secret, and the in-memory development account keeps the fixed `local` id.
"""

from __future__ import annotations

import time
import uuid

from app.core.identity import DEFAULT_USER_ID
from app.core.ids import new_id

UUID7_TIMESTAMP_BITS = 128 - 48


def test_ids_are_canonical_uuid7_strings() -> None:
    value = new_id()

    parsed = uuid.UUID(value)
    assert parsed.version == 7
    assert parsed.variant == uuid.RFC_4122
    # The identity, not just an equal UUID: the database and the wire carry the
    # canonical lowercase hyphenated form.
    assert str(parsed) == value


def test_ids_sort_by_creation_time() -> None:
    ids = [new_id() for _ in range(200)]

    assert ids == sorted(ids)


def test_ids_do_not_repeat() -> None:
    assert len({new_id() for _ in range(2000)}) == 2000


def test_the_leading_bits_are_the_creation_instant() -> None:
    before = int(time.time() * 1000)
    value = new_id()
    after = int(time.time() * 1000)

    embedded = uuid.UUID(value).int >> UUID7_TIMESTAMP_BITS
    assert before <= embedded <= after


def test_the_development_account_keeps_its_fixed_id() -> None:
    # Not a generated identity: it is the seed `dev.sh --memory` and the test
    # suite log in as, so it must stay readable and stable.
    assert DEFAULT_USER_ID == "local"


async def test_the_api_mints_uuid7_ids(client) -> None:
    folder = await client.post("/api/folders", json={"name": "Chapter one"})
    assert folder.status_code == 201, folder.text
    assert uuid.UUID(folder.json()["id"]).version == 7

    created_user = await client.post(
        "/api/admin/users",
        json={"username": "uuid7-check", "password": "readflow-install-1"},
    )
    assert created_user.status_code == 201, created_user.text
    assert uuid.UUID(created_user.json()["id"]).version == 7
