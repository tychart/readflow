from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Callable

from fastapi import APIRouter, Depends, HTTPException, Query, Request, WebSocket, status
from fastapi.responses import FileResponse
from pydantic import ValidationError
from starlette.background import BackgroundTask
from starlette.datastructures import FormData, UploadFile
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.formparsers import MultiPartException
from starlette.websockets import WebSocketDisconnect

from app.api.deps import current_admin, session_token, user_services
from app.api.library import build_library_router
from app.api.mappers import job_detail_response, job_summaries_response
from app.core.config import RuntimeConfig
from app.core.services import AppServices
from app.core.time import to_iso
from app.core.user_services import UserServices, build_user_services
from app.db.models import User
from app.jobs.models import JobStatus
from app.media.download_formats import (
    DEFAULT_DOWNLOAD_FORMAT,
    DOWNLOAD_FORMATS,
    DownloadFormatName,
)
from app.schemas.api import (
    AdminConfigResponse,
    AdminConfigUpdateRequest,
    AdminQueueResponse,
    AdminStateResponse,
    ChunkReprocessRequest,
    ChunkVersionRequest,
    CreateJobResponse,
    JobDetailResponse,
    JobManifestResponse,
    JobSummaryResponse,
    ModelResponse,
    RenderToEndRequest,
    RuntimeStatusResponse,
    SchedulerStateResponse,
    UpdateVoiceRequest,
    UserSettingsResponse,
    UserSettingsUpdateRequest,
    VoiceResponse,
    VoiceUpdateRequest,
    WsEnvelope,
    chunk_to_response,
    job_to_summary,
)
from app.synthesis.catalog import MODEL_BY_ID, public_models
from app.users.settings import SettingsValidationError
from app.voices.catalog import VoiceNotFoundError, VoiceUnavailableError
from app.voices.service import VoiceConflictError, VoiceValidationError

VOICE_FORM_OVERHEAD_BYTES = 64 * 1024


def _reject_unsupported_model(model_id: str) -> None:
    if model_id in MODEL_BY_ID:
        return
    raise HTTPException(
        status_code=400,
        detail=(f"Unsupported model '{model_id}'. Supported models: {', '.join(MODEL_BY_ID)}"),
    )


# Body schema for /jobs. These endpoints parse the form themselves (see
# `read_job_form`) so the part-size limit can be raised above Starlette's 1 MiB
# default; declaring the shape here keeps /docs useful.
JOB_FORM_REQUEST_BODY: dict[str, object] = {
    "content": {
        "multipart/form-data": {
            "schema": {
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Long-form text to narrate (normalized server-side).",
                    },
                    "title": {"type": "string"},
                    "voice_id": {"type": "string"},
                    "model_id": {"type": "string"},
                    "language": {"type": "string"},
                    "folder_id": {
                        "type": "string",
                        "description": "Parent folder id; omitted means the root library.",
                    },
                    "file": {
                        "type": "string",
                        "format": "binary",
                        "description": "Optional .txt upload used instead of pasted text.",
                    },
                },
            }
        }
    },
    "required": True,
}


def _format_bytes(byte_count: int) -> str:
    """Human-readable size for API error messages (limits are configurable)."""
    if byte_count >= 1024 * 1024:
        return f"{byte_count / 1024 / 1024:.1f} MB"
    return f"{byte_count / 1024:.0f} KB"


def _reject_oversized(byte_count: int, max_source_bytes: int, label: str) -> None:
    if byte_count <= max_source_bytes:
        return
    raise HTTPException(
        status_code=413,
        detail=(
            f"{label} is too large ({_format_bytes(byte_count)}, "
            f"limit is {_format_bytes(max_source_bytes)})"
        ),
    )


def _read_form_text(form: FormData, name: str) -> str | None:
    """Return a non-empty string form field, ignoring missing/blank values."""
    value = form.get(name)
    if not isinstance(value, str) or not value.strip():
        return None
    return value


async def _read_job_form(request: Request, max_source_bytes: int) -> FormData:
    """Parse a job creation form with a raised multipart part limit.

    FastAPI's `Form(...)`/`File(...)` parameters always parse with Starlette's
    1 MiB `max_part_size`, which made a long *paste* fail while an identical
    *.txt upload succeeded. The job endpoint therefore parses its own form.
    `max_part_size` only bounds individual non-file parts; uploads spool to disk
    and are measured against the same limit in `_resolve_job_source_text`.
    """
    try:
        return await request.form(max_part_size=max_source_bytes)
    except MultiPartException as exc:
        # Raised when a parser is driven outside an ASGI scope.
        raise HTTPException(
            status_code=413,
            detail=f"Text is too large (limit is {_format_bytes(max_source_bytes)})",
        ) from exc
    except StarletteHTTPException as exc:
        # Inside an app Starlette turns its own part-size breach into a 400
        # before the route ever sees the exception, which is why a long paste
        # surfaced as "400 Part exceeded maximum size of 1024KB."
        if exc.status_code != 400 or "exceeded maximum size" not in str(exc.detail):
            raise
        raise HTTPException(
            status_code=413,
            detail=f"Text is too large (limit is {_format_bytes(max_source_bytes)})",
        ) from exc


def _read_form_file(form: FormData, name: str) -> UploadFile | None:
    value = form.get(name)
    return value if isinstance(value, UploadFile) else None


def _form_model_ids(form: FormData) -> list[str] | None:
    """Repeated `model_ids` fields. Omitted means "every capable model"."""
    values = [str(value) for value in form.getlist("model_ids") if str(value).strip()]
    return values or None


async def _read_voice_form(request: Request, max_voice_bytes: int) -> tuple[FormData, bytes]:
    """Parse a multipart voice form and return its WAV bytes.

    `Content-Length` is required so an oversized upload is rejected before the
    body is read; the part limit bounds the file itself. Starlette spools uploads
    to disk, so the same check is repeated on the bytes we actually read.
    """
    content_length = request.headers.get("content-length")
    if content_length is None:
        raise HTTPException(
            status_code=411,
            detail="Content-Length is required for voice uploads",
        )
    try:
        body_bytes = int(content_length)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid Content-Length") from exc
    if body_bytes < 0 or body_bytes > max_voice_bytes + VOICE_FORM_OVERHEAD_BYTES:
        raise HTTPException(status_code=413, detail="Reference WAV is too large")
    try:
        form = await request.form(
            max_files=1,
            max_fields=16,
            max_part_size=max_voice_bytes,
        )
    except (MultiPartException, StarletteHTTPException) as exc:
        raise HTTPException(status_code=413, detail="Reference WAV is too large") from exc
    upload = form.get("file")
    if not isinstance(upload, UploadFile):
        raise HTTPException(status_code=400, detail="Provide a reference WAV file")
    wav_bytes = await upload.read(max_voice_bytes + 1)
    await upload.close()
    if len(wav_bytes) > max_voice_bytes:
        raise HTTPException(status_code=413, detail="Reference WAV is too large")
    return form, wav_bytes


async def _resolve_job_source_text(form: FormData, *, max_source_bytes: int) -> tuple[str, str]:
    """Resolve (text, source_kind) from an uploaded .txt or the text field.

    Starlette streams file parts to disk, so an upload can legitimately exceed
    the per-part limit; both paths are measured against `max_source_bytes` here.
    """
    upload = _read_form_file(form, "file")
    if upload is not None:
        if not upload.filename or not upload.filename.endswith(".txt"):
            raise HTTPException(status_code=400, detail="Only .txt uploads are supported")
        raw = await upload.read()
        _reject_oversized(len(raw), max_source_bytes, "Uploaded text")
        try:
            return raw.decode("utf-8"), "txt_file"
        except UnicodeDecodeError as exc:
            raise HTTPException(
                status_code=400, detail=".txt uploads must be UTF-8 encoded"
            ) from exc
    text = _read_form_text(form, "text") or ""
    _reject_oversized(len(text.encode("utf-8")), max_source_bytes, "Text")
    return text, "text"


async def handle_socket_message(user: UserServices, message: str) -> dict[str, object] | None:
    """Apply one client WebSocket message, returning an optional reply.

    Extracted from the endpoint so the message handlers are testable without a
    socket server, and so the endpoint stays a transport loop.
    """
    try:
        data = json.loads(message)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None

    msg_type = data.get("type")
    payload = data.get("payload") or {}
    if not isinstance(payload, dict):
        return None

    if msg_type == "playback_sync":
        job_id = payload.get("job_id", "")
        if job_id:
            try:
                # One command owns a playback report: it folds the position into
                # the job (scheduler buffering) and the heard marks into progress,
                # in one transaction. The HTTP /progress route calls the same one.
                await user.progress.record(
                    str(job_id),
                    position_seconds=float(payload.get("current_time_seconds", 0.0)),
                    is_playing=bool(payload.get("is_playing", True)),
                )
            except KeyError:
                pass  # stale job id, ignore silently
    return None


async def _require_owned(user: UserServices, job_id: str) -> None:
    """404 unless the caller owns the job.

    Media URLs are fetched by the browser's media stack, so they cannot carry a
    CSRF token; the session cookie plus this ownership check is what makes them
    safe. It is a single indexed lookup, not an aggregate load.
    """
    if not await user.jobs.owns(job_id):
        raise HTTPException(status_code=404, detail="Job not found")


def build_router(get_services: Callable[[], AppServices]) -> APIRouter:
    router = APIRouter(prefix="/api")

    async def services() -> AppServices:
        return get_services()

    def admin_config_response(app_services: AppServices) -> AdminConfigResponse:
        runtime = app_services.settings.runtime
        return AdminConfigResponse(
            max_prebuffer_seconds=runtime.max_prebuffer_seconds,
            target_buffer_seconds=runtime.target_buffer_seconds,
            up_next_prebuffer_seconds=runtime.up_next_prebuffer_seconds,
            render_ahead_seconds=runtime.render_ahead_seconds,
            active_listener_timeout_seconds=runtime.active_listener_timeout_seconds,
            plan_ahead_chunks=runtime.plan_ahead_chunks,
            chunk_max_attempts=runtime.chunk_max_attempts,
            synthesis_timeout_seconds=runtime.synthesis_timeout_seconds,
            model_residency_batches=runtime.model_residency_batches,
            voice_residency_batches=runtime.voice_residency_batches,
        )

    def sanitize_download_name(value: str | None) -> str:
        raw = (value or "readflow-job").strip().lower()
        sanitized = re.sub(r"[^a-z0-9]+", "-", raw).strip("-")
        return sanitized[:80] or "readflow-job"

    @router.get("/jobs", response_model=list[JobSummaryResponse])
    async def list_jobs(user: UserServices = Depends(user_services)) -> list[JobSummaryResponse]:
        # Summaries, not aggregates: the list shows status and derived progress,
        # so it must not materialise every chunk (or the source text) per job.
        return await job_summaries_response(user, await user.jobs.summaries())

    @router.post(
        "/jobs",
        response_model=CreateJobResponse,
        openapi_extra={"requestBody": JOB_FORM_REQUEST_BODY},
    )
    async def create_job(
        request: Request,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> CreateJobResponse:
        max_source_bytes = app_services.settings.max_source_bytes
        form = await _read_job_form(request, max_source_bytes)
        payload_text, source_kind = await _resolve_job_source_text(
            form, max_source_bytes=max_source_bytes
        )
        if not payload_text:
            raise HTTPException(status_code=400, detail="Provide text or a .txt upload")
        title = _read_form_text(form, "title")
        voice = _read_form_text(form, "voice_id")
        if voice is None:
            # The account's seeded example (usually Suzy), resolved per user:
            # every voice is owned, so there is no global voice id to fall back
            # to any more.
            try:
                voice = await app_services.voice_catalog.default_voice_id(user.user_id)
            except VoiceUnavailableError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        selected_model = (
            _read_form_text(form, "model_id") or app_services.settings.runtime.default_model_id
        )
        _reject_unsupported_model(selected_model)
        try:
            voice_info = await app_services.voice_catalog.require_compatible(
                user.user_id, selected_model, voice
            )
        except VoiceNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        try:
            job = await user.jobs.create_job(
                source_text=payload_text,
                source_kind=source_kind,
                model_id=selected_model,
                # Store the resolved row id, never the seed-key alias a caller
                # may have used (e.g. `suzy`).
                voice_id=voice_info.id,
                language=_read_form_text(form, "language")
                or app_services.settings.runtime.default_language,
                title=title,
                folder_id=_read_form_text(form, "folder_id"),
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        detail = await job_detail_response(user, job)
        # Streamed job payloads carry the summary only. `source_text` is static
        # per job and is fetched over HTTP, so broadcasting it (megabytes for a
        # book) on every job event would be pure overhead.
        envelope = WsEnvelope(
            type="job_created", payload={"job": job_to_summary(job.summary()).model_dump()}
        )
        app_services.telemetry.record_event("job_created", {"job_id": job.id})
        await app_services.hub.send_to_user(job.user_id, envelope.model_dump())
        return CreateJobResponse(job=detail)

    @router.get("/jobs/{job_id}", response_model=JobDetailResponse)
    async def get_job(
        job_id: str,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobDetailResponse:
        try:
            return await job_detail_response(user, await user.jobs.get_job(job_id))
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @router.get("/jobs/{job_id}/manifest", response_model=JobManifestResponse)
    async def get_manifest(
        job_id: str,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobManifestResponse:
        try:
            job = await user.jobs.get_job(job_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        init_path = app_services.media_store.init_segment_path(user.user_id, job_id)
        return JobManifestResponse(
            mime_type=app_services.settings.chunk_mime_type,
            init_segment_url=f"/api/jobs/{job_id}/chunks/init" if init_path.exists() else None,
            chunks=[
                chunk_to_response(job, chunk)
                for chunk in sorted(job.chunks, key=lambda item: item.index)
            ],
            audio_epoch=job.audio_epoch,
        )

    @router.post("/jobs/{job_id}/chunks/{chunk_index}/reprocess", response_model=JobDetailResponse)
    async def reprocess_chunk(
        job_id: str,
        chunk_index: int,
        request: ChunkReprocessRequest,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobDetailResponse:
        """Reprocess a specific chunk, optionally with new text/voice."""
        try:
            job = await user.jobs.get_job(job_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Job not found") from None

        # Reprocess the *live* take, not the first record for this index: after
        # an earlier reprocess the original text/char range is stale, and using
        # it silently reverted the user's edit.
        chunk = job.active_chunk(chunk_index)
        if chunk is None:
            raise HTTPException(status_code=404, detail="Chunk not found") from None

        # Check retry limit (max 3 total attempts including original = versions 0,1,2,3)
        if job.get_latest_chunk_version(chunk_index) >= 3:
            raise HTTPException(status_code=409, detail="Maximum retry attempts exceeded")

        text = request.new_text if request.new_text is not None else chunk.text
        voice = request.new_voice_id if request.new_voice_id is not None else job.voice_id
        try:
            voice_info = await app_services.voice_catalog.require_compatible(
                user.user_id, job.model_id, voice
            )
        except VoiceNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        # `add_versioned_chunk` also revives a completed/failed job: a reprocess
        # is real work the reader has to be told about.
        job = await user.jobs.add_versioned_chunk(
            job_id,
            text=text,
            char_start=chunk.char_start,
            char_end=chunk.char_end,
            voice_id=voice_info.id,
            parent_index=chunk_index,
        )

        detail = await job_detail_response(user, job)
        await app_services.hub.send_to_user(
            job.user_id,
            WsEnvelope(type="job_updated", payload={"job": detail.model_dump()}).model_dump(),
        )
        return JobDetailResponse(**detail.model_dump())

    @router.post(
        "/jobs/{job_id}/chunks/{chunk_index}/set-active-version",
        response_model=JobDetailResponse,
    )
    async def set_active_chunk_version(
        job_id: str,
        chunk_index: int,
        request: ChunkVersionRequest,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobDetailResponse:
        """Set the active version for a chunk index."""
        try:
            job = await user.jobs.get_job(job_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Job not found") from None

        try:
            job = await user.jobs.set_active_chunk_version(job_id, chunk_index, request.version)
        except KeyError:
            # The manager refuses a version it does not have; that used to be
            # stored as-is and left the reader on the wrong take.
            raise HTTPException(
                status_code=404, detail=f"No version {request.version} for chunk {chunk_index}"
            ) from None

        detail = await job_detail_response(user, job)
        await app_services.hub.send_to_user(
            job.user_id,
            WsEnvelope(type="job_updated", payload={"job": detail.model_dump()}).model_dump(),
        )
        return JobDetailResponse(**detail.model_dump())

    @router.get("/jobs/{job_id}/chunks/init")
    async def get_init_segment(
        job_id: str,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> FileResponse:
        await _require_owned(user, job_id)
        path = app_services.media_store.init_segment_path(user.user_id, job_id)
        if not path.exists():
            raise HTTPException(status_code=404, detail="Init segment not ready")
        return FileResponse(path, media_type=app_services.settings.chunk_mime_type)

    @router.get("/jobs/{job_id}/chunks/{chunk_index}")
    async def get_chunk(
        job_id: str,
        chunk_index: int,
        v: int = Query(default=0, ge=0),
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> FileResponse:
        """Serve one chunk take.

        `v` is the take's version, which `chunk_to_response` embeds in the
        segment URL. It must be honoured: each version has its own file, and
        switching the active take has to serve that take's audio (ignoring the
        parameter served whichever file happened to share the index).
        """
        await _require_owned(user, job_id)
        path = app_services.media_store.segment_path(user.user_id, job_id, chunk_index, v)
        if not path.exists():
            raise HTTPException(status_code=404, detail="Chunk not ready")
        return FileResponse(path, media_type=app_services.settings.chunk_mime_type)

    @router.get("/jobs/{job_id}/chunks/{chunk_index}/peaks")
    async def get_chunk_peaks(
        job_id: str,
        chunk_index: int,
        v: int = Query(default=0, ge=0),
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> FileResponse:
        await _require_owned(user, job_id)
        path = app_services.media_store.peaks_path(user.user_id, job_id, chunk_index, v)
        if not path.exists():
            raise HTTPException(status_code=404, detail="Chunk peaks not ready")
        return FileResponse(path, media_type="application/json")

    @router.get("/jobs/{job_id}/download")
    async def download_job_audio(
        job_id: str,
        download_format: DownloadFormatName = Query(
            default=DEFAULT_DOWNLOAD_FORMAT, alias="format"
        ),
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> FileResponse:
        try:
            job = await user.jobs.get_job(job_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

        chunks = await user.jobs.downloadable_chunks(job)
        if not chunks:
            raise HTTPException(status_code=409, detail="No contiguous rendered audio is ready")
        # Paths come from the store, never from the job: the media root is a
        # deployment detail and the database does not store absolute paths.
        wav_paths = app_services.media_store.download_wav_paths(user.user_id, job_id, chunks)

        export_format = DOWNLOAD_FORMATS[download_format]

        # Concatenating and re-encoding a whole book is seconds of ffmpeg work;
        # keep it off the event loop so the reader and live ticks stay responsive.
        export_path = await asyncio.to_thread(
            app_services.media_store.build_export_file,
            user.user_id,
            job_id,
            wav_paths,
            export_format,
        )
        is_full_export = (
            job.status == JobStatus.COMPLETED and len(chunks) == job.total_chunks_emitted
        )
        filename = sanitize_download_name(job.title)
        if not is_full_export:
            filename = f"{filename}-partial"

        return FileResponse(
            export_path,
            media_type=export_format.media_type,
            filename=f"{filename}.{export_format.extension}",
            background=BackgroundTask(export_path.unlink, missing_ok=True),
        )

    @router.post("/jobs/{job_id}/activate", response_model=JobSummaryResponse)
    async def activate_job(
        job_id: str,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobSummaryResponse:
        try:
            job = await user.jobs.activate_job(job_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        summary = job_to_summary(job.summary())
        await app_services.hub.send_to_user(
            job.user_id,
            WsEnvelope(type="job_updated", payload={"job": summary.model_dump()}).model_dump(),
        )
        return summary

    @router.post("/jobs/{job_id}/pause", response_model=JobSummaryResponse)
    async def pause_job(
        job_id: str,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobSummaryResponse:
        try:
            job = await user.jobs.pause_job(job_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        summary = job_to_summary(job.summary())
        await app_services.hub.send_to_user(
            job.user_id,
            WsEnvelope(type="job_updated", payload={"job": summary.model_dump()}).model_dump(),
        )
        return summary

    @router.post("/jobs/{job_id}/resume", response_model=JobSummaryResponse)
    async def resume_job(
        job_id: str,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobSummaryResponse:
        try:
            job = await user.jobs.resume_job(job_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        summary = job_to_summary(job.summary())
        await app_services.hub.send_to_user(
            job.user_id,
            WsEnvelope(type="job_updated", payload={"job": summary.model_dump()}).model_dump(),
        )
        return summary

    @router.post("/jobs/{job_id}/render-to-end", response_model=JobSummaryResponse)
    async def render_to_end(
        job_id: str,
        request: RenderToEndRequest | None = None,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobSummaryResponse:
        """Lift the scheduler's lookahead cap for one job ("render the rest now").

        Pausing still stops rendering; this only ignores `render_ahead_seconds`.
        """
        try:
            job = await user.jobs.set_render_to_end(
                job_id, True if request is None else request.enabled
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        summary = job_to_summary(job.summary())
        await app_services.hub.send_to_user(
            job.user_id,
            WsEnvelope(type="job_updated", payload={"job": summary.model_dump()}).model_dump(),
        )
        return summary

    @router.post("/jobs/{job_id}/voice", response_model=JobDetailResponse)
    async def update_voice(
        job_id: str,
        request: UpdateVoiceRequest,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> JobDetailResponse:
        """Change the voice for chunks that are still pending.

        With `rerender_written` the whole job is invalidated for a single
        consistent take, which also resets playback (the reader drops its
        buffered stream via the bumped `audio_epoch`).
        """
        try:
            current = await user.jobs.get_job(job_id)
            voice_info = await app_services.voice_catalog.require_compatible(
                user.user_id, current.model_id, request.voice_id
            )
            job = await user.jobs.set_voice(
                job_id, voice_info.id, rerender_written=request.rerender_written
            )
        except (KeyError, VoiceNotFoundError) as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        detail = await job_detail_response(user, job)
        await app_services.hub.send_to_user(
            job.user_id,
            WsEnvelope(type="job_updated", payload={"job": detail.model_dump()}).model_dump(),
        )
        return detail

    @router.delete("/jobs/{job_id}", status_code=204)
    async def delete_job(
        job_id: str,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> None:
        await user.jobs.delete_job(job_id)
        app_services.media_store.remove_job(user.user_id, job_id)
        # The scheduler caches canonical source text per job; a deleted job must
        # not leave its text behind.
        app_services.scheduler.forget_source(job_id)

    @router.get("/models", response_model=list[ModelResponse])
    async def list_models(
        user: UserServices = Depends(user_services),
    ) -> list[ModelResponse]:
        del user
        return [
            ModelResponse(
                id=model.id,
                display_name=model.display_name,
                description=model.description,
                size=model.size,
                precision=model.precision,
                warnings=list(model.warnings),
                is_default=model.is_default,
                supports_voice_cloning=model.supports_voice_cloning,
            )
            for model in public_models()
        ]

    def voice_response(info) -> VoiceResponse:
        return VoiceResponse(
            id=info.id,
            display_name=info.display_name,
            description=info.description,
            reference_text=info.reference_text,
            compatible_model_ids=list(info.compatible_model_ids),
            reference_audio_seconds=info.reference_audio_seconds,
            created_at=to_iso(info.created_at) if info.created_at is not None else None,
        )

    @router.get("/voices", response_model=list[VoiceResponse])
    async def list_voices(
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> list[VoiceResponse]:
        voices = await app_services.voice_catalog.list_for_user(user.user_id)
        return [voice_response(voice) for voice in voices]

    @router.post("/voices", response_model=VoiceResponse, status_code=201)
    async def create_voice(
        request: Request,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> VoiceResponse:
        form, wav_bytes = await _read_voice_form(request, app_services.settings.max_voice_bytes)
        try:
            voice = await user.voices.create(
                display_name=str(form.get("display_name") or ""),
                description=(str(form["description"]) if form.get("description") else None),
                reference_text=str(form.get("reference_text") or ""),
                wav_bytes=wav_bytes,
                model_ids=_form_model_ids(form),
            )
        except VoiceValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except VoiceConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        info = await app_services.voice_catalog.require_for_user(user.user_id, voice.id)
        return voice_response(info)

    @router.patch("/voices/{voice_id}", response_model=VoiceResponse)
    async def edit_voice(
        voice_id: str,
        request: VoiceUpdateRequest,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> VoiceResponse:
        """Update metadata. Audio/transcript replacement is `PUT .../reference`."""
        provided = request.model_fields_set
        try:
            voice = await user.voices.update(
                voice_id,
                display_name=request.display_name if "display_name" in provided else None,
                # An omitted description is "unchanged"; an explicit empty one
                # clears it (the service normalizes "" to None).
                description=((request.description or "") if "description" in provided else None),
                reference_text=request.reference_text if "reference_text" in provided else None,
                model_ids=request.model_ids if "model_ids" in provided else None,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Voice not found") from exc
        except VoiceValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except VoiceConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        info = await app_services.voice_catalog.require_for_user(user.user_id, voice.id)
        return voice_response(info)

    @router.put("/voices/{voice_id}/reference", response_model=VoiceResponse)
    async def replace_voice_reference(
        voice_id: str,
        request: Request,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> VoiceResponse:
        """Replace the reference WAV (and transcript, when provided)."""
        form, wav_bytes = await _read_voice_form(request, app_services.settings.max_voice_bytes)
        transcript = form.get("reference_text")
        try:
            voice = await user.voices.update(
                voice_id,
                reference_text=str(transcript) if transcript else None,
                wav_bytes=wav_bytes,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Voice not found") from exc
        except VoiceValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except VoiceConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        info = await app_services.voice_catalog.require_for_user(user.user_id, voice.id)
        return voice_response(info)

    @router.delete("/voices/{voice_id}", status_code=204)
    async def delete_voice(
        voice_id: str,
        user: UserServices = Depends(user_services),
    ) -> None:
        try:
            await user.voices.delete(voice_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Voice not found") from exc
        except VoiceConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.get("/voices/{voice_id}/reference")
    async def get_voice_reference(
        voice_id: str,
        user: UserServices = Depends(user_services),
    ) -> FileResponse:
        try:
            path = await user.voices.reference_path(voice_id)
        except (KeyError, FileNotFoundError) as exc:
            raise HTTPException(status_code=404, detail="Voice not found") from exc
        return FileResponse(path, media_type="audio/wav", filename=f"{voice_id}.wav")

    async def default_voice_id(app_services: AppServices, user_id: str) -> str | None:
        try:
            return await app_services.voice_catalog.default_voice_id(user_id)
        except VoiceUnavailableError:
            return None

    def settings_response(settings, default_voice: str | None) -> UserSettingsResponse:
        return UserSettingsResponse(
            model_id=settings.model_id,
            voice_id=settings.voice_id,
            default_voice_id=default_voice,
            skip_back_seconds=settings.skip_back_seconds,
            skip_forward_seconds=settings.skip_forward_seconds,
            playback_rate=settings.playback_rate,
            continuous_play=settings.continuous_play,
            motion_mode=settings.motion_mode,
            show_conveyor=settings.show_conveyor,
            show_chunk_jump_buttons=settings.show_chunk_jump_buttons,
            smart_follow=settings.smart_follow,
            conveyor_window_size=settings.conveyor_window_size,
        )

    @router.get("/settings", response_model=UserSettingsResponse)
    async def get_settings(
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> UserSettingsResponse:
        """One account's settings, the reader dialog and settings page alike.

        `null` model/voice mean nothing has been chosen yet, so the create form
        falls back to the scheduler's affinity hint and then the app defaults.
        """
        return settings_response(
            await user.user_settings.get(),
            await default_voice_id(app_services, user.user_id),
        )

    @router.put("/settings", response_model=UserSettingsResponse)
    async def update_settings(
        request: UserSettingsUpdateRequest,
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> UserSettingsResponse:
        """Store the fields that were provided.

        Validation happens before any write, so a payload with one bad field
        changes nothing.
        """
        if request.model_id is not None:
            _reject_unsupported_model(request.model_id)
        voice_id = request.voice_id
        if voice_id is not None:
            try:
                voice_id = (
                    await app_services.voice_catalog.require_for_user(user.user_id, voice_id)
                ).id
            except VoiceNotFoundError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from exc
        try:
            settings = await user.user_settings.update(
                model_id=request.model_id,
                voice_id=voice_id,
                skip_back_seconds=request.skip_back_seconds,
                skip_forward_seconds=request.skip_forward_seconds,
                playback_rate=request.playback_rate,
                continuous_play=request.continuous_play,
                motion_mode=request.motion_mode,
                show_conveyor=request.show_conveyor,
                show_chunk_jump_buttons=request.show_chunk_jump_buttons,
                smart_follow=request.smart_follow,
                conveyor_window_size=request.conveyor_window_size,
            )
        except SettingsValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return settings_response(settings, await default_voice_id(app_services, user.user_id))

    @router.get("/status", response_model=RuntimeStatusResponse)
    async def get_runtime_status(
        app_services: AppServices = Depends(services),
        user: UserServices = Depends(user_services),
    ) -> RuntimeStatusResponse:
        """Authenticated snapshot of the scheduler's current request affinity.

        A private custom voice id is visible only to its owner. Built-in voices
        remain visible to every signed-in user.
        """
        runtime = app_services.settings.runtime
        resident_voice_id = app_services.scheduler.resident_voice_id
        if resident_voice_id is not None:
            try:
                await app_services.voice_catalog.require_for_user(user.user_id, resident_voice_id)
            except VoiceNotFoundError:
                resident_voice_id = None
        return RuntimeStatusResponse(
            resident_model_id=app_services.scheduler.resident_model_id,
            resident_voice_id=resident_voice_id,
            model_state=app_services.model_manager.state,
            model_residency_batches=runtime.model_residency_batches,
            voice_residency_batches=runtime.voice_residency_batches,
        )

    @router.get("/admin/config", response_model=AdminConfigResponse)
    async def get_admin_config(
        app_services: AppServices = Depends(services),
        admin: User = Depends(current_admin),
        user: UserServices = Depends(user_services),
    ) -> AdminConfigResponse:
        return admin_config_response(app_services)

    @router.post("/admin/config", response_model=AdminConfigResponse)
    async def update_admin_config(
        request: AdminConfigUpdateRequest,
        app_services: AppServices = Depends(services),
        admin: User = Depends(current_admin),
        user: UserServices = Depends(user_services),
    ) -> AdminConfigResponse:
        runtime = app_services.settings.runtime
        updates = request.model_dump(exclude_none=True)
        # Validate the *merged* config before touching anything. `setattr` on the
        # live object bypasses pydantic, so without this `plan_ahead_chunks=0`
        # silently stops the planner from ever queueing a chunk. Validating up
        # front also keeps the update atomic.
        try:
            RuntimeConfig.model_validate({**runtime.model_dump(), **updates})
        except ValidationError as exc:
            details = "; ".join(
                f"{'.'.join(str(part) for part in error['loc'])}: {error['msg']}"
                for error in exc.errors()
            )
            raise HTTPException(
                status_code=422, detail=f"Invalid admin config — {details}"
            ) from exc
        for field_name, value in updates.items():
            setattr(runtime, field_name, value)
        config = admin_config_response(app_services)
        await app_services.hub.broadcast_to_admins(
            WsEnvelope(type="admin_config_updated", payload=config.model_dump()).model_dump()
        )
        return config

    @router.get("/admin/queue", response_model=AdminQueueResponse)
    async def get_admin_queue(
        app_services: AppServices = Depends(services),
        admin: User = Depends(current_admin),
    ) -> AdminQueueResponse:
        """Return the live synthesis queue for the admin inspector.

        Ordering, priority bands, and the predicted next request come from the
        scheduler itself, so this view mirrors the real dispatch order. The
        snapshot reads everything it needs up front and then builds the response
        from those locals, so it never awaits a provider call or yields partway
        through building the payload.
        """
        del admin
        return await app_services.scheduler.queue_snapshot()

    @router.get("/admin/state", response_model=AdminStateResponse)
    async def get_admin_state(
        app_services: AppServices = Depends(services),
        admin: User = Depends(current_admin),
    ) -> AdminStateResponse:
        del admin
        config = admin_config_response(app_services)
        # Admin views describe the whole machine, so they read the scheduler's
        # system scope; they still never return chunk or source text.
        scheduler = SchedulerStateResponse(
            queue_depth=await app_services.scheduler_jobs.queue_depth(),
            active_batch=app_services.scheduler.active_batch(
                await app_services.scheduler_jobs.rendering_chunks(),
                await app_services.scheduler_jobs.summaries_all(),
            ),
            **app_services.scheduler.residency_snapshot(),
            **app_services.scheduler.liveness_snapshot(),
        )
        try:
            memory = await asyncio.wait_for(app_services.model_manager.memory_stats(), timeout=2.0)
        except Exception:
            memory = None
        return AdminStateResponse(
            config=config,
            scheduler=scheduler,
            telemetry=app_services.telemetry.snapshot(),
            memory=memory,
            model_last_error=app_services.model_manager.last_error,
        )

    @router.post("/admin/model/reset", response_model=dict[str, str])
    async def reset_model(
        app_services: AppServices = Depends(services),
        admin: User = Depends(current_admin),
    ) -> dict[str, str]:
        del admin
        """Recover from an errored or hung provider without a server restart.

        This is the manual escape hatch for the circuit breaker: when a load or
        synthesis times out, the scheduler stops dispatching until the provider
        is reset. It replaces the provider's worker executor and drops all
        cached model state, then broadcasts the new (unloaded) state.
        """
        await app_services.model_manager.reset_provider()
        await app_services.hub.broadcast_to_admins(
            WsEnvelope(
                type="model_state", payload={"state": app_services.model_manager.state}
            ).model_dump()
        )
        return {"status": "reset"}

    @router.websocket("/ws")
    async def websocket_endpoint(websocket: WebSocket) -> None:
        app_services = get_services()
        # The handshake is authenticated from the session cookie, exactly like an
        # HTTP request. An unauthenticated socket is closed with 1008 (policy
        # violation) before the client can subscribe to anything.
        resolved = await app_services.auth.resolve(session_token(websocket))
        if resolved is None:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return
        user = build_user_services(app_services, resolved.user)
        await app_services.hub.connect(
            websocket, user_id=resolved.user.id, is_admin=resolved.user.is_admin
        )
        try:
            if resolved.user.is_admin:
                await websocket.send_text(
                    json.dumps(
                        WsEnvelope(
                            type="telemetry",
                            payload={"telemetry": app_services.telemetry.snapshot()},
                        ).model_dump()
                    )
                )
            while True:
                try:
                    message = await websocket.receive_text()
                except WebSocketDisconnect:
                    break

                # Plain-text heartbeat
                if message == "ping":
                    await websocket.send_text(json.dumps({"type": "pong", "payload": {}}))
                    continue

                reply = await handle_socket_message(user, message)
                if reply is not None:
                    await websocket.send_text(json.dumps(reply))
        finally:
            await app_services.hub.disconnect(websocket)

    router.include_router(build_library_router(get_services))
    return router
