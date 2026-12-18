"""FastAPI REST, WebSocket, and static frontend server on 127.0.0.1:8810."""

from __future__ import annotations

import json
import uuid
from contextlib import asynccontextmanager
from typing import Any

import uvicorn
from fastapi import (
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import __version__, config
from .agents.polishing_workflow import BUILTIN_TEMPLATES, PolishingWorkflowService
from .agents.wiki_agent import WikiAgentService
from .audio.clips import save_uploaded_clip
from .models.downloader import ModelDownloadManager
from .models.router import HybridModelRouter, LocalNetworkViolationError
from .teleprompter.engine import TeleprompterEngine
from .teleprompter.matcher import ForgivingTeleprompterMatcher, split_script_sentences
from .wiki.service import PersonalWikiService


class SettingsPatchRequest(BaseModel):
    onboarding_completed: bool | None = None
    ui_language: str | None = None
    speaking_language: str | None = None
    ai_mode: str | None = None
    low_memory_saver: bool | None = None
    use_shared_echolearning_models: bool | None = None
    local_llm_tier: str | None = None
    task_routing: dict[str, dict[str, str]] | None = None


class GeminiKeySaveRequest(BaseModel):
    api_key: str = Field(min_length=1)


class GeminiKeyTestRequest(BaseModel):
    api_key: str | None = None


class ModelDownloadRequest(BaseModel):
    model_ids: list[str] = Field(default_factory=lambda: [config.DEFAULT_LOCAL_LLM_ID])
    include_whisper_tiny: bool = True
    reuse_echolearning: bool = False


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


class RefineDraftRequest(BaseModel):
    speaking_language: str | None = None


class StructureDraftRequest(BaseModel):
    cleaned_draft: str
    template_id: str = "default_hook_middle_end"
    custom_outline: str = ""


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


def create_app(
    *,
    router: HybridModelRouter | None = None,
    wiki_service: PersonalWikiService | None = None,
    polishing_service: PolishingWorkflowService | None = None,
    wiki_agent_service: WikiAgentService | None = None,
    teleprompter_engine: TeleprompterEngine | None = None,
    download_manager: ModelDownloadManager | None = None,
) -> FastAPI:
    """Builds the VoiceNoteTaker FastAPI application."""
    active_router = router or HybridModelRouter()
    active_wiki = wiki_service or PersonalWikiService()
    active_polishing = polishing_service or PolishingWorkflowService(active_router, active_wiki)
    active_wiki_agent = wiki_agent_service or WikiAgentService(active_router, active_wiki)
    active_teleprompter = teleprompter_engine or TeleprompterEngine(active_router)
    active_downloads = download_manager or ModelDownloadManager()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        active_wiki.ensure_initialized()
        yield
        active_teleprompter.stop_whisper_tiny()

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

    @app.get("/api/health")
    async def get_health() -> dict[str, Any]:
        llm_status = await active_router.check_local_llm_health()
        whisper_status = await active_router.check_whisper_health()
        tp_running = active_teleprompter.is_whisper_tiny_running()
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
            },
            "cloud": config.get_gemini_key_status(),
            "hardware": config.detect_hardware(),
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
            reuse_echolearning=req.reuse_echolearning,
        )
        return {"job_id": job.job_id, "status": job.status}

    @app.get("/api/models/download/{job_id}")
    async def get_download_status(job_id: str) -> dict[str, Any]:
        job = active_downloads.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Download job not found.")
        return job.to_dict()

    # --- Templates & Multi-Clip Drafts ---

    @app.get("/api/templates")
    async def get_templates() -> list[dict[str, Any]]:
        return BUILTIN_TEMPLATES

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
            return await active_polishing.add_clip(draft_id, clip_info)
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
        try:
            return await active_polishing.refine(
                draft_id,
                speaking_language=req.speaking_language if req else None,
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
        async def _events():
            yield f"data: {json.dumps({'event': 'progress', 'stage': 'transcribing'})}\n\n"
            try:
                draft = await active_polishing.refine(
                    draft_id,
                    speaking_language=req.speaking_language if req else None,
                )
                yield f"data: {json.dumps({'event': 'token', 'text': draft['stage1_cleaned_draft']})}\n\n"
                yield f"data: {json.dumps({'event': 'paused', 'draft': draft})}\n\n"
            except Exception as exc:
                yield f"data: {json.dumps({'event': 'error', 'detail': str(exc)})}\n\n"

        return StreamingResponse(_events(), media_type="text/event-stream")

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
        async def _events():
            yield f"data: {json.dumps({'event': 'progress', 'stage': 'structuring'})}\n\n"
            try:
                draft = await active_polishing.structure(
                    draft_id,
                    cleaned_draft=req.cleaned_draft,
                    template_id=req.template_id,
                    custom_outline=req.custom_outline,
                )
                yield f"data: {json.dumps({'event': 'token', 'text': draft['stage2_structured_script']})}\n\n"
                yield f"data: {json.dumps({'event': 'paused', 'draft': draft})}\n\n"
            except Exception as exc:
                yield f"data: {json.dumps({'event': 'error', 'detail': str(exc)})}\n\n"

        return StreamingResponse(_events(), media_type="text/event-stream")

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

    @app.post("/api/notes/{note_id}/ingest")
    async def post_ingest_note(note_id: str) -> dict[str, Any]:
        try:
            return await active_wiki.ingest_note(note_id, active_router)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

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

    @app.post("/api/wiki/ask")
    async def post_ask_wiki(req: AskWikiRequest) -> dict[str, Any]:
        try:
            return await active_wiki_agent.ask(
                req.prompt,
                mode=req.mode,
                note_ids=req.note_ids,
            )
        except LocalNetworkViolationError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/wiki/ask/stream")
    async def post_ask_wiki_stream(req: AskWikiRequest) -> StreamingResponse:
        async def _events():
            try:
                async for item in active_wiki_agent.ask_stream(
                    req.prompt,
                    mode=req.mode,
                    note_ids=req.note_ids,
                ):
                    yield f"data: {json.dumps(item)}\n\n"
            except Exception as exc:
                yield f"data: {json.dumps({'event': 'error', 'detail': str(exc)})}\n\n"

        return StreamingResponse(_events(), media_type="text/event-stream")

    # --- Forgiving Teleprompter ---

    @app.post("/api/teleprompter/prepare")
    async def post_teleprompter_prepare(req: TeleprompterPrepareRequest) -> dict[str, Any]:
        sentences = split_script_sentences(req.text, req.language)
        route = active_router.resolve_route("teleprompter")
        tiny_running = False
        engine_name = "manual-fallback"
        if route.provider == "local":
            tiny_running = active_teleprompter.start_whisper_tiny()
            if tiny_running:
                engine_name = "local-whisper-tiny"
        elif config.is_gemini_configured():
            engine_name = "gemini-live"

        return {
            "session_id": f"tp-{uuid.uuid4().hex[:10]}",
            "sentences": [{"index": idx, "text": txt} for idx, txt in enumerate(sentences)],
            "engine": engine_name,
            "whisper_tiny_running": tiny_running,
        }

    @app.post("/api/teleprompter/stop")
    async def post_teleprompter_stop() -> dict[str, bool]:
        active_teleprompter.stop_whisper_tiny()
        return {"stopped": True}

    @app.websocket("/ws/teleprompter")
    async def ws_teleprompter(websocket: WebSocket) -> None:
        await websocket.accept()
        matcher: ForgivingTeleprompterMatcher | None = None
        language = "en"
        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    break
                if message.get("text") is not None:
                    data = json.loads(message["text"])
                    msg_type = data.get("type")
                    if msg_type == "init":
                        raw_sentences = data.get("sentences") or []
                        sentences = [
                            str(item["text"] if isinstance(item, dict) else item)
                            for item in raw_sentences
                            if str(item["text"] if isinstance(item, dict) else item).strip()
                        ]
                        language = str(data.get("language") or "en")
                        start_idx = int(data.get("current_index") or 0)
                        matcher = ForgivingTeleprompterMatcher(
                            sentences, language=language, current_index=start_idx
                        )
                        await websocket.send_json(
                            {
                                "type": "cue",
                                "current_index": matcher.current_index,
                                "next_index": matcher.next_index,
                                "matched_text": sentences[matcher.current_index] if sentences else "",
                                "confidence": 1.0,
                                "off_script": False,
                            }
                        )
                    elif msg_type == "jump" and matcher is not None:
                        cue = matcher.jump(int(data.get("index") or 0))
                        await websocket.send_json({"type": "cue", **cue.to_dict()})
                    elif msg_type == "transcript" and matcher is not None:
                        cue = matcher.process_transcript(str(data.get("text") or ""))
                        await websocket.send_json({"type": "cue", **cue.to_dict()})
                    elif msg_type == "stop":
                        break
                elif message.get("bytes") is not None and matcher is not None:
                    transcript = await active_teleprompter.transcribe_live_chunk(
                        message["bytes"],
                        language,
                        matcher.context_hint(),
                    )
                    if transcript:
                        cue = matcher.process_transcript(transcript)
                        await websocket.send_json({"type": "cue", **cue.to_dict()})
        except WebSocketDisconnect:
            pass
        finally:
            active_teleprompter.stop_whisper_tiny()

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
