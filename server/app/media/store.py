from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import wave
from collections.abc import Sequence
from pathlib import Path

from app.core.config import Settings
from app.jobs.models import ChunkRecord
from app.media.download_formats import DownloadFormat
from app.media.mp4 import split_fragmented_mp4
from app.media.peaks import compute_peaks

# Wall-clock ceilings for the ffmpeg subprocesses. They are not performance
# limits — encoding a 12s chunk takes ~0.1s and a book-sized export a few
# minutes — they exist so a wedged process cannot block the scheduler forever.
# `package_wav_chunk` runs on a thread the scheduling tick awaits, so a hung
# ffmpeg froze rendering with nothing logged and no way to recover.
CHUNK_ENCODE_TIMEOUT_SECONDS = 120
EXPORT_TIMEOUT_SECONDS = 1800


class MediaDirNotConfiguredError(RuntimeError):
    """`READFLOW_MEDIA_DIR` is missing, so rendered audio has nowhere safe to go.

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

Rendered audio must live on a path that survives a restart. It is never
derived from the process's temp directory: a container's /tmp disappears when
it is recreated, and startup reconciliation would then requeue (and re-render)
every chunk of every job.

Set it to a bind mount or a named volume, for example:
  READFLOW_MEDIA_DIR=/rendered-audio        (compose / quadlet volume)
  READFLOW_MEDIA_DIR=/srv/readflow/media    (native install, on a real disk)

Anything under /tmp is wrong even when it works: a tmpfs /tmp is wiped at
reboot, so every rendered chunk silently disappears and reconciliation has to
render it all again.
"""


class MediaStore:
    """Owns every rendered-audio path and every byte written to them.

    The filesystem layout is a private detail of this class: nothing outside it
    stores or constructs a path. That is what makes the media root relocatable
    (dev temp dir, compose volume, quadlet volume) without the database
    disagreeing about where a chunk's audio went.
    """

    def __init__(self, settings: Settings) -> None:
        media_dir = (settings.media_dir or "").strip()
        if not media_dir:
            raise MediaDirNotConfiguredError(MEDIA_DIR_HELP)
        self._root = Path(media_dir) / "jobs"
        try:
            self._root.mkdir(parents=True, exist_ok=True)
            # Create and remove one file: a root that can be created but not
            # written (a root-owned volume) otherwise fails on every chunk. The
            # name is per-process so two starts cannot race on it.
            probe = self._root / f".write-probe-{os.getpid()}"
            probe.write_bytes(b"")
            probe.unlink(missing_ok=True)
        except OSError as exc:
            raise MediaDirNotWritableError(
                f"The media root '{self._root}' cannot be prepared for writing: {exc}\n"
                "Rendered audio lives there, so the server cannot run. Fix the "
                "ownership of the bind mount or volume (the api image runs as UID "
                "10001), or point READFLOW_MEDIA_DIR at a writable path."
            ) from exc

    def _chunk_dir(self, job_id: str) -> Path:
        """Path of a job's chunk directory without creating it.

        Read paths (manifest, segment, peaks) must not mkdir: every manifest
        request used to create directories under /tmp just to look at them.
        """
        return self._root / job_id / "chunks"

    def job_dir(self, job_id: str) -> Path:
        """Chunk directory, created if needed (write paths only)."""
        path = self._chunk_dir(job_id)
        path.mkdir(parents=True, exist_ok=True)
        return path

    @staticmethod
    def _chunk_stem(chunk_index: int, version: int) -> str:
        """Filename stem shared by a chunk's segment, peaks and WAV files."""
        suffix = f"_v{version}" if version > 0 else ""
        return f"{chunk_index:05d}{suffix}"

    def init_segment_path(self, job_id: str) -> Path:
        return self._chunk_dir(job_id) / "init.mp4"

    def segment_path(self, job_id: str, chunk_index: int, version: int = 0) -> Path:
        return self._chunk_dir(job_id) / f"{self._chunk_stem(chunk_index, version)}.m4s"

    def peaks_path(self, job_id: str, chunk_index: int, version: int = 0) -> Path:
        return self._chunk_dir(job_id) / f"{self._chunk_stem(chunk_index, version)}.peaks.json"

    def wav_path(self, job_id: str, chunk_index: int, version: int = 0) -> Path:
        return self._chunk_dir(job_id) / f"{self._chunk_stem(chunk_index, version)}.wav"

    def census(self) -> tuple[int, int]:
        """`(job directories, media segments)` under this root.

        Logged at startup, and the one line that makes a wrong media root
        obvious: the install that rendered a library reports its jobs and
        segments, a process pointed somewhere else reports zeros — before
        reconciliation has decided anything.
        """
        jobs = 0
        segments = 0
        for job_dir in self._root.iterdir():
            if not job_dir.is_dir():
                continue
            jobs += 1
            segments += sum(1 for path in (job_dir / "chunks").glob("*.m4s"))
        return jobs, segments

    def chunk_files_exist(self, job_id: str, chunk: ChunkRecord) -> bool:
        """True when a written take's audio is on disk and actually playable.

        Startup reconciliation uses this: a `WRITTEN` chunk whose audio vanished
        (media volume recreated, directory cleaned, root moved) describes audio
        that cannot be served, so it has to be rendered again.

        The **init segment is required too**. A media segment cannot be appended
        to a `MediaSource` without the job's codec initialisation, so a job whose
        `init.mp4` went missing has no playable audio even though every `.m4s`
        is present.

        Both files are written through `_write_durable`, so a file that exists is
        complete; a zero-length one can only be a leftover from something else
        touching the directory.
        """
        return self._has_content(
            self.segment_path(job_id, chunk.index, chunk.version)
        ) and self._has_content(self.init_segment_path(job_id))

    def download_wav_paths(self, job_id: str, chunks: Sequence[ChunkRecord]) -> list[str]:
        """WAV paths for an export, in the order the chunks are given."""
        return [str(self.wav_path(job_id, chunk.index, chunk.version)) for chunk in chunks]

    @staticmethod
    def _has_content(path: Path) -> bool:
        try:
            return path.stat().st_size > 0
        except OSError:
            return False

    def package_wav_chunk(
        self, job_id: str, chunk_index: int, wav_bytes: bytes, version: int = 0
    ) -> float:
        """Store one rendered chunk as a WAV, waveform peaks and an MSE segment.

        Returns the packaged audio's duration. It deliberately returns nothing
        else: the paths are this class's business (`segment_path`, `wav_path`,
        `peaks_path` derive them), and the database records that a take is
        written rather than where its files happen to live.
        """
        job_dir = self.job_dir(job_id)
        wav_path = self.wav_path(job_id, chunk_index, version)
        mp4_path = job_dir / f"{self._chunk_stem(chunk_index, version)}.mp4"
        self._write_durable(wav_path, wav_bytes)
        peaks_path = self.peaks_path(job_id, chunk_index, version)
        peaks = compute_peaks(wav_bytes)
        self._write_durable(
            peaks_path,
            json.dumps({"bins": len(peaks), "peaks": peaks}, separators=(",", ":")).encode(),
        )
        self._run_ffmpeg(wav_path, mp4_path)
        segments = split_fragmented_mp4(mp4_path.read_bytes())
        # The init segment belongs to the job, is identical for every chunk and
        # is written once. Rewriting it would be harmless, but skipping the
        # write keeps a reprocessed chunk from touching a file other chunks use.
        if not self._has_content(self.init_segment_path(job_id)):
            self._write_durable(self.init_segment_path(job_id), segments.init_segment)
        segment_path = self.segment_path(job_id, chunk_index, version)
        self._write_durable(segment_path, segments.media_segment)
        duration = self._wav_duration_seconds(wav_path)
        mp4_path.unlink(missing_ok=True)
        return duration

    def build_export_file(
        self, job_id: str, wav_paths: list[str], download_format: DownloadFormat
    ) -> Path:
        """Concatenate the job's WAVs and re-encode them into one file."""
        if not wav_paths:
            raise ValueError("At least one WAV path is required to build an export")

        job_dir = self.job_dir(job_id)
        with tempfile.NamedTemporaryFile(
            mode="w",
            suffix=".txt",
            prefix="export-",
            dir=job_dir,
            delete=False,
        ) as concat_file:
            concat_path = Path(concat_file.name)
            for wav_path in wav_paths:
                concat_file.write(f"file '{self._escape_concat_path(wav_path)}'\n")

        with tempfile.NamedTemporaryFile(
            suffix=f".{download_format.extension}",
            prefix="export-",
            dir=job_dir,
            delete=False,
        ) as export_file:
            export_path = Path(export_file.name)

        try:
            self._run_export_ffmpeg(concat_path, export_path, download_format)
            return export_path
        finally:
            concat_path.unlink(missing_ok=True)

    def remove_job(self, job_id: str) -> None:
        shutil.rmtree(self._root / job_id, ignore_errors=True)

    def _write_durable(self, path: Path, data: bytes) -> None:
        """Write `data` so `path` is either absent or complete, never partial.

        A plain `write_bytes` truncates and then writes: a process that dies (or
        loses power) halfway leaves a short file that exists. Reconciliation
        only asks whether a written take's audio is on disk, so a partial take
        would be accepted and served as truncated audio forever. Writing to a
        temp file in the same directory, flushing it to the platter (fsync) and
        renaming it (atomic within a filesystem) removes that state entirely.
        """
        path.parent.mkdir(parents=True, exist_ok=True)
        handle, temp_name = tempfile.mkstemp(
            dir=path.parent, prefix=f".{path.name}.", suffix=".tmp"
        )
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
        # Durability of the rename itself, not just the bytes: without this the
        # file can be missing after a power loss even though its contents were
        # flushed. Supported on every Linux filesystem in use; ignored elsewhere.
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

    def _wav_duration_seconds(self, wav_path: Path) -> float:
        with wave.open(str(wav_path), "rb") as handle:
            return handle.getnframes() / float(handle.getframerate())

    def _run_ffmpeg(self, wav_path: Path, mp4_path: Path) -> None:
        """Encode one chunk's WAV into fragmented MP4.

        The timeout is not a performance limit (a 12s chunk encodes in about
        0.1s): it exists so a wedged ffmpeg cannot block the scheduling tick
        forever. The packager runs on a thread the scheduler awaits, so a
        process that never exits froze the whole loop with nothing logged.
        """
        command = [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(wav_path),
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof+separate_moof",
            str(mp4_path),
        ]
        try:
            subprocess.run(command, check=True, timeout=CHUNK_ENCODE_TIMEOUT_SECONDS)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            # A killed encode leaves a truncated file behind; `-y` hides it on
            # the retry, but it should not linger in the job directory.
            mp4_path.unlink(missing_ok=True)
            raise

    def _run_export_ffmpeg(
        self, concat_path: Path, output_path: Path, download_format: DownloadFormat
    ) -> None:
        command = [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(concat_path),
            "-vn",
            *download_format.codec_args,
            str(output_path),
        ]
        try:
            subprocess.run(command, check=True, timeout=EXPORT_TIMEOUT_SECONDS)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            output_path.unlink(missing_ok=True)
            raise

    def _escape_concat_path(self, path: str) -> str:
        normalized = os.fspath(path)
        return normalized.replace("'", r"'\''")
