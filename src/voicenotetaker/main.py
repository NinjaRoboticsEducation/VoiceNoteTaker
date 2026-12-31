"""FastAPI REST, WebSocket, and static frontend server on 127.0.0.1:8810."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import time
import uuid
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

import httpx
import uvicorn
from fastapi import (
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import __version__, config
from .agents.polishing_workflow import PolishingWorkflowService
from .agents.wiki_agent import WikiAgentService
from .audio.clips import save_uploaded_clip
from .models.downloader import ModelDownloadManager
from .models.router import (
    ContextLengthExceededError,
    HybridModelRouter,
    LocalNetworkViolationError,
    RouteDecision,
)
from .models.server_manager import LocalServerManager
from .teleprompter.engine import GeminiLiveSession, TeleprompterEngine
from .teleprompter.matcher import (
    ForgivingTeleprompterMatcher,
    TeleprompterCue,
    TrackingMode,
    parse_script_segments,
)
from .templates_store import (
    create_template,
    delete_template,
    list_templates,
    update_template,
)
from .wiki.service import NoteAlreadyIngestedError, NoteConflictError, PersonalWikiService
from .wiki.summaries import generate_note_summary

if not logging.getLogger().handlers:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

logger = logging.getLogger("voicenotetaker.main")


class SettingsPatchRequest(BaseModel):
    onboarding_completed: bool | None = None
    ui_language: str | None = None
    speaking_language: str | None = None
    ai_mode: str | None = None
    low_memory_saver: bool | None = None
    use_shared_echolearning_models: bool | None = None
    local_llm_tier: str | None = None
    gemini_plan_tier: str | None = None
    auto_fallback_to_local: bool | None = None
    task_routing: dict[str, dict[str, str]] | None = None


class GeminiKeySaveRequest(BaseModel):
    api_key: str = Field(min_length=1)


class GeminiKeyTestRequest(BaseModel):
    api_key: str | None = None


class ModelDownloadRequest(BaseModel):
    model_ids: list[str] = Field(default_factory=lambda: [config.DEFAULT_LOCAL_LLM_ID])
    include_whisper_tiny: bool = True
    include_sensevoice: bool = True
    reuse_echolearning: bool = False


class StartServersRequest(BaseModel):
    model_id: str | None = None
    reuse_echolearning: bool | None = None


class CreateDraftRequest(BaseModel):
    speaking_language: str = "en"
    title: str = ""


class UpdateDraftRequest(BaseModel):
    title: str | None = None
    speaking_language: str | None = None
    stage1_cleaned_draft: str | None = None
    stage2_structured_script: str | None = None
    template_id: str | None = None
    custom_outline: str | None = None
    tags: list[str] | None = None
    summary: str | None = None


class ReorderClipsRequest(BaseModel):
    clip_ids: list[str]


class UpdateClipRequest(BaseModel):
    live_transcript: str


class RefineDraftRequest(BaseModel):
    speaking_language: str | None = None
    provider_override: str | None = None
    transcription_source: str = "high_accuracy"


class StructureDraftRequest(BaseModel):
    cleaned_draft: str
    template_id: str = "default_hook_middle_end"
    custom_outline: str = ""
    provider_override: str | None = None


class FinalizeDraftRequest(BaseModel):
    title: str
    final_script: str
    template_used: str | None = None
    tags: list[str] | None = None
    summary: str | None = None


class AskWikiRequest(BaseModel):
    prompt: str
    mode: str = "qa"
    note_ids: list[str] | None = None


class SaveRemixNoteRequest(BaseModel):
    title: str
    content: str
    language: str = "en"
    tags: list[str] | None = None
    source_note_ids: list[str] | None = None


class TeleprompterPrepareRequest(BaseModel):
    text: str
    language: str = "en"
    source_id: str | None = None


class TemplateUpsertRequest(BaseModel):
    name: str
    description: str = ""
    sections: list[str] = Field(default_factory=list)


class SystemShutdownRequest(BaseModel):
    confirm: bool = False


class NoteSummaryRequest(BaseModel):
    provider_override: str | None = None


class NoteUpdateRequest(BaseModel):
    title: str | None = None
    tags: list[str] | None = None
    final_transcript: str | None = None
    expected_sha256: str | None = None


def _sse(event_name: str, payload: dict[str, Any]) -> str:
    body = {"event": event_name, **payload}
    return f"event: {event_name}\ndata: {json.dumps(body, ensure_ascii=False)}\n\n"


async def _stream_workflow_step(
    *,
    initial_stage: str,
    initial_message: str,
    runner_coro_factory: Callable[[Callable[[dict[str, Any]], Awaitable[None]]], Awaitable[dict[str, Any]]],
    text_field: str,
    idle_timeout_seconds: float | None = None,
    max_duration_seconds: float = 3600.0,
) -> AsyncGenerator[str, None]:
    """Runs a resumable ADK workflow step with activity-based idle timeout and live SSE events."""
    effective_idle_timeout = (
        float(idle_timeout_seconds)
        if idle_timeout_seconds is not None
        else float(os.getenv("VOICENOTE_STREAM_IDLE_TIMEOUT_SEC", "600.0"))
    )
    queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    started_at = time.monotonic()
    last_activity_at = started_at
    current_stage = initial_stage
    current_message = initial_message
    current_pct = 5
    streamed_any_token = False
    result_holder: dict[str, Any] = {}
    error_holder: dict[str, BaseException] = {}

    async def _on_progress(payload: dict[str, Any]) -> None:
        evt_type = str(payload.get("event") or "")
        if evt_type == "notice":
            await queue.put({"_kind": "notice", **payload})
        elif evt_type == "token":
            await queue.put({"_kind": "token", **payload})
        else:
            await queue.put({"_kind": "progress", **payload})

    async def _run() -> None:
        try:
            result_holder["draft"] = await runner_coro_factory(_on_progress)
        except BaseException as exc:  # noqa: BLE001
            error_holder["error"] = exc
        finally:
            await queue.put({"_kind": "done"})

    task = asyncio.create_task(_run())
    yield _sse(
        "progress",
        {
            "stage": current_stage,
            "pct": current_pct,
            "message": current_message,
            "elapsed_seconds": 0,
        },
    )

    try:
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), timeout=2.0)
            except TimeoutError:
                now = time.monotonic()
                elapsed_float = now - started_at
                idle_float = now - last_activity_at
                if idle_float >= effective_idle_timeout:
                    if not task.done():
                        task.cancel()
                    yield _sse(
                        "error",
                        {
                            "detail": (
                                f"AI processing stalled with no progress for {int(effective_idle_timeout)}s. "
                                "Completed chunks are cached — please retry or switch AI mode."
                            )
                        },
                    )
                    return
                if elapsed_float >= max_duration_seconds:
                    if not task.done():
                        task.cancel()
                    yield _sse(
                        "error",
                        {
                            "detail": (
                                f"AI processing reached the safety limit of {int(max_duration_seconds)}s. "
                                "Completed chunks are cached — please retry to resume."
                            )
                        },
                    )
                    return
                elapsed = int(elapsed_float)
                if current_pct < 92:
                    current_pct = min(92, current_pct + 1)
                yield _sse(
                    "progress",
                    {
                        "stage": current_stage,
                        "pct": current_pct,
                        "message": current_message,
                        "elapsed_seconds": elapsed,
                    },
                )
                continue

            kind = item.pop("_kind", "")
            if kind == "notice":
                last_activity_at = time.monotonic()
                item.pop("event", None)
                yield _sse("notice", item)
            elif kind == "token":
                last_activity_at = time.monotonic()
                streamed_any_token = True
                yield _sse("token", {"text": str(item.get("text") or "")})
            elif kind == "progress":
                last_activity_at = time.monotonic()
                current_stage = str(item.get("stage") or current_stage)
                current_message = str(item.get("message") or current_message)
                pct_val = item.get("pct")
                if isinstance(pct_val, (int, float)):
                    current_pct = max(current_pct, int(pct_val))
                yield _sse(
                    "progress",
                    {
                        **item,
                        "stage": current_stage,
                        "pct": current_pct,
                        "message": current_message,
                        "elapsed_seconds": int(time.monotonic() - started_at),
                    },
                )
            elif kind == "done":
                break
    finally:
        if not task.done():
            task.cancel()

    if "error" in error_holder:
        yield _sse("error", {"detail": str(error_holder["error"])})
        return

    draft = result_holder["draft"]
    yield _sse(
        "progress",
        {
            "stage": "complete",
            "pct": 100,
            "message": "Complete",
            "elapsed_seconds": int(time.monotonic() - started_at),
        },
    )
    if not streamed_any_token:
        yield _sse("token", {"text": str(draft.get(text_field) or "")})
    yield _sse("paused", {"draft": draft})


def create_app(
    *,
    router: HybridModelRouter | None = None,
    wiki_service: PersonalWikiService | None = None,
    polishing_service: PolishingWorkflowService | None = None,
    wiki_agent_service: WikiAgentService | None = None,
    teleprompter_engine: TeleprompterEngine | None = None,
    download_manager: ModelDownloadManager | None = None,
    server_manager: LocalServerManager | None = None,
) -> FastAPI:
    """Builds the VoiceNoteTaker FastAPI application."""
    active_router = router or HybridModelRouter()
    active_wiki = wiki_service or PersonalWikiService()
    active_polishing = polishing_service or PolishingWorkflowService(active_router, active_wiki)
    active_wiki_agent = wiki_agent_service or WikiAgentService(active_router, active_wiki)
    active_teleprompter = teleprompter_engine or TeleprompterEngine(active_router)
    active_server_manager = server_manager or LocalServerManager()
    active_downloads = download_manager or ModelDownloadManager(
        router=active_router,
        server_manager=active_server_manager,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        active_wiki.ensure_initialized()
        yield
        active_teleprompter.stop_live_stt(force=True)

    app = FastAPI(
        title="VoiceNoteTaker",
        version=__version__,
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            f"http://127.0.0.1:{config.APP_PORT}",
            f"http://localhost:{config.APP_PORT}",
            "http://127.0.0.1:8811",
            "http://localhost:8811",
        ],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # --- Health & Settings ---

    @app.get("/api/health/live")
    async def get_health_live() -> dict[str, Any]:
        """Fast non-blocking liveness probe (zero downstream LLM/Whisper HTTP calls)."""
        return {
            "ready": True,
            "app": "VoiceNoteTaker",
            "version": __version__,
            "port": config.APP_PORT,
        }

    @app.get("/api/health")
    async def get_health() -> dict[str, Any]:
        llm_status, whisper_status = await asyncio.gather(
            active_router.check_local_llm_health(),
            active_router.check_whisper_health(),
        )
        tp_running = active_teleprompter.is_live_stt_running()
        available_local = active_teleprompter.resolve_local_live_engine()
        active_tp_engine = active_teleprompter.active_local_engine if tp_running else available_local
        return {
            "ready": True,
            "app": "VoiceNoteTaker",
            "version": __version__,
            "port": config.APP_PORT,
            "llm": llm_status,
            "whisper": whisper_status,
            "teleprompter_whisper": {
                "status": "running" if tp_running else "stopped",
                "url": active_router.teleprompter_whisper_url,
                "engine": active_tp_engine,
                "available_local_engine": available_local,
            },
            "studio_live_ws": True,
            "cloud": config.get_gemini_key_status(),
            "hardware": config.detect_hardware(),
        }

    @app.get("/api/system/services")
    async def get_system_services() -> dict[str, Any]:
        info = await active_server_manager.inspect_system_services(active_router)
        jobs_map = getattr(active_downloads, "_jobs", {})
        downloads_running = any(
            getattr(job, "status", "") in {"queued", "running"} for job in jobs_map.values()
        )
        return {
            **info,
            "active_jobs": {
                "downloads_running": downloads_running,
                "teleprompter_active": active_teleprompter.is_live_stt_running(),
            },
        }

    @app.post("/api/system/shutdown")
    async def post_system_shutdown(
        request: Request, req: SystemShutdownRequest | None = None
    ) -> dict[str, Any]:
        client_host = (request.client.host if request.client else "").strip().lower()
        allowed_hosts = {"127.0.0.1", "::1", "localhost", "testclient"}
        if client_host not in allowed_hosts:
            raise HTTPException(
                status_code=403,
                detail="System shutdown is restricted to loopback connections.",
            )
        if req is None or req.confirm is not True:
            raise HTTPException(
                status_code=400,
                detail="Explicit confirmation {'confirm': true} is required to power off.",
            )

        info = await active_server_manager.inspect_system_services(active_router)
        stopping_services = [
            str(svc["id"]) for svc in info["owned_services"] if svc.get("running")
        ]
        untouched_shared = list(info["shared_services"])

        async def _deferred_shutdown() -> None:
            await asyncio.sleep(0.35)
            try:
                active_teleprompter.stop_live_stt(force=True)
            except Exception as exc:
                logger.warning("Failed to stop live STT during shutdown: %s", exc)
            try:
                active_server_manager.shutdown_owned_ai_services()
            except Exception as exc:
                logger.warning("Failed to stop owned AI services during shutdown: %s", exc)
            try:
                config.stop_owned_launcher_lock()
            except Exception as exc:
                logger.warning("Failed to clean launcher lock during shutdown: %s", exc)
            config.clear_owned_pid("app")
            if os.getenv("VOICENOTE_TEST_DISABLE_SELF_KILL") != "1":
                os.kill(os.getpid(), signal.SIGTERM)

        app.state._shutdown_task = asyncio.create_task(_deferred_shutdown())
        return {
            "shutting_down": True,
            "stopping_services": stopping_services,
            "untouched_shared_services": untouched_shared,
        }

    @app.get("/api/settings")
    async def get_settings() -> dict[str, Any]:
        return config.load_settings(include_model_status=True)

    @app.patch("/api/settings")
    async def patch_settings(req: SettingsPatchRequest) -> dict[str, Any]:
        try:
            return config.save_settings(req.model_dump(exclude_none=True))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/secrets/gemini")
    async def post_gemini_secret(req: GeminiKeySaveRequest) -> dict[str, Any]:
        try:
            return config.save_gemini_api_key(req.api_key)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/secrets/gemini/test")
    async def post_test_gemini_secret(req: GeminiKeyTestRequest) -> dict[str, Any]:
        return await active_router.test_gemini_connection(req.api_key)

    @app.delete("/api/secrets/gemini")
    async def delete_gemini_secret() -> dict[str, Any]:
        return config.clear_gemini_api_key()

    @app.post("/api/models/download")
    async def post_download_models(req: ModelDownloadRequest) -> dict[str, Any]:
        job = active_downloads.start_download(
            req.model_ids,
            include_whisper_tiny=req.include_whisper_tiny,
            include_sensevoice=req.include_sensevoice,
            reuse_echolearning=req.reuse_echolearning,
        )
        return {"job_id": job.job_id, "status": job.status}

    @app.get("/api/models/download/{job_id}")
    async def get_download_status(job_id: str) -> dict[str, Any]:
        job = active_downloads.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Download job not found.")
        return job.to_dict()

    @app.post("/api/models/start-servers")
    async def post_start_local_servers(req: StartServersRequest | None = None) -> dict[str, Any]:
        settings = config.load_settings(include_model_status=False)
        model_id = (req.model_id if req and req.model_id else None) or str(
            settings.get("local_llm_tier") or config.DEFAULT_LOCAL_LLM_ID
        )
        use_shared = (
            req.reuse_echolearning
            if req is not None and req.reuse_echolearning is not None
            else bool(settings.get("use_shared_echolearning_models", False))
        )
        models_dir = config.get_models_dir(use_shared_override=use_shared)
        return await active_server_manager.ensure_local_servers(model_id, models_dir, active_router)

    # --- Templates & Multi-Clip Drafts ---

    @app.get("/api/templates")
    async def get_templates() -> list[dict[str, Any]]:
        return list_templates()

    @app.post("/api/templates")
    async def post_create_template(req: TemplateUpsertRequest) -> dict[str, Any]:
        try:
            return create_template(req.name, req.description, req.sections)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.put("/api/templates/{template_id}")
    async def put_update_template(template_id: str, req: TemplateUpsertRequest) -> dict[str, Any]:
        try:
            return update_template(
                template_id,
                name=req.name,
                description=req.description,
                sections=req.sections,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/api/templates/{template_id}")
    async def delete_template_endpoint(template_id: str) -> dict[str, Any]:
        try:
            return delete_template(template_id)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/drafts")
    async def post_create_draft(req: CreateDraftRequest) -> dict[str, Any]:
        try:
            return await active_polishing.create_draft(
                speaking_language=req.speaking_language,
                title=req.title,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/drafts")
    async def get_list_drafts() -> list[dict[str, Any]]:
        return await active_polishing.list_drafts()

    @app.get("/api/drafts/{draft_id}")
    async def get_draft_detail(draft_id: str) -> dict[str, Any]:
        try:
            return await active_polishing.get_draft(draft_id)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.patch("/api/drafts/{draft_id}")
    async def patch_draft(draft_id: str, req: UpdateDraftRequest) -> dict[str, Any]:
        try:
            return await active_polishing.update_draft(
                draft_id, req.model_dump(exclude_none=True)
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/api/drafts/{draft_id}")
    async def delete_draft(draft_id: str) -> dict[str, bool]:
        await active_polishing.delete_draft(draft_id)
        return {"deleted": True}

    @app.post("/api/drafts/{draft_id}/clips")
    async def post_upload_clip(
        draft_id: str,
        file: UploadFile = File(...),
        duration_seconds: float | None = Form(default=None),
        live_transcript: str | None = Form(default=None),
    ) -> dict[str, Any]:
        try:
            await active_polishing.get_draft(draft_id)
            raw_bytes = await file.read()
            clip_info = save_uploaded_clip(
                draft_id,
                raw_bytes,
                file.filename or "clip.webm",
                duration_hint=duration_seconds,
            )
            if live_transcript is not None:
                clip_info["live_transcript"] = live_transcript.strip()
            return await active_polishing.add_clip(draft_id, clip_info)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.patch("/api/drafts/{draft_id}/clips/{clip_id}")
    async def patch_clip_live_transcript(
        draft_id: str, clip_id: str, req: UpdateClipRequest
    ) -> dict[str, Any]:
        try:
            return await active_polishing.update_clip_live_transcript(
                draft_id, clip_id, req.live_transcript
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/drafts/{draft_id}/clips/{clip_id}/audio")
    async def get_clip_audio(draft_id: str, clip_id: str) -> FileResponse:
        try:
            path = await active_polishing.get_clip_path(draft_id, clip_id)
            return FileResponse(path)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.put("/api/drafts/{draft_id}/clips/reorder")
    async def put_reorder_clips(draft_id: str, req: ReorderClipsRequest) -> dict[str, Any]:
        try:
            return await active_polishing.reorder_clips(draft_id, req.clip_ids)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.delete("/api/drafts/{draft_id}/clips/{clip_id}")
    async def delete_clip(draft_id: str, clip_id: str) -> dict[str, Any]:
        try:
            return await active_polishing.delete_clip(draft_id, clip_id)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    # --- ADK 2.x Resumable Polishing Endpoints ---

    @app.post("/api/drafts/{draft_id}/refine")
    async def post_refine_draft(
        draft_id: str, req: RefineDraftRequest | None = None
    ) -> dict[str, Any]:
        transcription_source = req.transcription_source if req else "high_accuracy"
        if transcription_source not in {"high_accuracy", "live_preview"}:
            raise HTTPException(
                status_code=400,
                detail="Invalid transcription_source. Expected 'high_accuracy' or 'live_preview'.",
            )
        try:
            return await active_polishing.refine(
                draft_id,
                speaking_language=req.speaking_language if req else None,
                provider_override=req.provider_override if req else None,
                transcription_source=transcription_source,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LocalNetworkViolationError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/drafts/{draft_id}/refine/stream")
    async def post_refine_draft_stream(
        draft_id: str, req: RefineDraftRequest | None = None
    ) -> StreamingResponse:
        lang = req.speaking_language if req else None
        provider_override = req.provider_override if req else None
        transcription_source = req.transcription_source if req else "high_accuracy"
        if transcription_source not in {"high_accuracy", "live_preview"}:
            raise HTTPException(
                status_code=400,
                detail="Invalid transcription_source. Expected 'high_accuracy' or 'live_preview'.",
            )
        return StreamingResponse(
            _stream_workflow_step(
                initial_stage="preparing",
                initial_message="Preparing audio clips...",
                runner_coro_factory=lambda cb: active_polishing.refine(
                    draft_id,
                    speaking_language=lang,
                    provider_override=provider_override,
                    transcription_source=transcription_source,
                    progress_cb=cb,
                ),
                text_field="stage1_cleaned_draft",
            ),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/drafts/{draft_id}/structure")
    async def post_structure_draft(
        draft_id: str, req: StructureDraftRequest
    ) -> dict[str, Any]:
        try:
            return await active_polishing.structure(
                draft_id,
                cleaned_draft=req.cleaned_draft,
                template_id=req.template_id,
                custom_outline=req.custom_outline,
                provider_override=req.provider_override,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LocalNetworkViolationError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/drafts/{draft_id}/structure/stream")
    async def post_structure_draft_stream(
        draft_id: str, req: StructureDraftRequest
    ) -> StreamingResponse:
        return StreamingResponse(
            _stream_workflow_step(
                initial_stage="structuring",
                initial_message="Structuring presentation script with AI...",
                runner_coro_factory=lambda cb: active_polishing.structure(
                    draft_id,
                    cleaned_draft=req.cleaned_draft,
                    template_id=req.template_id,
                    custom_outline=req.custom_outline,
                    provider_override=req.provider_override,
                    progress_cb=cb,
                ),
                text_field="stage2_structured_script",
            ),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/drafts/{draft_id}/finalize")
    async def post_finalize_draft(
        draft_id: str, req: FinalizeDraftRequest
    ) -> dict[str, Any]:
        try:
            return await active_polishing.finalize(
                draft_id,
                title=req.title,
                final_script=req.final_script,
                template_used=req.template_used,
                tags=req.tags,
                summary=req.summary,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    # --- Personal Notes Wiki: Notes, Manual Ingest & Maintenance ---

    @app.get("/api/notes")
    async def get_notes(
        q: str = Query(default=""),
        language: str = Query(default=""),
        tag: str = Query(default=""),
        ingestion_status: str = Query(default="all"),
    ) -> list[dict[str, Any]]:
        return active_wiki.list_notes(
            q=q,
            language=language,
            tag=tag,
            ingestion_status=ingestion_status,
        )

    @app.get("/api/notes/{note_id}")
    async def get_note_detail(note_id: str) -> dict[str, Any]:
        try:
            return active_wiki.get_note(note_id)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.patch("/api/notes/{note_id}", response_model=None)
    async def patch_note_endpoint(
        note_id: str, req: NoteUpdateRequest
    ) -> dict[str, Any] | JSONResponse:
        try:
            return active_wiki.update_note(
                note_id,
                title=req.title,
                tags=req.tags,
                final_transcript=req.final_transcript,
                expected_sha256=req.expected_sha256,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except NoteAlreadyIngestedError as exc:
            return JSONResponse(
                status_code=409,
                content={"detail": str(exc), "error_code": "note_already_ingested"},
            )
        except NoteConflictError as exc:
            return JSONResponse(
                status_code=412,
                content={"detail": str(exc), "error_code": "conflict_sha256"},
            )
        except ValueError as exc:
            return JSONResponse(
                status_code=422,
                content={"detail": str(exc), "error_code": "validation_error"},
            )

    @app.delete("/api/notes/{note_id}")
    async def delete_note_endpoint(note_id: str) -> dict[str, Any]:
        try:
            return active_wiki.delete_note(note_id)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/notes/{note_id}/summary")
    async def post_note_summary(
        note_id: str, req: NoteSummaryRequest | None = None
    ) -> dict[str, Any]:
        try:
            note = active_wiki.get_note(note_id)
            provider_override = req.provider_override if req else None
            summary = await generate_note_summary(
                note,
                active_router,
                provider_override=provider_override,
            )
            updated_note = active_wiki.get_note(note_id)
            return {
                "note_id": updated_note["id"],
                "summary": summary,
                "note": updated_note,
            }
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LocalNetworkViolationError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/api/notes/{note_id}/summary/stream")
    async def post_note_summary_stream(
        note_id: str, req: NoteSummaryRequest | None = None
    ) -> StreamingResponse:
        provider_override = req.provider_override if req else None

        async def _events() -> AsyncGenerator[str, None]:
            queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
            started_at = time.monotonic()
            current_stage = "summarizing"
            current_message = "Generating quick-recall summary with AI..."
            current_pct = 8
            result_holder: dict[str, Any] = {}
            error_holder: dict[str, BaseException] = {}

            async def _on_progress(payload: dict[str, Any]) -> None:
                await queue.put({"_kind": "progress", **payload})

            async def _on_notice(payload: dict[str, Any]) -> None:
                await queue.put({"_kind": "notice", **payload})

            async def _run() -> None:
                try:
                    note = active_wiki.get_note(note_id)
                    summary = await generate_note_summary(
                        note,
                        active_router,
                        provider_override=provider_override,
                        progress_cb=_on_progress,
                        notice_cb=_on_notice,
                    )
                    updated_note = active_wiki.get_note(note_id)
                    result_holder["result"] = {
                        "note_id": updated_note["id"],
                        "summary": summary,
                        "note": updated_note,
                    }
                except BaseException as exc:  # noqa: BLE001
                    error_holder["error"] = exc
                finally:
                    await queue.put({"_kind": "done"})

            task = asyncio.create_task(_run())
            yield _sse(
                "progress",
                {
                    "stage": current_stage,
                    "pct": current_pct,
                    "message": current_message,
                    "elapsed_seconds": 0,
                },
            )
            try:
                while True:
                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=2.0)
                    except TimeoutError:
                        elapsed = int(time.monotonic() - started_at)
                        if current_stage == "summarizing" and current_pct < 82:
                            current_pct = min(82, current_pct + 4)
                        yield _sse(
                            "progress",
                            {
                                "stage": current_stage,
                                "pct": current_pct,
                                "message": current_message,
                                "elapsed_seconds": elapsed,
                            },
                        )
                        continue

                    kind = item.pop("_kind", "")
                    if kind == "notice":
                        item.pop("event", None)
                        yield _sse("notice", item)
                    elif kind == "progress":
                        current_stage = str(item.get("stage") or current_stage)
                        current_message = str(item.get("message") or current_message)
                        pct_val = item.get("pct")
                        if isinstance(pct_val, (int, float)):
                            current_pct = max(current_pct, int(pct_val))
                        yield _sse(
                            "progress",
                            {
                                **item,
                                "stage": current_stage,
                                "pct": current_pct,
                                "message": current_message,
                                "elapsed_seconds": int(time.monotonic() - started_at),
                            },
                        )
                    elif kind == "done":
                        break
            finally:
                if not task.done():
                    task.cancel()

            if "error" in error_holder:
                yield _sse("error", {"detail": str(error_holder["error"])})
                return

            yield _sse(
                "progress",
                {
                    "stage": "complete",
                    "pct": 100,
                    "message": "Complete",
                    "elapsed_seconds": int(time.monotonic() - started_at),
                },
            )
            yield _sse("done", result_holder["result"])

        return StreamingResponse(
            _events(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/notes/{note_id}/ingest")
    async def post_ingest_note(note_id: str) -> dict[str, Any]:
        try:
            return await active_wiki.ingest_note(note_id, active_router)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/notes/{note_id}/ingest/stream")
    async def post_ingest_note_stream(note_id: str) -> StreamingResponse:
        async def _events() -> AsyncGenerator[str, None]:
            queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
            started_at = time.monotonic()
            current_stage = "registering"
            current_message = "Preparing note for wiki ingestion..."
            current_pct = 5
            result_holder: dict[str, Any] = {}
            error_holder: dict[str, BaseException] = {}

            async def _on_progress(payload: dict[str, Any]) -> None:
                await queue.put({"_kind": "progress", **payload})

            async def _on_notice(payload: dict[str, Any]) -> None:
                await queue.put({"_kind": "notice", **payload})

            async def _run() -> None:
                try:
                    result_holder["result"] = await active_wiki.ingest_note(
                        note_id,
                        active_router,
                        progress_cb=_on_progress,
                        notice_cb=_on_notice,
                    )
                except BaseException as exc:  # noqa: BLE001
                    error_holder["error"] = exc
                finally:
                    await queue.put({"_kind": "done"})

            task = asyncio.create_task(_run())
            yield _sse(
                "progress",
                {
                    "stage": current_stage,
                    "pct": current_pct,
                    "message": current_message,
                    "elapsed_seconds": 0,
                },
            )
            try:
                while True:
                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=2.0)
                    except TimeoutError:
                        elapsed = int(time.monotonic() - started_at)
                        if current_stage == "synthesizing" and current_pct < 85:
                            current_pct = min(85, current_pct + 3)
                        yield _sse(
                            "progress",
                            {
                                "stage": current_stage,
                                "pct": current_pct,
                                "message": current_message,
                                "elapsed_seconds": elapsed,
                            },
                        )
                        continue

                    kind = item.pop("_kind", "")
                    if kind == "notice":
                        item.pop("event", None)
                        yield _sse("notice", item)
                    elif kind == "progress":
                        current_stage = str(item.get("stage") or current_stage)
                        current_message = str(item.get("message") or current_message)
                        pct_val = item.get("pct")
                        if isinstance(pct_val, (int, float)):
                            current_pct = max(current_pct, int(pct_val))
                        yield _sse(
                            "progress",
                            {
                                **item,
                                "stage": current_stage,
                                "pct": current_pct,
                                "message": current_message,
                                "elapsed_seconds": int(time.monotonic() - started_at),
                            },
                        )
                    elif kind == "done":
                        break
            finally:
                if not task.done():
                    task.cancel()

            if "error" in error_holder:
                yield _sse("error", {"detail": str(error_holder["error"])})
                return

            yield _sse(
                "progress",
                {
                    "stage": "complete",
                    "pct": 100,
                    "message": "Complete",
                    "elapsed_seconds": int(time.monotonic() - started_at),
                },
            )
            yield _sse("done", result_holder["result"])

        return StreamingResponse(
            _events(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/notes/from-remix")
    async def post_save_remix_note(req: SaveRemixNoteRequest) -> dict[str, Any]:
        try:
            tags = list(req.tags or [])
            if "remix" not in tags:
                tags.append("remix")
            summary = (
                f"Remixed script from: {', '.join(req.source_note_ids)}"
                if req.source_note_ids
                else "Remixed script from Personal Notes Wiki."
            )
            saved = active_wiki.save_note(
                title=req.title,
                final_script=req.content,
                language=req.language,
                template_used="wiki_remix",
                tags=tags,
                summary=summary,
            )
            return {"note": saved["note"]}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/wiki/stats")
    async def get_wiki_stats() -> dict[str, Any]:
        return active_wiki.get_wiki_stats()

    @app.post("/api/wiki/maintenance")
    async def post_wiki_maintenance() -> dict[str, Any]:
        return active_wiki.run_maintenance()

    # --- Ask Wiki & Content Remixing ---

    def _map_ask_wiki_error(exc: BaseException) -> tuple[int, str, str]:
        if isinstance(exc, LocalNetworkViolationError):
            return 403, str(exc), "local_network_violation"
        if isinstance(exc, ContextLengthExceededError):
            return (
                422,
                "The selected wiki passages exceeded the model context window. Try asking a more focused question.",
                "context_length_exceeded",
            )
        if isinstance(exc, httpx.TimeoutException):
            return (
                504,
                "The AI model timed out while answering your Ask Wiki request. Please retry.",
                "upstream_timeout",
            )
        if isinstance(exc, httpx.HTTPStatusError):
            status = exc.response.status_code if exc.response is not None else 0
            return (
                502,
                f"Upstream AI server returned HTTP {status}. Check Settings or retry shortly.",
                "upstream_http_error",
            )
        if isinstance(exc, ValueError):
            return 400, str(exc), "bad_request"
        return 502, str(exc) or "Ask Wiki request failed.", "ask_wiki_error"

    @app.post("/api/wiki/ask", response_model=None)
    async def post_ask_wiki(req: AskWikiRequest) -> dict[str, Any] | JSONResponse:
        try:
            return await active_wiki_agent.ask(
                req.prompt,
                mode=req.mode,
                note_ids=req.note_ids,
            )
        except (
            LocalNetworkViolationError,
            ContextLengthExceededError,
            httpx.HTTPStatusError,
            httpx.TimeoutException,
            ValueError,
        ) as exc:
            status_code, detail, error_code = _map_ask_wiki_error(exc)
            return JSONResponse(
                status_code=status_code,
                content={"detail": detail, "error_code": error_code},
            )

    @app.post("/api/wiki/ask/stream")
    async def post_ask_wiki_stream(req: AskWikiRequest) -> StreamingResponse:
        async def _events():
            try:
                async for item in active_wiki_agent.ask_stream(
                    req.prompt,
                    mode=req.mode,
                    note_ids=req.note_ids,
                ):
                    evt_name = str(item.get("event") or "message")
                    yield _sse(evt_name, item)
            except Exception as exc:
                _status_code, detail, error_code = _map_ask_wiki_error(exc)
                yield _sse("error", {"detail": detail, "error_code": error_code})

        return StreamingResponse(
            _events(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    # --- Shared Live Audio Helpers (Studio Live Preview + Teleprompter) ---

    def _put_drop_oldest(queue: asyncio.Queue[bytes], item: bytes) -> bool:
        """Enqueues a live audio chunk without blocking, dropping the oldest stale chunk if full."""
        dropped = False
        while queue.full():
            try:
                queue.get_nowait()
                queue.task_done()
                dropped = True
            except asyncio.QueueEmpty:
                break
        queue.put_nowait(item)
        return dropped

    def _resolve_live_route(
        provider_override: str | None,
    ) -> tuple[RouteDecision, str | None]:
        """Resolves live transcription route while strictly blocking cloud in Local Mode."""
        settings = config.load_settings(include_model_status=False)
        ai_mode = str(settings.get("ai_mode") or "local").strip().lower()
        override = (provider_override or "").strip().lower() or None
        if override == "local":
            return active_router.resolve_route("teleprompter", provider_override="local"), None
        if ai_mode == "local":
            privacy_err = (
                "Cloud live transcription is blocked while AI Mode is set to Local. "
                "Staying strictly local."
                if override == "gemini"
                else None
            )
            return active_router.resolve_route("teleprompter", provider_override="local"), privacy_err
        return active_router.resolve_route("teleprompter", provider_override=override), None

    def _format_local_engine_label(engine_name: str) -> str:
        return (
            "local SenseVoice-Small (INT8)"
            if engine_name == "local-sensevoice"
            else "local whisper-tiny"
        )

    # --- Studio Live Speech Preview ---

    @app.websocket("/ws/studio/live-transcribe")
    async def ws_studio_live_transcribe(websocket: WebSocket) -> None:
        await websocket.accept()
        consumer_id = f"studio:{uuid.uuid4().hex[:8]}"
        language = "en"
        cloud_session: GeminiLiveSession | None = None
        fallback_latched = False
        allow_local_fallback = False
        active_engine: str = active_teleprompter.resolve_local_live_engine()
        send_lock = asyncio.Lock()
        ws_closed = False
        local_queue: asyncio.Queue[bytes] = asyncio.Queue(maxsize=3)
        worker_task: asyncio.Task[None] | None = None
        segment_counter = 0
        current_cloud_seg_id: str | None = None

        async def _safe_send(payload: dict[str, Any]) -> None:
            if ws_closed:
                return
            async with send_lock:
                if not ws_closed:
                    await websocket.send_json(payload)

        def _next_segment_id() -> str:
            nonlocal segment_counter
            segment_counter += 1
            return f"seg-{segment_counter:04d}"

        async def _local_worker() -> None:
            while not ws_closed:
                try:
                    raw_audio = await local_queue.get()
                except asyncio.CancelledError:
                    return
                try:
                    text = await active_teleprompter.transcribe_local_chunk(
                        raw_audio,
                        language,
                        "",
                        allow_fallback_when_cloud=allow_local_fallback or fallback_latched,
                        filter_hallucinations=True,
                    )
                    if text and text.strip():
                        await _safe_send(
                            {
                                "type": "transcript",
                                "segment_id": _next_segment_id(),
                                "text": text.strip(),
                                "is_final": True,
                                "engine": active_teleprompter.active_local_engine,
                            }
                        )
                except asyncio.CancelledError:
                    return
                except Exception as exc:
                    logger.warning("Studio live local chunk error: %s", exc)
                finally:
                    local_queue.task_done()

        def _ensure_local_worker() -> None:
            nonlocal worker_task
            if worker_task is None or worker_task.done():
                worker_task = asyncio.create_task(_local_worker())

        async def _latch_cloud_fallback(exc: Exception) -> None:
            nonlocal fallback_latched, allow_local_fallback, active_engine, cloud_session, current_cloud_seg_id
            if fallback_latched:
                return
            fallback_latched = True
            allow_local_fallback = True
            current_cloud_seg_id = None
            old_session = cloud_session
            cloud_session = None
            if old_session is not None:
                try:
                    await old_session.close()
                except Exception:
                    pass
            acquired = await asyncio.to_thread(
                active_teleprompter.acquire_live_stt,
                consumer_id,
                allow_fallback_when_cloud=True,
            )
            active_engine = active_teleprompter.active_local_engine
            local_label = _format_local_engine_label(active_engine)
            logger.warning(
                "Gemini Live studio preview failed (%s); latching session to %s.",
                exc,
                local_label,
            )
            _ensure_local_worker()
            await _safe_send(
                {
                    "type": "notice",
                    "code": "cloud_fallback_local",
                    "engine": active_engine,
                    "message": (
                        f"Gemini Live unavailable ({exc}); switched this session to {local_label}."
                    ),
                }
            )
            await _safe_send(
                {
                    "type": "status",
                    "engine": active_engine,
                    "state": "ready" if acquired else "unavailable",
                }
            )

        async def _on_cloud_transcript(text: str, is_final: bool) -> None:
            nonlocal current_cloud_seg_id
            if fallback_latched or not text.strip():
                return
            if is_final:
                seg_id = current_cloud_seg_id or _next_segment_id()
                current_cloud_seg_id = None
                await _safe_send(
                    {
                        "type": "transcript",
                        "segment_id": seg_id,
                        "text": text.strip(),
                        "is_final": True,
                        "engine": "gemini-live",
                    }
                )
            else:
                if current_cloud_seg_id is None:
                    current_cloud_seg_id = _next_segment_id()
                await _safe_send(
                    {
                        "type": "transcript",
                        "segment_id": current_cloud_seg_id,
                        "text": text.strip(),
                        "is_final": False,
                        "engine": "gemini-live",
                    }
                )

        async def _on_cloud_error(exc: Exception) -> None:
            settings = config.load_settings(include_model_status=False)
            if bool(settings.get("auto_fallback_to_local", True)):
                await _latch_cloud_fallback(exc)
            else:
                await _safe_send(
                    {
                        "type": "error",
                        "code": "cloud_error",
                        "message": f"Gemini Live session error: {exc}",
                    }
                )
                await _safe_send(
                    {
                        "type": "status",
                        "engine": "gemini-live",
                        "state": "error",
                    }
                )

        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    break
                if message.get("text") is not None:
                    data = json.loads(message["text"])
                    msg_type = data.get("type")
                    if msg_type == "init":
                        if cloud_session is not None:
                            await cloud_session.close()
                            cloud_session = None
                        fallback_latched = False
                        current_cloud_seg_id = None
                        segment_counter = 0
                        language = str(data.get("language") or data.get("speaking_language") or "en")
                        raw_override = data.get("provider_override")
                        provider_override = str(raw_override) if raw_override else None
                        try:
                            route, privacy_err = _resolve_live_route(provider_override)
                        except ValueError as exc:
                            await _safe_send(
                                {
                                    "type": "error",
                                    "code": "invalid_provider",
                                    "message": str(exc),
                                }
                            )
                            continue
                        if privacy_err is not None:
                            await _safe_send(
                                {
                                    "type": "error",
                                    "code": "privacy_lock",
                                    "message": privacy_err,
                                }
                            )

                        settings = config.load_settings(include_model_status=False)
                        auto_fallback = bool(settings.get("auto_fallback_to_local", True))

                        if route.provider == "local":
                            allow_local_fallback = True
                            preferred_engine = active_teleprompter.resolve_local_live_engine()
                            if not active_teleprompter.is_live_stt_running():
                                await _safe_send(
                                    {
                                        "type": "status",
                                        "engine": preferred_engine,
                                        "state": "warming_up",
                                    }
                                )
                            acquired = await asyncio.to_thread(
                                active_teleprompter.acquire_live_stt,
                                consumer_id,
                                allow_fallback_when_cloud=True,
                            )
                            active_engine = active_teleprompter.active_local_engine
                            _ensure_local_worker()
                            await _safe_send(
                                {
                                    "type": "status",
                                    "engine": active_engine,
                                    "state": "ready" if acquired else "unavailable",
                                }
                            )
                        else:
                            active_engine = "gemini-live"
                            await _safe_send(
                                {
                                    "type": "status",
                                    "engine": active_engine,
                                    "state": "connecting",
                                }
                            )
                            try:
                                session = active_teleprompter.create_cloud_live_session(
                                    model=route.model,
                                    language=language,
                                    on_transcript=_on_cloud_transcript,
                                    on_error=_on_cloud_error,
                                )
                                await session.connect()
                                cloud_session = session
                                await _safe_send(
                                    {
                                        "type": "status",
                                        "engine": active_engine,
                                        "state": "ready",
                                    }
                                )
                            except Exception as exc:
                                if auto_fallback:
                                    await _latch_cloud_fallback(exc)
                                else:
                                    await _safe_send(
                                        {
                                            "type": "error",
                                            "code": "cloud_error",
                                            "message": f"Gemini Live failed to connect: {exc}",
                                        }
                                    )
                                    await _safe_send(
                                        {
                                            "type": "status",
                                            "engine": active_engine,
                                            "state": "error",
                                        }
                                    )
                    elif msg_type == "flush":
                        if cloud_session is not None and not fallback_latched:
                            try:
                                await asyncio.wait_for(
                                    cloud_session.flush_audio_stream(), timeout=1.5
                                )
                            except Exception as exc:
                                settings = config.load_settings(include_model_status=False)
                                if bool(settings.get("auto_fallback_to_local", True)):
                                    await _latch_cloud_fallback(exc)
                                else:
                                    await _safe_send(
                                        {
                                            "type": "error",
                                            "code": "cloud_error",
                                            "message": f"Gemini Live flush failed: {exc}",
                                        }
                                    )
                        elif worker_task is not None and not worker_task.done():
                            try:
                                await asyncio.wait_for(local_queue.join(), timeout=1.5)
                            except TimeoutError:
                                pass
                        await _safe_send({"type": "flushed"})
                    elif msg_type == "stop":
                        break
                elif message.get("bytes") is not None:
                    raw_audio: bytes = message["bytes"]
                    if cloud_session is not None and not fallback_latched:
                        if cloud_session.failed:
                            settings = config.load_settings(include_model_status=False)
                            if bool(settings.get("auto_fallback_to_local", True)):
                                await _latch_cloud_fallback(
                                    cloud_session.last_error
                                    or RuntimeError("Gemini Live disconnected")
                                )
                            else:
                                continue
                        else:
                            try:
                                await cloud_session.send_wav_chunk(raw_audio)
                                continue
                            except Exception as exc:
                                settings = config.load_settings(include_model_status=False)
                                if bool(settings.get("auto_fallback_to_local", True)):
                                    await _latch_cloud_fallback(exc)
                                else:
                                    await _safe_send(
                                        {
                                            "type": "error",
                                            "code": "cloud_error",
                                            "message": f"Gemini Live send failed: {exc}",
                                        }
                                    )
                                    continue

                    if active_engine in {"local-sensevoice", "local-whisper-tiny"} or fallback_latched:
                        _ensure_local_worker()
                        _put_drop_oldest(local_queue, raw_audio)
        except WebSocketDisconnect:
            pass
        finally:
            ws_closed = True
            if worker_task is not None and not worker_task.done():
                worker_task.cancel()
                try:
                    await worker_task
                except (asyncio.CancelledError, Exception):
                    pass
            if cloud_session is not None:
                try:
                    await cloud_session.close()
                except Exception:
                    pass
            active_teleprompter.release_live_stt(consumer_id)

    # --- Forgiving Teleprompter ---

    @app.post("/api/teleprompter/prepare")
    async def post_teleprompter_prepare(req: TeleprompterPrepareRequest) -> dict[str, Any]:
        segments = parse_script_segments(req.text, req.language)
        initial_index = next((seg.index for seg in segments if seg.speakable), 0)
        route = active_router.resolve_route("teleprompter")
        tiny_running = False
        engine_name = "manual-fallback"
        if route.provider == "local":
            tiny_running = active_teleprompter.acquire_live_stt(
                "teleprompter:prepare",
                allow_fallback_when_cloud=True,
            )
            if tiny_running:
                engine_name = active_teleprompter.active_local_engine
        elif config.is_gemini_configured():
            engine_name = "gemini-live"

        return {
            "session_id": f"tp-{uuid.uuid4().hex[:10]}",
            "sentences": [
                {
                    "index": seg.index,
                    "text": seg.text,
                    "kind": seg.kind,
                    "speakable": seg.speakable,
                }
                for seg in segments
            ],
            "initial_index": initial_index,
            "engine": engine_name,
            "whisper_tiny_running": tiny_running,
        }

    @app.post("/api/teleprompter/stop")
    async def post_teleprompter_stop() -> dict[str, bool]:
        stopped = active_teleprompter.release_live_stt("teleprompter:prepare")
        return {"stopped": stopped}

    @app.websocket("/ws/teleprompter")
    async def ws_teleprompter(websocket: WebSocket) -> None:
        await websocket.accept()
        consumer_id = f"teleprompter:{uuid.uuid4().hex[:8]}"
        matcher: ForgivingTeleprompterMatcher | None = None
        language = "en"
        cloud_session: GeminiLiveSession | None = None
        fallback_latched = False
        allow_local_fallback = False
        active_engine: str = active_teleprompter.resolve_local_live_engine()
        send_lock = asyncio.Lock()
        ws_closed = False
        local_queue: asyncio.Queue[bytes] = asyncio.Queue(maxsize=3)
        worker_task: asyncio.Task[None] | None = None
        manual_jump_ts = 0.0
        trace_enabled = os.getenv("VOICENOTE_TELEPROMPTER_TRACE", "").strip() == "1"
        trace_path = config.get_logs_dir() / "teleprompter_trace.jsonl"
        trace_t0 = time.monotonic()

        def _trace_event(event: str, **fields: Any) -> None:
            if not trace_enabled:
                return
            try:
                trace_path.parent.mkdir(parents=True, exist_ok=True)
                record = {
                    "ts": round(time.time(), 3),
                    "rel_s": round(time.monotonic() - trace_t0, 3),
                    "session": consumer_id,
                    "event": event,
                    **fields,
                }
                with trace_path.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(record, ensure_ascii=False) + "\n")
            except Exception:  # noqa: BLE001
                pass

        def _build_cue_payload(
            cue: TeleprompterCue,
            *,
            is_final: bool,
            heard_text: str,
            tracker_engine: str,
        ) -> dict[str, Any]:
            return {
                "type": "cue",
                **cue.to_dict(),
                "tracking_mode": matcher.tracking_mode if matcher is not None else "presentation",
                "is_final": is_final,
                "heard_text": heard_text,
                "tracker_engine": tracker_engine,
            }

        async def _safe_send(payload: dict[str, Any]) -> None:
            if ws_closed:
                return
            async with send_lock:
                if not ws_closed:
                    await websocket.send_json(payload)

        async def _process_and_send_cue(
            transcript: str,
            engine_label: str,
            *,
            is_final: bool = True,
        ) -> None:
            if matcher is None or not transcript.strip():
                return
            prev_idx = matcher.current_index
            cue = matcher.process_transcript(transcript, is_final=is_final)
            _trace_event(
                "cue",
                engine=engine_label,
                is_final=is_final,
                heard_text=transcript.strip(),
                prev_index=prev_idx,
                current_index=cue.current_index,
                next_index=cue.next_index,
                confidence=cue.confidence,
                tracking_state=cue.tracking_state,
                intra_sentence_progress=cue.intra_sentence_progress,
                matched_token_index=cue.matched_token_index,
                jumped_from=cue.jumped_from,
                recent_tokens=list(getattr(matcher, "_recent_tokens", [])[-18:]),
            )
            await _safe_send(
                _build_cue_payload(
                    cue,
                    is_final=is_final,
                    heard_text=transcript.strip(),
                    tracker_engine=engine_label,
                )
            )

        async def _local_worker() -> None:
            while not ws_closed:
                try:
                    raw_audio = await local_queue.get()
                except asyncio.CancelledError:
                    return
                try:
                    if matcher is None:
                        continue
                    epoch_before = matcher.jump_epoch
                    q_depth = local_queue.qsize()
                    stt_t0 = time.perf_counter()
                    transcript = await active_teleprompter.transcribe_local_chunk(
                        raw_audio,
                        language,
                        matcher.context_hint(),
                        allow_fallback_when_cloud=allow_local_fallback or fallback_latched,
                        filter_hallucinations=True,
                    )
                    stt_ms = round((time.perf_counter() - stt_t0) * 1000.0, 1)
                    epoch_changed = matcher is None or matcher.jump_epoch != epoch_before
                    _trace_event(
                        "stt_chunk",
                        engine=active_teleprompter.active_local_engine,
                        audio_bytes=len(raw_audio),
                        queue_depth=q_depth,
                        stt_ms=stt_ms,
                        transcript=transcript or "",
                        epoch_changed=epoch_changed,
                    )
                    if epoch_changed:
                        continue
                    if transcript:
                        await _process_and_send_cue(
                            transcript,
                            active_teleprompter.active_local_engine,
                            is_final=True,
                        )
                except asyncio.CancelledError:
                    return
                except Exception as exc:
                    logger.warning("Teleprompter live chunk error: %s", exc)
                finally:
                    local_queue.task_done()

        def _ensure_local_worker() -> None:
            nonlocal worker_task
            if worker_task is None or worker_task.done():
                worker_task = asyncio.create_task(_local_worker())

        async def _latch_cloud_fallback(exc: Exception) -> None:
            nonlocal fallback_latched, allow_local_fallback, active_engine, cloud_session
            if fallback_latched:
                return
            fallback_latched = True
            allow_local_fallback = True
            old_session = cloud_session
            cloud_session = None
            if old_session is not None:
                try:
                    await old_session.close()
                except Exception:
                    pass
            acquired = await asyncio.to_thread(
                active_teleprompter.acquire_live_stt,
                consumer_id,
                allow_fallback_when_cloud=True,
            )
            active_engine = active_teleprompter.active_local_engine
            local_label = _format_local_engine_label(active_engine)
            logger.warning(
                "Gemini Live teleprompter failed (%s); latching session to %s.",
                exc,
                local_label,
            )
            _ensure_local_worker()
            await _safe_send(
                {
                    "type": "notice",
                    "code": "cloud_fallback_local",
                    "engine": active_engine,
                    "message": (
                        f"Gemini Live unavailable ({exc}); switched this session to {local_label}."
                    ),
                }
            )
            await _safe_send(
                {
                    "type": "status",
                    "engine": active_engine,
                    "state": "ready" if acquired else "unavailable",
                }
            )

        async def _on_cloud_transcript(text: str, is_final: bool) -> None:
            if fallback_latched:
                return
            if manual_jump_ts > 0.0 and (time.monotonic() - manual_jump_ts) < 0.9:
                return
            await _process_and_send_cue(text, "gemini-live", is_final=is_final)

        async def _on_cloud_error(exc: Exception) -> None:
            settings = config.load_settings(include_model_status=False)
            if bool(settings.get("auto_fallback_to_local", True)):
                await _latch_cloud_fallback(exc)
            else:
                await _safe_send(
                    {
                        "type": "error",
                        "code": "cloud_error",
                        "message": f"Gemini Live session error: {exc}",
                    }
                )
                await _safe_send(
                    {
                        "type": "status",
                        "engine": "gemini-live",
                        "state": "error",
                    }
                )

        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    break
                if message.get("text") is not None:
                    data = json.loads(message["text"])
                    msg_type = data.get("type")
                    if msg_type == "init":
                        if cloud_session is not None:
                            await cloud_session.close()
                            cloud_session = None
                        fallback_latched = False
                        raw_sentences = data.get("sentences") or []
                        sentences: list[str] = []
                        speakable_mask: list[bool] = []
                        match_texts: list[str | None] = []
                        for item in raw_sentences:
                            if isinstance(item, dict):
                                txt = str(item.get("text") or "")
                                if not txt.strip():
                                    continue
                                sentences.append(txt)
                                raw_speakable = item.get("speakable")
                                if raw_speakable is None:
                                    raw_kind = str(item.get("kind") or "spoken")
                                    speakable_mask.append(raw_kind == "spoken")
                                else:
                                    speakable_mask.append(bool(raw_speakable))
                                raw_mt = item.get("match_text")
                                if isinstance(raw_mt, str) and raw_mt.strip():
                                    match_texts.append(raw_mt)
                                else:
                                    # Recompute inline-cue-stripped match text for spoken dicts without explicit match_text
                                    parsed_inline = parse_script_segments(txt, str(data.get("language") or "en"))
                                    if len(parsed_inline) == 1 and parsed_inline[0].match_text is not None:
                                        match_texts.append(parsed_inline[0].match_text)
                                    else:
                                        match_texts.append(None)
                            else:
                                txt = str(item)
                                if not txt.strip():
                                    continue
                                sentences.append(txt)
                                speakable_mask.append(True)
                                match_texts.append(None)

                        language = str(data.get("language") or "en")
                        start_idx = int(data.get("current_index") or 0)
                        raw_tracking_mode = str(data.get("tracking_mode") or "presentation")
                        tracking_mode: TrackingMode = (
                            "strict_lock" if raw_tracking_mode == "strict_lock" else "presentation"
                        )
                        matcher = ForgivingTeleprompterMatcher(
                            sentences,
                            language=language,
                            current_index=start_idx,
                            tracking_mode=tracking_mode,
                            speakable_mask=speakable_mask,
                            match_texts=match_texts,
                        )
                        _trace_event(
                            "init",
                            language=language,
                            tracking_mode=tracking_mode,
                            start_index=start_idx,
                            initial_index=matcher.current_index,
                            sentences=[
                                {
                                    "index": idx,
                                    "text": txt,
                                    "speakable": speakable_mask[idx] if idx < len(speakable_mask) else True,
                                }
                                for idx, txt in enumerate(sentences)
                            ],
                        )
                        raw_override = data.get("provider_override")
                        provider_override = str(raw_override) if raw_override else None
                        try:
                            route, privacy_err = _resolve_live_route(provider_override)
                        except ValueError as exc:
                            await _safe_send(
                                {
                                    "type": "error",
                                    "code": "invalid_provider",
                                    "message": str(exc),
                                }
                            )
                            continue
                        if privacy_err is not None:
                            await _safe_send(
                                {
                                    "type": "error",
                                    "code": "privacy_lock",
                                    "message": privacy_err,
                                }
                            )

                        settings = config.load_settings(include_model_status=False)
                        auto_fallback = bool(settings.get("auto_fallback_to_local", True))

                        if route.provider == "local":
                            allow_local_fallback = True
                            acquired = await asyncio.to_thread(
                                active_teleprompter.acquire_live_stt,
                                consumer_id,
                                allow_fallback_when_cloud=True,
                            )
                            active_engine = active_teleprompter.active_local_engine
                            _ensure_local_worker()
                            if active_teleprompter.last_fallback_notice:
                                await _safe_send(
                                    {
                                        "type": "notice",
                                        "code": "stt_fallback_whisper_tiny",
                                        "engine": active_engine,
                                        "message": active_teleprompter.last_fallback_notice,
                                    }
                                )
                            await _safe_send(
                                _build_cue_payload(
                                    TeleprompterCue(
                                        current_index=matcher.current_index,
                                        next_index=matcher.next_index,
                                        matched_text=(
                                            sentences[matcher.current_index] if sentences else ""
                                        ),
                                        confidence=1.0,
                                        off_script=False,
                                        tracking_state=matcher.tracking_state,
                                        jumped_from=None,
                                        jump_epoch=matcher.jump_epoch,
                                    ),
                                    is_final=True,
                                    heard_text="",
                                    tracker_engine=active_engine,
                                )
                            )
                            await _safe_send(
                                {
                                    "type": "status",
                                    "engine": active_engine,
                                    "state": "ready" if acquired else "unavailable",
                                }
                            )
                        else:
                            active_engine = "gemini-live"
                            try:
                                session = active_teleprompter.create_cloud_live_session(
                                    model=route.model,
                                    language=language,
                                    on_transcript=_on_cloud_transcript,
                                    on_error=_on_cloud_error,
                                )
                                await session.connect()
                                cloud_session = session
                                await _safe_send(
                                    _build_cue_payload(
                                        TeleprompterCue(
                                            current_index=matcher.current_index,
                                            next_index=matcher.next_index,
                                            matched_text=(
                                                sentences[matcher.current_index] if sentences else ""
                                            ),
                                            confidence=1.0,
                                            off_script=False,
                                            tracking_state=matcher.tracking_state,
                                            jumped_from=None,
                                            jump_epoch=matcher.jump_epoch,
                                        ),
                                        is_final=True,
                                        heard_text="",
                                        tracker_engine=active_engine,
                                    )
                                )
                                await _safe_send(
                                    {
                                        "type": "status",
                                        "engine": active_engine,
                                        "state": "ready",
                                    }
                                )
                            except Exception as exc:
                                if auto_fallback:
                                    await _latch_cloud_fallback(exc)
                                    await _safe_send(
                                        _build_cue_payload(
                                            TeleprompterCue(
                                                current_index=matcher.current_index,
                                                next_index=matcher.next_index,
                                                matched_text=(
                                                    sentences[matcher.current_index]
                                                    if sentences
                                                    else ""
                                                ),
                                                confidence=1.0,
                                                off_script=False,
                                                tracking_state=matcher.tracking_state,
                                                jumped_from=None,
                                                jump_epoch=matcher.jump_epoch,
                                            ),
                                            is_final=True,
                                            heard_text="",
                                            tracker_engine=active_engine,
                                        )
                                    )
                                else:
                                    await _safe_send(
                                        {
                                            "type": "error",
                                            "code": "cloud_error",
                                            "message": f"Gemini Live failed to connect: {exc}",
                                        }
                                    )
                                    await _safe_send(
                                        {
                                            "type": "status",
                                            "engine": active_engine,
                                            "state": "error",
                                        }
                                    )
                                    await _safe_send(
                                        _build_cue_payload(
                                            TeleprompterCue(
                                                current_index=matcher.current_index,
                                                next_index=matcher.next_index,
                                                matched_text=(
                                                    sentences[matcher.current_index]
                                                    if sentences
                                                    else ""
                                                ),
                                                confidence=1.0,
                                                off_script=False,
                                                tracking_state=matcher.tracking_state,
                                                jumped_from=None,
                                                jump_epoch=matcher.jump_epoch,
                                            ),
                                            is_final=True,
                                            heard_text="",
                                            tracker_engine=active_engine,
                                        )
                                    )
                    elif msg_type == "set_tracking_mode" and matcher is not None:
                        try:
                            matcher.set_tracking_mode(str(data.get("mode") or "presentation"))
                        except ValueError as exc:
                            await _safe_send(
                                {
                                    "type": "error",
                                    "code": "invalid_tracking_mode",
                                    "message": str(exc),
                                }
                            )
                            continue
                        await _safe_send(
                            _build_cue_payload(
                                TeleprompterCue(
                                    current_index=matcher.current_index,
                                    next_index=matcher.next_index,
                                    matched_text=(
                                        matcher.sentences[matcher.current_index]
                                        if matcher.sentences
                                        else ""
                                    ),
                                    confidence=1.0,
                                    off_script=(matcher.tracking_state != "tracking"),
                                    tracking_state=matcher.tracking_state,
                                    jumped_from=None,
                                    jump_epoch=matcher.jump_epoch,
                                ),
                                is_final=True,
                                heard_text="",
                                tracker_engine=active_engine,
                            )
                        )
                    elif msg_type == "jump" and matcher is not None:
                        prev_idx = matcher.current_index
                        requested_idx = int(data.get("index") or 0)
                        raw_epoch = data.get("epoch")
                        epoch_arg = (
                            int(raw_epoch)
                            if isinstance(raw_epoch, (int, float)) and not isinstance(raw_epoch, bool)
                            else None
                        )
                        cue = matcher.jump(requested_idx, epoch=epoch_arg)
                        _trace_event(
                            "manual_jump",
                            prev_index=prev_idx,
                            requested_index=requested_idx,
                            landed_index=cue.current_index,
                            epoch=cue.jump_epoch,
                        )
                        while not local_queue.empty():
                            try:
                                local_queue.get_nowait()
                                local_queue.task_done()
                            except asyncio.QueueEmpty:
                                break
                        manual_jump_ts = time.monotonic()
                        await _safe_send(
                            _build_cue_payload(
                                cue,
                                is_final=True,
                                heard_text="",
                                tracker_engine=active_engine,
                            )
                        )
                    elif msg_type == "transcript" and matcher is not None:
                        spoken = str(data.get("text") or "")
                        is_final = bool(data.get("is_final", True))
                        cue = matcher.process_transcript(spoken, is_final=is_final)
                        await _safe_send(
                            _build_cue_payload(
                                cue,
                                is_final=is_final,
                                heard_text=spoken.strip(),
                                tracker_engine="browser-speech",
                            )
                        )
                    elif msg_type == "flush":
                        if cloud_session is not None and not fallback_latched:
                            try:
                                await asyncio.wait_for(
                                    cloud_session.flush_audio_stream(), timeout=1.5
                                )
                            except Exception as exc:
                                settings = config.load_settings(include_model_status=False)
                                if bool(settings.get("auto_fallback_to_local", True)):
                                    await _latch_cloud_fallback(exc)
                                else:
                                    await _safe_send(
                                        {
                                            "type": "error",
                                            "code": "cloud_error",
                                            "message": f"Gemini Live flush failed: {exc}",
                                        }
                                    )
                        elif worker_task is not None and not worker_task.done():
                            try:
                                await asyncio.wait_for(local_queue.join(), timeout=1.5)
                            except TimeoutError:
                                pass
                        await _safe_send({"type": "flushed"})
                    elif msg_type == "stop":
                        break
                elif message.get("bytes") is not None and matcher is not None:
                    raw_audio = message["bytes"]
                    if cloud_session is not None and not fallback_latched:
                        if cloud_session.failed:
                            settings = config.load_settings(include_model_status=False)
                            if bool(settings.get("auto_fallback_to_local", True)):
                                await _latch_cloud_fallback(
                                    cloud_session.last_error
                                    or RuntimeError("Gemini Live disconnected")
                                )
                            else:
                                continue
                        else:
                            try:
                                await cloud_session.send_wav_chunk(raw_audio)
                                continue
                            except Exception as exc:
                                settings = config.load_settings(include_model_status=False)
                                if bool(settings.get("auto_fallback_to_local", True)):
                                    await _latch_cloud_fallback(exc)
                                else:
                                    await _safe_send(
                                        {
                                            "type": "error",
                                            "code": "cloud_error",
                                            "message": f"Gemini Live send failed: {exc}",
                                        }
                                    )
                                    continue

                    _ensure_local_worker()
                    _put_drop_oldest(local_queue, raw_audio)
        except WebSocketDisconnect:
            pass
        finally:
            ws_closed = True
            if worker_task is not None and not worker_task.done():
                worker_task.cancel()
                try:
                    await worker_task
                except (asyncio.CancelledError, Exception):
                    pass
            if cloud_session is not None:
                try:
                    await cloud_session.close()
                except Exception:
                    pass
            active_teleprompter.release_live_stt(consumer_id)

    # --- Static Frontend Bundle Serving (Single Port 8810) ---

    frontend_dist = config.PROJECT_ROOT / "frontend" / "dist"
    assets_dir = frontend_dist / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="frontend-assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa(full_path: str) -> Any:
        if full_path.startswith("api/") or full_path.startswith("ws/"):
            raise HTTPException(status_code=404, detail="Not found")
        if frontend_dist.is_dir():
            candidate = (frontend_dist / full_path).resolve()
            if full_path and frontend_dist.resolve() in candidate.parents and candidate.is_file():
                return FileResponse(candidate)
            index_file = frontend_dist / "index.html"
            if index_file.is_file():
                return FileResponse(index_file)
        return HTMLResponse(
            "<html><body><h1>VoiceNoteTaker Backend Ready</h1>"
            "<p>Run <code>npm run build</code> in <code>frontend/</code> to serve the UI.</p></body></html>"
        )

    return app


app = create_app()


def cli_main() -> None:
    """Entry point for running VoiceNoteTaker strictly on loopback 127.0.0.1."""
    uvicorn.run(
        "voicenotetaker.main:app",
        host=config.APP_HOST,
        port=config.APP_PORT,
        reload=False,
    )


if __name__ == "__main__":
    cli_main()
