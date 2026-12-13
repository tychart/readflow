"""Atomic, durable file writes.

A plain `write_bytes` truncates and then writes: a process that dies (or loses
power) halfway leaves a short file that *exists*. Every "is this take's audio
there?" check would accept it and serve truncated audio forever. Writing to a
temp file in the same directory, flushing it to the platter and renaming it
(atomic within a filesystem) removes that state entirely.

The directory fsync matters too: without it the rename itself can be lost in a
power failure even though the file contents were flushed.
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path


def write_bytes_durable(path: Path, data: bytes) -> None:
    """Write `data` so `path` is either absent or complete, never partial."""
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    temp_path = Path(temp_name)
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_path, path)
    except BaseException:
        temp_path.unlink(missing_ok=True)
        raise
    try:
        directory_fd = os.open(path.parent, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(directory_fd)
    except OSError:
        pass
    finally:
        os.close(directory_fd)


def write_text_durable(path: Path, text: str) -> None:
    write_bytes_durable(path, text.encode("utf-8"))
