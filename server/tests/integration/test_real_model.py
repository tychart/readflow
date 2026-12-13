"""Opt-in smoke test against a real audio.cpp deployment."""

import os
from pathlib import Path

import pytest

from app.jobs.models import ChunkRecord
from app.synthesis.catalog import DEFAULT_MODEL_ID
from app.synthesis.provider import AudioCppProvider, validate_wav_bytes
from app.voices.registry import VoicePrompt

pytestmark = [
    pytest.mark.audio_cpp,
    pytest.mark.skipif(
        os.getenv("READFLOW_ENABLE_REAL_MODEL_TESTS") != "1",
        reason="set READFLOW_ENABLE_REAL_MODEL_TESTS=1 to test audio.cpp",
    ),
]


async def test_real_audio_cpp_synthesizes_one_chunk():
    voices_dir = Path(os.getenv("READFLOW_VOICES_DIR", "voices"))
    provider = AudioCppProvider(
        base_url=os.getenv("READFLOW_AUDIO_CPP_URL", "http://127.0.0.1:8083")
    )
    chunk = ChunkRecord(
        job_id="real-smoke",
        index=0,
        text="This is a short Readflow synthesis check.",
        char_start=0,
        char_end=41,
        language="English",
        voice_id="suzy",
        plan_version=1,
    )
    prompt = VoicePrompt(
        voice_id="suzy",
        reference_audio_path=str(voices_dir / "suzy" / "ref.wav"),
        reference_text=(voices_dir / "suzy" / "ref.txt").read_text().strip(),
    )
    try:
        result = (await provider.synthesize_batch(DEFAULT_MODEL_ID, [chunk], [prompt]))[0]
    finally:
        await provider.aclose()

    assert validate_wav_bytes(result.wav_bytes).duration_seconds > 0
