import io
import json
import struct
import wave
from pathlib import Path

import pytest

from app.core.config import Settings
from app.jobs.models import ChunkRecord, ChunkStatus
from app.media.download_formats import DEFAULT_DOWNLOAD_FORMAT, DOWNLOAD_FORMATS
from app.media.durable import write_bytes_durable
from app.media.store import (
    MEDIA_DIR_HELP,
    MediaDirNotConfiguredError,
    MediaDirNotWritableError,
    MediaStore,
)


@pytest.fixture
def media_dir(tmp_path: Path) -> Path:
    return tmp_path / "media"


@pytest.fixture
def settings(monkeypatch: pytest.MonkeyPatch, media_dir: Path) -> Settings:
    monkeypatch.setenv("READFLOW_MEDIA_DIR", str(media_dir))
    return Settings()


def _build_wav_bytes(duration_frames: int = 2400, sample_rate: int = 24_000) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(struct.pack(f"<{duration_frames}h", *([8000] * duration_frames)))
    return buffer.getvalue()


def test_the_media_root_is_required(monkeypatch: pytest.MonkeyPatch) -> None:
    """No temp-dir fallback: a missing setting must fail loudly at startup.

    The fallback used to be the system temp dir, a tmpfs on most distributions.
    A reboot then deleted every rendered chunk while the database still called
    them `WRITTEN`, so startup reconciliation re-rendered the whole library.
    """
    monkeypatch.delenv("READFLOW_MEDIA_DIR", raising=False)
    with pytest.raises(MediaDirNotConfiguredError) as excinfo:
        MediaStore(Settings())
    assert str(excinfo.value) == MEDIA_DIR_HELP
    assert "READFLOW_MEDIA_DIR" in str(excinfo.value)


def test_an_unwritable_media_root_fails_at_startup(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A read-only volume must be one clear error, not a failure per chunk."""
    root = tmp_path / "media"
    root.mkdir()
    root.chmod(0o500)
    try:
        with pytest.raises(MediaDirNotWritableError) as excinfo:
            MediaStore(Settings(media_dir=str(root)))
    finally:
        root.chmod(0o700)
    assert str(root / "users") in str(excinfo.value)
    assert "10001" in str(excinfo.value)


def test_a_write_is_renamed_into_place_so_a_half_file_never_exists(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The target path only ever holds a complete file.

    `write_bytes` truncated and then wrote, so a process that died mid-write
    left a short file that `chunk_files_exist` accepted and the reader was
    served as truncated audio, forever. The write goes to a temp file in the
    same directory and is renamed, so a failure leaves the previous file (or no
    file) and no debris.
    """
    store = MediaStore(settings)
    target = store.wav_path("local", "job-1", 0)
    write_bytes_durable(target, b"first take")

    def refuse(source, destination):
        raise OSError("disk went away")

    monkeypatch.setattr("app.media.durable.os.replace", refuse)
    with pytest.raises(OSError):
        write_bytes_durable(target, b"second take")

    assert target.read_bytes() == b"first take"
    assert [path.name for path in store.job_dir("local", "job-1").iterdir()] == [target.name]


def test_a_written_take_needs_its_segment_and_the_job_init(settings: Settings) -> None:
    """Audio counts as present only if it is actually playable.

    A media segment cannot be appended to a `MediaSource` without the job's
    init segment, so a job whose `init.mp4` vanished has no playable audio even
    with every `.m4s` on disk.
    """
    store = MediaStore(settings)
    chunk = ChunkRecord(
        job_id="job-1",
        index=0,
        text="hello",
        voice_id="suzy",
        plan_version=1,
        char_start=0,
        char_end=5,
        status=ChunkStatus.WRITTEN,
    )
    assert store.chunk_files_exist("local", "job-1", chunk) is False

    store.package_wav_chunk("local", "job-1", 0, _build_wav_bytes())
    assert store.chunk_files_exist("local", "job-1", chunk) is True

    # A zero-length file is not audio either.
    store.segment_path("local", "job-1", 0).write_bytes(b"")
    assert store.chunk_files_exist("local", "job-1", chunk) is False
    store.segment_path("local", "job-1", 0).write_bytes(b"complete enough")
    assert store.chunk_files_exist("local", "job-1", chunk) is True

    store.init_segment_path("local", "job-1").unlink()
    assert store.chunk_files_exist("local", "job-1", chunk) is False


def test_package_wav_chunk_writes_peaks_file(settings: Settings) -> None:
    store = MediaStore(settings)
    try:
        duration_seconds = store.package_wav_chunk("local", "job-1", 0, _build_wav_bytes())
        peaks_path = store.peaks_path("local", "job-1", 0)
        assert duration_seconds > 0
        assert store.segment_path("local", "job-1", 0).stat().st_size > 0
        assert store.wav_path("local", "job-1", 0).read_bytes() == _build_wav_bytes()
        assert peaks_path.exists()
        payload = json.loads(peaks_path.read_text())
        assert payload["bins"] == len(payload["peaks"]) > 0
        assert all(0.0 <= peak <= 1.0 for peak in payload["peaks"])
        assert max(payload["peaks"]) == 0.95
    finally:
        store.remove_job("local", "job-1")


def test_peaks_path_mirrors_segment_versioning(settings: Settings) -> None:
    store = MediaStore(settings)
    try:
        base = store.peaks_path("local", "job-1", 2)
        versioned = store.peaks_path("local", "job-1", 2, version=1)
        assert base.name == "00002.peaks.json"
        assert versioned.name == "00002_v1.peaks.json"
    finally:
        store.remove_job("local", "job-1")


def test_remove_job_cleans_peaks_file(settings: Settings) -> None:
    store = MediaStore(settings)
    store.package_wav_chunk("local", "job-1", 0, _build_wav_bytes())
    assert store.peaks_path("local", "job-1", 0).exists()
    store.remove_job("local", "job-1")
    assert not store.peaks_path("local", "job-1", 0).exists()


def test_a_wedged_ffmpeg_times_out_instead_of_freezing_the_scheduler(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A process that never exits must fail the chunk, not hang the tick.

    `package_wav_chunk` runs on a thread the scheduling loop awaits, so a hung
    ffmpeg froze rendering permanently with nothing logged.
    """
    import subprocess

    from app.media.store import CHUNK_ENCODE_TIMEOUT_SECONDS

    calls: list[dict[str, object]] = []

    def wedged(command, **kwargs):
        calls.append(kwargs)
        raise subprocess.TimeoutExpired(command, 1.0)

    monkeypatch.setattr("app.media.store.subprocess.run", wedged)
    store = MediaStore(settings)
    try:
        with pytest.raises(subprocess.TimeoutExpired):
            store.package_wav_chunk("local", "job-timeout", 0, _build_wav_bytes())
        assert calls[0]["timeout"] == CHUNK_ENCODE_TIMEOUT_SECONDS
        # The truncated encode must not be left behind as if it were real.
        assert not list(store.job_dir("local", "job-timeout").glob("*.mp4"))
    finally:
        store.remove_job("local", "job-timeout")


def test_each_take_gets_its_own_files(settings: Settings) -> None:
    """A reprocessed take must not overwrite the take it replaces.

    The worker used to package every take under the versionless filename, so
    `version` was decorative: switching back to the old take served the new
    audio, and the version in the segment URL selected nothing.
    """
    store = MediaStore(settings)
    try:
        store.package_wav_chunk("local", "job-1", 0, _build_wav_bytes())
        first_wav = store.wav_path("local", "job-1", 0).read_bytes()

        store.package_wav_chunk("local", "job-1", 0, _build_wav_bytes(4800), version=1)

        assert store.wav_path("local", "job-1", 0, version=1).name == "00000_v1.wav"
        assert store.segment_path("local", "job-1", 0, version=1).name == "00000_v1.m4s"
        assert store.peaks_path("local", "job-1", 0, version=1).name == "00000_v1.peaks.json"
        # The superseded take is untouched and still served under version 0.
        assert store.wav_path("local", "job-1", 0).read_bytes() == first_wav
        assert store.peaks_path("local", "job-1", 0).exists()
        assert store.peaks_path("local", "job-1", 0, version=1).exists()
    finally:
        store.remove_job("local", "job-1")


def test_download_formats_declare_one_consistent_encoding_each() -> None:
    """The export table is the only source of extension, mime type and args.

    A mismatch here is what would make a download arrive with the wrong
    filename or content type, so the table has to stay internally consistent.
    """
    for name, download_format in DOWNLOAD_FORMATS.items():
        assert download_format.extension == name
        assert download_format.media_type.startswith("audio/")
        assert download_format.codec_args[0] == "-c:a"
        assert len(download_format.codec_args) > 1
    assert DEFAULT_DOWNLOAD_FORMAT in DOWNLOAD_FORMATS


def test_flac_downloads_use_maximum_compression() -> None:
    """The user asked for the best FLAC ratio (level 12) over encode speed."""
    args = DOWNLOAD_FORMATS["flac"].codec_args
    assert args[args.index("-compression_level") + 1] == "12"


def test_the_census_counts_users_jobs_and_segments(tmp_path: Path) -> None:
    """The startup line that makes a wrong media root obvious.

    A process pointed at an empty volume must report zero jobs and zero
    segments, so "the library lost its audio" can be read from the log instead
    of believed.
    """
    store = MediaStore(Settings(media_dir=str(tmp_path / "media")))
    assert store.census() == (0, 0, 0)

    for job_id, indexes in {"job-a": (0, 1, 2), "job-b": (0,)}.items():
        store.init_segment_path("local", job_id).parent.mkdir(parents=True, exist_ok=True)
        store.init_segment_path("local", job_id).write_bytes(b"init")
        for index in indexes:
            store.segment_path("local", job_id, index, 0).write_bytes(b"segment")
    # A WAV and its peaks are not media segments; only what the player appends
    # counts.
    store.wav_path("local", "job-a", 0, 0).write_bytes(b"wav")

    assert store.census() == (1, 2, 4)
