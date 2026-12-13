"""The durable root of every user's data.

`READFLOW_MEDIA_DIR` is the one directory ReadFlow owns on disk. Nothing is
stored outside it, and its layout is a private detail of the stores that use
it:

    <root>/users/<user-id>/audio/<job-id>/chunks/...   rendered chunks
    <root>/users/<user-id>/voices/<voice-id>/...       reference voices

Grouping by owner first is what makes a voice or a job path derivable from
`(user_id, id)` and nothing else. It also means an account's data can be
reasoned about (or backed up) as one subtree.

There is deliberately no fallback to the system temp directory: a tmpfs root
looks persistent until the first reboot, after which every rendered chunk is
gone while the database still calls it `WRITTEN`.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

from app.core.config import Settings

# Ids come from the database, so this is a safety check rather than a parser.
# It allows the in-memory development account (`local`) as well as UUIDv7 ids.
_SAFE_SEGMENT = re.compile(r"[A-Za-z0-9_-]+")


class MediaDirNotConfiguredError(RuntimeError):
    """`READFLOW_MEDIA_DIR` is missing, so durable data has nowhere safe to go.

    There is deliberately no fallback. The setting used to default to the system
    temp dir, which is a tmpfs on most distributions: every reboot deleted the
    rendered audio while the database still described it as `WRITTEN`, so
    startup reconciliation (correctly) requeued every chunk of every job and
    re-rendered the whole library. A path that only looks persistent is worse
    than no path, so the server refuses to start instead.
    """


class MediaDirNotWritableError(RuntimeError):
    """The configured path exists but cannot be written by this process.

    The usual cause in a container is a named volume created root-owned before
    the image's `chown` existed. Catching it at startup turns "every chunk fails
    with a permission error days later" into one clear message.
    """


MEDIA_DIR_HELP = """\
READFLOW_MEDIA_DIR is not set.

Rendered audio and reference voices must live on a path that survives a
restart. It is never derived from the process's temp directory: a container's
/tmp disappears when it is recreated, and startup reconciliation would then
requeue (and re-render) every chunk of every job.

Set it to a bind mount or a named volume, for example:
  READFLOW_MEDIA_DIR=/data                   (compose / quadlet volume)
  READFLOW_MEDIA_DIR=/srv/readflow/data      (native install, on a real disk)

Anything under /tmp is wrong even when it works: a tmpfs /tmp is wiped at
reboot, so every rendered chunk silently disappears and reconciliation has to
render it all again.
"""


def require_segment(value: str, *, label: str) -> str:
    """Reject an id that cannot safely be a path component."""
    if not _SAFE_SEGMENT.fullmatch(value or ""):
        raise ValueError(f"Invalid {label} for a data path: {value!r}")
    return value


class DataRoot:
    """Owns the root directory and every path derived from it."""

    def __init__(self, settings: Settings) -> None:
        media_dir = (settings.media_dir or "").strip()
        if not media_dir:
            raise MediaDirNotConfiguredError(MEDIA_DIR_HELP)
        self.root = Path(media_dir).expanduser()
        self.users = self.root / "users"
        try:
            self.users.mkdir(parents=True, exist_ok=True)
            # Create and remove one file: a root that can be created but not
            # written (a root-owned volume) otherwise fails on every chunk. The
            # name is per-process so two starts cannot race on it.
            probe = self.users / f".write-probe-{os.getpid()}"
            probe.write_bytes(b"")
            probe.unlink(missing_ok=True)
        except OSError as exc:
            raise MediaDirNotWritableError(
                f"The data root '{self.users}' cannot be prepared for writing: {exc}\n"
                "Rendered audio and reference voices live there, so the server cannot "
                "run. Fix the ownership of the bind mount or volume (the api image runs "
                "as UID 10001), or point READFLOW_MEDIA_DIR at a writable path."
            ) from exc

    def user_dir(self, user_id: str) -> Path:
        return self.users / require_segment(user_id, label="user id")

    def audio_dir(self, user_id: str) -> Path:
        return self.user_dir(user_id) / "audio"

    def voice_dir(self, user_id: str) -> Path:
        return self.user_dir(user_id) / "voices"

    def census(self) -> tuple[int, int, int]:
        """`(user directories, job directories, media segments)` under this root.

        Logged at startup, and the one line that makes a wrong data root
        obvious: the install that rendered a library reports its users, jobs and
        segments, a process pointed somewhere else reports zeros — before
        reconciliation has decided anything.
        """
        users = jobs = segments = 0
        if not self.users.is_dir():
            return 0, 0, 0
        for user_dir in self.users.iterdir():
            if not user_dir.is_dir() or user_dir.name.startswith("."):
                continue
            users += 1
            audio_dir = user_dir / "audio"
            if not audio_dir.is_dir():
                continue
            for job_dir in audio_dir.iterdir():
                if not job_dir.is_dir() or job_dir.name.startswith("."):
                    continue
                jobs += 1
                segments += sum(1 for _ in (job_dir / "chunks").glob("*.m4s"))
        return users, jobs, segments
