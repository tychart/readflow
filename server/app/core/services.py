from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from app.auth.service import AuthService
from app.auth.throttle import LoginThrottle
from app.chunking.planner import ChunkPlanner
from app.core.config import Settings
from app.core.hub import WebSocketHub
from app.db.memory import MemoryDatabase
from app.db.postgres import PostgresDatabase
from app.db.protocols import Database
from app.jobs.manager import JobManager
from app.media.data_root import DataRoot
from app.media.store import MediaStore
from app.scheduler.service import SchedulerService
from app.scheduler.source_cache import SourceTextCache
from app.synthesis.model_manager import ModelManager
from app.synthesis.provider import AudioCppProvider, FakeSynthesisProvider, SynthesisProvider
from app.synthesis.worker import SynthesisWorker
from app.telemetry.service import TelemetryService
from app.voices.catalog import VoiceCatalog
from app.voices.seeding import VoiceSeeder
from app.voices.store import VoiceStore
from app.voices.templates import VoiceTemplates


@dataclass(slots=True)
class AppServices:
    """The process-wide, system-scoped service graph.

    There is deliberately no `job_manager`/`library`/`progress` here: those are
    per-user scopes, built per request by `app.core.user_services`. What lives
    here is what one process owns — the database, scheduler, provider adapter,
    files and event hub — plus `scheduler_jobs` and `auth`, which are
    system-scoped by nature.
    """

    settings: Settings
    # Storage seam. Services depend on the protocol, never on the in-memory
    # implementation, so a SQL adapter is a one-line construction change here.
    database: Database
    auth: AuthService
    # The scheduler's job manager: `user_id=None` means "every user's jobs".
    scheduler_jobs: JobManager
    planner: ChunkPlanner
    media_store: MediaStore
    telemetry: TelemetryService
    voice_templates: VoiceTemplates
    voice_catalog: VoiceCatalog
    voice_seeder: VoiceSeeder
    voice_store: VoiceStore
    provider: SynthesisProvider
    model_manager: ModelManager
    worker: SynthesisWorker
    scheduler: SchedulerService
    hub: WebSocketHub


async def build_services(
    settings: Settings, base_dir: Path, *, database: Database | None = None
) -> AppServices:
    """Construct the whole service graph once per process.

    `database` is injectable so a test (or the diagnostics probe) can wrap the
    adapter in a counter, and so the Postgres adapter can be selected without
    touching every constructor.
    """
    if database is None:
        # One setting decides the adapter: a URL means Postgres, no URL means
        # in-memory (tests, `dev.sh --memory`).
        database = (
            PostgresDatabase(settings.database_url) if settings.database_url else MemoryDatabase()
        )
    # System scope: one machine-wide scheduler serves every user's jobs.
    # Per-user scopes are built per request (app.core.user_services).
    scheduler_jobs = JobManager(database, user_id=None)
    auth = AuthService(
        database,
        settings,
        LoginThrottle(
            failures_before_lockout=settings.login_throttle_failures,
            window_seconds=settings.login_throttle_window_seconds,
        ),
    )
    planner = ChunkPlanner(settings.runtime)
    # One data root for every durable byte: rendered audio and reference voices
    # both live under `users/<user-id>/`.
    data_root = DataRoot(settings)
    media_store = MediaStore(settings, data_root=data_root)
    telemetry = TelemetryService(settings.runtime.recent_events_limit)
    voice_templates = VoiceTemplates(settings, base_dir)
    # A typo'd default voice would otherwise only surface when some account's
    # first job is created.
    voice_templates.get_template(settings.runtime.default_voice_id)
    voice_store = VoiceStore(settings, data_root=data_root)
    voice_catalog = VoiceCatalog(database, voice_store, settings)
    voice_seeder = VoiceSeeder(database, voice_store, voice_templates)
    provider: SynthesisProvider
    if settings.tts_provider == "fake":
        provider = FakeSynthesisProvider()
    else:
        provider = AudioCppProvider(
            base_url=settings.audio_cpp_url,
            estimated_chars_per_second=settings.runtime.estimated_chars_per_second,
            synthesis_token_headroom=settings.runtime.synthesis_token_headroom,
            reference_max_bytes=settings.audio_cpp_reference_max_bytes,
            max_response_bytes=settings.audio_cpp_max_response_bytes,
        )
    provider.validate_environment()
    hub = WebSocketHub()
    model_manager = ModelManager(provider, telemetry)
    worker = SynthesisWorker(
        config=settings.runtime,
        provider=provider,
        model_manager=model_manager,
        media_store=media_store,
        voice_catalog=voice_catalog,
        telemetry=telemetry,
        hub=hub,
    )
    scheduler = SchedulerService(
        config=settings.runtime,
        chunk_mime_type=settings.chunk_mime_type,
        job_manager=scheduler_jobs,
        planner=planner,
        worker=worker,
        model_manager=model_manager,
        telemetry=telemetry,
        hub=hub,
        source_cache=SourceTextCache(settings.source_cache_chars),
    )
    return AppServices(
        settings=settings,
        database=database,
        auth=auth,
        scheduler_jobs=scheduler_jobs,
        planner=planner,
        media_store=media_store,
        telemetry=telemetry,
        voice_templates=voice_templates,
        voice_catalog=voice_catalog,
        voice_seeder=voice_seeder,
        voice_store=voice_store,
        provider=provider,
        model_manager=model_manager,
        worker=worker,
        scheduler=scheduler,
        hub=hub,
    )
