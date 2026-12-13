"""The contract suite brings its own schema.

The Postgres cases truncate the tables between tests but never create them, so
the suite used to depend on `test_migrations.py` running first (it is collected
last, alphabetically). Against a genuinely empty database that produced
`relation "users" does not exist` for every Postgres case, which meant the
from-empty path was never actually verified — CI skips these cases entirely
because it sets no `READFLOW_TEST_DATABASE_URL`.

Running `alembic upgrade head` once per session fixes the ordering dependence
and is exactly what production does before it serves, so a migration that
cannot run from empty fails here too.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from alembic.config import Config

from alembic import command

DATABASE_URL = os.getenv("READFLOW_TEST_DATABASE_URL")
SERVER_DIR = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="session", autouse=True)
def migrated_database() -> None:
    if DATABASE_URL is None:
        return

    config = Config(str(SERVER_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(SERVER_DIR / "alembic"))

    # `alembic/env.py` reads the same settings object the app does, so the URL
    # has to be in the environment for the duration of the upgrade.
    previous = os.environ.get("READFLOW_DATABASE_URL")
    os.environ["READFLOW_DATABASE_URL"] = DATABASE_URL
    try:
        command.upgrade(config, "head")
    finally:
        if previous is None:
            os.environ.pop("READFLOW_DATABASE_URL", None)
        else:
            os.environ["READFLOW_DATABASE_URL"] = previous
