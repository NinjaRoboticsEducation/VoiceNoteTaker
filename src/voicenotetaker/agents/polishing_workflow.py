"""ADK 2.x Resumable Multi-Clip Voice Note Polishing Workflow."""

from __future__ import annotations

import logging
import uuid
from collections.abc import AsyncGenerator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from google.adk import Context, Workflow
from google.adk.agents import LlmAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.apps.app import App, ResumabilityConfig
from google.adk.events import Event, EventActions, RequestInput
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import DatabaseSessionService
from google.adk.workflow import START, node
from google.adk.workflow.utils._workflow_hitl_utils import create_request_input_response
from google.genai import types

from .. import config
from ..audio.clips import delete_draft_audio
from ..audio.stt import transcribe_audio_file
from ..models.router import HybridModelRouter
from ..wiki.service import PersonalWikiService

logger = logging.getLogger("voicenotetaker.polishing")

APP_NAME = "VoiceNoteTaker"
DEFAULT_USER_ID = "creator"

BUILTIN_TEMPLATES: list[dict[str, Any]] = [
    {
        "id": "default_hook_middle_end",
        "name": "Default (Hook -> Middle -> Ending)",
        "description": "Balanced presentation script: Opening (Hook), Middle (Detailed Explanation), Ending (Summary).",
        "sections": [
            "Opening (Hook)",
            "Middle (Detailed Explanation of Topics)",
            "Ending (Summary)",
        ],
    },
    {
        "id": "youtube_tutorial",
        "name": "YouTube Tutorial",
        "description": "Step-by-step educational creator video with setup, walkthrough, pitfalls, and CTA.",
        "sections": [
            "Hook & Problem",
            "Prerequisites & Setup",
            "Step-by-Step Walkthrough",
            "Pro Tips & Common Pitfalls",
            "Recap & Call to Action",
        ],
    },
    {
        "id": "reporting_asset_overview",
        "name": "Reporting / Asset Overview",
        "description": "Clear briefing format for updates, portfolio reviews, or gear/project overviews.",
        "sections": [
            "Executive Summary",
            "Key Highlights & Metrics",
            "Detailed Breakdown",
            "Risks & Next Steps",
        ],
    },
    {
        "id": "short_form_60s",
        "name": "Short-Form Video (60s)",
        "description": "Tight vertical script for YouTube Shorts, Reels, or TikTok under 60 seconds.",
        "sections": [
            "0-5s Pattern Interrupt Hook",
            "5-45s Core Value Beat",
            "45-60s Punchline & CTA",
        ],
    },
    {
        "id": "storytelling",
        "name": "Storytelling",
        "description": "Narrative arc built around tension, turning point, and memorable lesson.",
        "sections": [
            "Setting & Stakes",
            "Inciting Challenge",
            "Turning Point",
            "Resolution & Takeaway",
        ],
    },
    {
        "id": "custom",
        "name": "Custom Outline",
        "description": "Provide your own section headings or outline structure.",
        "sections": [],
    },
]

LANGUAGE_LABELS = {
    "en": "English",
    "ja": "Japanese (日本語)",
    "zh-Hant": "Traditional Chinese (繁體中文)",
    "zh-Hans": "Simplified Chinese (简体中文)",
}


def _utc_now() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _template_sections_text(template_id: str, custom_outline: str = "") -> str:
    if template_id == "custom" and custom_outline.strip():
        return custom_outline.strip()
    for tpl in BUILTIN_TEMPLATES:
        if tpl["id"] == template_id and tpl["sections"]:
            return "\n".join(f"- {sec}" for sec in tpl["sections"])
    return "\n".join(f"- {sec}" for sec in BUILTIN_TEMPLATES[0]["sections"])


def _before_polishing_agent(callback_context: CallbackContext) -> types.Content | None:
    """ADK 2.x BeforeAgentCallback (replaces legacy _run_async_impl hooks)."""
    trace = list(callback_context.state.get("agent_trace") or [])
    trace.append({"agent": callback_context.agent_name, "event": "start", "at": _utc_now()})
    callback_context.state["agent_trace"] = trace[-20:]
    return None


def _after_polishing_agent(callback_context: CallbackContext) -> types.Content | None:
    """ADK 2.x AfterAgentCallback (replaces legacy _run_async_impl hooks)."""
    trace = list(callback_context.state.get("agent_trace") or [])
    trace.append({"agent": callback_context.agent_name, "event": "complete", "at": _utc_now()})
    callback_context.state["agent_trace"] = trace[-20:]
    return None


def _cleanup_before_model(
    callback_context: CallbackContext, llm_request: LlmRequest
) -> LlmResponse | None:
    """Injects the raw transcript cleanly into the LLM request without curly-brace template risk."""
    lang = str(callback_context.state.get("speaking_language") or "en")
    raw_transcript = str(callback_context.state.get("stage1_raw_transcript") or "")
    lang_label = LANGUAGE_LABELS.get(lang, lang)
    prompt = (
        f"Language: {lang_label} ({lang}).\n"
        "Clean up the following stitched voice transcript. Remove filler words (um, uh, ah, あの, えっと, 那個, 然後), "
        "fix speech-to-text typos and punctuation, and keep 100% of the speaker's original ideas, facts, and tone.\n"
        "Return ONLY the cleaned draft text in the same language and script.\n\n"
        f"Raw Transcript:\n{raw_transcript}"
    )
    llm_request.contents = [types.Content(role="user", parts=[types.Part(text=prompt)])]
    return None


def _structure_before_model(
    callback_context: CallbackContext, llm_request: LlmRequest
) -> LlmResponse | None:
    """Injects the cleaned draft and chosen template outline into the structuring LLM request."""
    lang = str(callback_context.state.get("speaking_language") or "en")
    cleaned = str(callback_context.state.get("stage1_cleaned_draft") or "")
    template_id = str(callback_context.state.get("template_id") or "default_hook_middle_end")
    custom_outline = str(callback_context.state.get("custom_outline") or "")
    sections = _template_sections_text(template_id, custom_outline)
    lang_label = LANGUAGE_LABELS.get(lang, lang)
    prompt = (
        f"Language: {lang_label} ({lang}).\n"
        "Reorganize and polish the cleaned draft below into a camera-ready presentation script following these exact sections:\n"
        f"{sections}\n\n"
        "Keep every factual point complete and authentic. Output clean Markdown headings for each section.\n\n"
        f"Cleaned Draft:\n{cleaned}"
    )
    llm_request.contents = [types.Content(role="user", parts=[types.Part(text=prompt)])]
    return None


def build_polishing_workflow(
    router: HybridModelRouter,
    wiki_service: PersonalWikiService,
    *,
    cleanup_model: BaseLlm | None = None,
    structure_model: BaseLlm | None = None,
) -> Workflow:
    """Builds the ADK 2.x resumable multi-clip voice note polishing Workflow graph."""

    @node
    async def prepare_clips(ctx: Context, node_input: Any) -> dict[str, Any]:
        draft = dict(ctx.state.get("draft") or {})
        clips = list(draft.get("clips") or [])
        clips.sort(key=lambda c: int(c.get("order", 0)))
        if not clips and not str(ctx.state.get("stage1_raw_transcript") or "").strip():
            raise ValueError("No voice clips recorded for this draft.")
        verified_paths: list[str] = []
        for clip in clips:
            clip_path = Path(str(clip.get("path") or ""))
            if not clip_path.is_file():
                raise FileNotFoundError(f"Audio clip missing on disk: {clip.get('filename')}")
            verified_paths.append(str(clip_path))
        ctx.state["ordered_clip_paths"] = verified_paths
        ctx.state["speaking_language"] = str(draft.get("speaking_language") or "en")
        return {"clip_count": len(verified_paths)}

    @node
    async def transcribe_clips(ctx: Context, node_input: Any) -> dict[str, Any]:
        clip_paths = list(ctx.state.get("ordered_clip_paths") or [])
        lang = str(ctx.state.get("speaking_language") or "en")
        if clip_paths:
            parts: list[str] = []
            for raw_path in clip_paths:
                text = await transcribe_audio_file(Path(raw_path), lang, router)
                if text:
                    parts.append(text.strip())
            stitched = "\n\n".join(parts).strip()
        else:
            stitched = str(ctx.state.get("stage1_raw_transcript") or "").strip()
        ctx.state["stage1_raw_transcript"] = stitched
        draft = dict(ctx.state.get("draft") or {})
        draft["stage1_raw_transcript"] = stitched
        draft["updated_at"] = _utc_now()
        ctx.state["draft"] = draft
        return {"raw_transcript": stitched}

    cleanup_agent = LlmAgent(
        name="cleanup_agent",
        model=cleanup_model or router.get_adk_model("cleanup"),
        instruction=(
            "You are a careful script editor. Clean voice transcripts while preserving 100% of the creator's meaning, "
            "wording style, and target language/script."
        ),
        output_key="stage1_cleaned_draft",
        before_agent_callback=_before_polishing_agent,
        after_agent_callback=_after_polishing_agent,
        before_model_callback=_cleanup_before_model,
    )

    @node(rerun_on_resume=True)
    async def stage1_review_gate(ctx: Context, node_input: Any) -> AsyncGenerator[RequestInput, None]:
        draft = dict(ctx.state.get("draft") or {})
        cleaned = str(ctx.state.get("stage1_cleaned_draft") or draft.get("stage1_raw_transcript") or "").strip()
        draft["stage1_cleaned_draft"] = cleaned
        draft["status"] = "awaiting_stage1_review"
        draft["updated_at"] = _utc_now()
        ctx.state["draft"] = draft

        iid = "stage1_review"
        if iid not in ctx.resume_inputs:
            yield RequestInput(
                interrupt_id=iid,
                message="Edit your Raw Cleaned Draft, then choose Save Directly or Polish with a Structure Template.",
                payload={
                    "stage": "stage1_review",
                    "cleaned_draft": cleaned,
                    "raw_transcript": ctx.state.get("stage1_raw_transcript", ""),
                },
            )
            return

        resp = ctx.resume_inputs[iid] or {}
        edited_draft = str(resp.get("cleaned_draft") or cleaned).strip()
        ctx.state["stage1_cleaned_draft"] = edited_draft
        draft["stage1_cleaned_draft"] = edited_draft
        action = str(resp.get("action") or "structure")
        if action == "save_direct":
            ctx.state["final_script"] = edited_draft
            ctx.state["final_title"] = str(resp.get("title") or draft.get("title") or "Untitled Voice Note")
            ctx.state["template_used"] = "raw_cleaned_draft"
            ctx.state["final_tags"] = list(resp.get("tags") or draft.get("tags") or [])
            ctx.state["final_summary"] = str(resp.get("summary") or draft.get("summary") or "")
            ctx.state["draft"] = draft
            ctx.route = "save_direct"
            return

        template_id = str(resp.get("template_id") or "default_hook_middle_end")
        custom_outline = str(resp.get("custom_outline") or "")
        ctx.state["template_id"] = template_id
        ctx.state["custom_outline"] = custom_outline
        draft["template_id"] = template_id
        draft["custom_outline"] = custom_outline
        ctx.state["draft"] = draft
        ctx.route = "structure"

    structure_agent = LlmAgent(
        name="structure_agent",
        model=structure_model or router.get_adk_model("structuring"),
        instruction=(
            "You are a presentation script coach. Reorganize drafts into clear spoken presentation scripts "
            "following the requested section outline without dropping factual details."
        ),
        output_key="stage2_structured_script",
        before_agent_callback=_before_polishing_agent,
        after_agent_callback=_after_polishing_agent,
        before_model_callback=_structure_before_model,
    )

    @node(rerun_on_resume=True)
    async def stage2_review_gate(ctx: Context, node_input: Any) -> AsyncGenerator[RequestInput, None]:
        draft = dict(ctx.state.get("draft") or {})
        structured = str(ctx.state.get("stage2_structured_script") or "").strip()
        draft["stage2_structured_script"] = structured
        draft["status"] = "awaiting_stage2_review"
        draft["updated_at"] = _utc_now()
        ctx.state["draft"] = draft

        attempt = int(ctx.state.get("stage2_attempt") or 1)
        iid = f"stage2_review_{attempt}"
        if iid not in ctx.resume_inputs:
            yield RequestInput(
                interrupt_id=iid,
                message="Review and edit your structured script before saving to raw/notes/.",
                payload={
                    "stage": "stage2_review",
                    "structured_script": structured,
                    "template_id": ctx.state.get("template_id", "default_hook_middle_end"),
                },
            )
            return

        resp = ctx.resume_inputs[iid] or {}
        action = str(resp.get("action") or "confirm")
        if action == "retry_template":
            ctx.state["stage2_attempt"] = attempt + 1
            new_tpl = str(resp.get("template_id") or ctx.state.get("template_id") or "default_hook_middle_end")
            new_outline = str(resp.get("custom_outline") or "")
            ctx.state["template_id"] = new_tpl
            ctx.state["custom_outline"] = new_outline
            draft["template_id"] = new_tpl
            draft["custom_outline"] = new_outline
            if resp.get("cleaned_draft"):
                cleaned_val = str(resp["cleaned_draft"]).strip()
                ctx.state["stage1_cleaned_draft"] = cleaned_val
                draft["stage1_cleaned_draft"] = cleaned_val
            draft["updated_at"] = _utc_now()
            ctx.state["draft"] = draft
            ctx.route = "retry_template"
            return

        ctx.state["final_script"] = str(resp.get("final_script") or structured).strip()
        ctx.state["final_title"] = str(resp.get("title") or draft.get("title") or "Untitled Voice Note")
        ctx.state["template_used"] = str(resp.get("template_used") or ctx.state.get("template_id") or "default_hook_middle_end")
        ctx.state["final_tags"] = list(resp.get("tags") or draft.get("tags") or [])
        ctx.state["final_summary"] = str(resp.get("summary") or draft.get("summary") or "")
        ctx.route = "confirm"

    @node
    async def finalize_and_save_raw(ctx: Context, node_input: Any) -> dict[str, Any]:
        draft = dict(ctx.state.get("draft") or {})
        draft_id = str(draft.get("draft_id") or "")
        lang = str(ctx.state.get("speaking_language") or draft.get("speaking_language") or "en")
        result = wiki_service.save_note(
            title=str(ctx.state.get("final_title") or draft.get("title") or "Untitled Voice Note"),
            final_script=str(ctx.state.get("final_script") or draft.get("stage2_structured_script") or draft.get("stage1_cleaned_draft") or ""),
            language=lang,
            template_used=str(ctx.state.get("template_used") or "default_hook_middle_end"),
            tags=list(ctx.state.get("final_tags") or draft.get("tags") or []),
            summary=str(ctx.state.get("final_summary") or draft.get("summary") or ""),
            draft_id=draft_id,
        )
        draft["status"] = "finalized"
        draft["clips"] = []
        draft["finalized_note_id"] = result["note"]["id"]
        draft["updated_at"] = _utc_now()
        ctx.state["draft"] = draft
        ctx.state["finalize_result"] = result
        return result

    return Workflow(
        name="voice_note_polishing_workflow",
        edges=[
            (START, prepare_clips),
            (prepare_clips, transcribe_clips),
            (transcribe_clips, cleanup_agent),
            (cleanup_agent, stage1_review_gate),
            (stage1_review_gate, {"save_direct": finalize_and_save_raw, "structure": structure_agent}),
            (structure_agent, stage2_review_gate),
            (stage2_review_gate, {"confirm": finalize_and_save_raw, "retry_template": structure_agent}),
        ],
    )


class PolishingWorkflowService:
    """Durable ADK 2.x App + DatabaseSessionService runner for multi-clip voice drafts."""

    def __init__(
        self,
        router: HybridModelRouter,
        wiki_service: PersonalWikiService,
        *,
        db_path: Path | None = None,
        cleanup_model: BaseLlm | None = None,
        structure_model: BaseLlm | None = None,
    ) -> None:
        self.router = router
        self.wiki_service = wiki_service
        self._explicit_db_path = db_path
        self._cleanup_model = cleanup_model
        self._structure_model = structure_model
        self._session_services: dict[str, DatabaseSessionService] = {}

    def _db_path(self) -> Path:
        path = self._explicit_db_path or config.get_sessions_db_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def _session_service(self) -> DatabaseSessionService:
        db_path = str(self._db_path().resolve())
        if db_path not in self._session_services:
            self._session_services[db_path] = DatabaseSessionService(
                db_url=f"sqlite+aiosqlite:///{db_path}"
            )
        return self._session_services[db_path]

    def _build_runner(self) -> Runner:
        workflow = build_polishing_workflow(
            self.router,
            self.wiki_service,
            cleanup_model=self._cleanup_model,
            structure_model=self._structure_model,
        )
        adk_app = App(
            name=APP_NAME,
            root_agent=workflow,
            resumability_config=ResumabilityConfig(is_resumable=True),
        )
        return Runner(app=adk_app, session_service=self._session_service())

    @staticmethod
    def _serialize_draft(session_state: dict[str, Any]) -> dict[str, Any]:
        draft = dict(session_state.get("draft") or {})
        clips = [
            {
                "clip_id": c["clip_id"],
                "filename": c["filename"],
                "order": int(c.get("order", idx)),
                "duration_seconds": float(c.get("duration_seconds", 0.0)),
                "size_bytes": int(c.get("size_bytes", 0)),
            }
            for idx, c in enumerate(draft.get("clips") or [])
        ]
        clips.sort(key=lambda c: c["order"])
        return {
            "draft_id": draft.get("draft_id", ""),
            "session_id": draft.get("session_id", draft.get("draft_id", "")),
            "title": draft.get("title", "Untitled Voice Note"),
            "speaking_language": draft.get("speaking_language", "en"),
            "status": draft.get("status", "recording"),
            "clips": clips,
            "stage1_raw_transcript": draft.get("stage1_raw_transcript", ""),
            "stage1_cleaned_draft": draft.get("stage1_cleaned_draft", ""),
            "template_id": draft.get("template_id", "default_hook_middle_end"),
            "custom_outline": draft.get("custom_outline", ""),
            "stage2_structured_script": draft.get("stage2_structured_script", ""),
            "tags": list(draft.get("tags") or []),
            "summary": draft.get("summary", ""),
            "finalized_note_id": draft.get("finalized_note_id"),
            "updated_at": draft.get("updated_at", _utc_now()),
        }

    async def _set_session_state(self, session_id: str, state_delta: dict[str, Any]) -> dict[str, Any]:
        ss = self._session_service()
        session = await ss.get_session(
            app_name=APP_NAME, user_id=DEFAULT_USER_ID, session_id=session_id
        )
        if session is None:
            raise FileNotFoundError(f"Draft '{session_id}' not found.")
        event = Event(
            invocation_id=f"state-{uuid.uuid4().hex[:8]}",
            author="user",
            actions=EventActions(state_delta=state_delta),
        )
        await ss.append_event(session, event)
        updated = await ss.get_session(
            app_name=APP_NAME, user_id=DEFAULT_USER_ID, session_id=session_id
        )
        return dict(updated.state if updated else {})

    async def create_draft(
        self, *, speaking_language: str = "en", title: str = ""
    ) -> dict[str, Any]:
        if speaking_language not in config.SUPPORTED_LANGUAGES:
            raise ValueError(f"Unsupported speaking_language: {speaking_language}")
        draft_id = f"draft-{uuid.uuid4().hex[:10]}"
        now = _utc_now()
        draft_data: dict[str, Any] = {
            "draft_id": draft_id,
            "session_id": draft_id,
            "title": title.strip() or "Untitled Voice Note",
            "speaking_language": speaking_language,
            "status": "recording",
            "clips": [],
            "stage1_raw_transcript": "",
            "stage1_cleaned_draft": "",
            "template_id": "default_hook_middle_end",
            "custom_outline": "",
            "stage2_structured_script": "",
            "tags": [],
            "summary": "",
            "finalized_note_id": None,
            "updated_at": now,
        }
        ss = self._session_service()
        session = await ss.create_session(
            app_name=APP_NAME,
            user_id=DEFAULT_USER_ID,
            session_id=draft_id,
            state={"draft": draft_data},
        )
        return self._serialize_draft(session.state)

    async def list_drafts(self) -> list[dict[str, Any]]:
        ss = self._session_service()
        resp = await ss.list_sessions(app_name=APP_NAME, user_id=DEFAULT_USER_ID)
        drafts: list[dict[str, Any]] = []
        for sess in resp.sessions:
            full = await ss.get_session(
                app_name=APP_NAME, user_id=DEFAULT_USER_ID, session_id=sess.id
            )
            if full and isinstance(full.state.get("draft"), dict):
                drafts.append(self._serialize_draft(full.state))
        drafts.sort(key=lambda d: str(d.get("updated_at", "")), reverse=True)
        return drafts

    async def get_draft(self, draft_id: str) -> dict[str, Any]:
        ss = self._session_service()
        session = await ss.get_session(
            app_name=APP_NAME, user_id=DEFAULT_USER_ID, session_id=draft_id
        )
        if session is None or not isinstance(session.state.get("draft"), dict):
            raise FileNotFoundError(f"Draft '{draft_id}' not found.")
        return self._serialize_draft(session.state)

    async def get_raw_draft_state(self, draft_id: str) -> dict[str, Any]:
        ss = self._session_service()
        session = await ss.get_session(
            app_name=APP_NAME, user_id=DEFAULT_USER_ID, session_id=draft_id
        )
        if session is None:
            raise FileNotFoundError(f"Draft '{draft_id}' not found.")
        return dict(session.state)

    async def update_draft(self, draft_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        state = await self.get_raw_draft_state(draft_id)
        draft = dict(state.get("draft") or {})
        for field in (
            "title",
            "speaking_language",
            "stage1_cleaned_draft",
            "stage2_structured_script",
            "template_id",
            "custom_outline",
            "tags",
            "summary",
        ):
            if field in patch and patch[field] is not None:
                draft[field] = patch[field]
        if draft.get("speaking_language") not in config.SUPPORTED_LANGUAGES:
            raise ValueError(f"Unsupported speaking_language: {draft.get('speaking_language')}")
        draft["updated_at"] = _utc_now()
        delta: dict[str, Any] = {"draft": draft}
        if "stage1_cleaned_draft" in patch and patch["stage1_cleaned_draft"] is not None:
            delta["stage1_cleaned_draft"] = patch["stage1_cleaned_draft"]
        if "stage2_structured_script" in patch and patch["stage2_structured_script"] is not None:
            delta["stage2_structured_script"] = patch["stage2_structured_script"]
        new_state = await self._set_session_state(draft_id, delta)
        return self._serialize_draft(new_state)

    async def add_clip(self, draft_id: str, clip_info: dict[str, Any]) -> dict[str, Any]:
        state = await self.get_raw_draft_state(draft_id)
        draft = dict(state.get("draft") or {})
        clips = list(draft.get("clips") or [])
        clip_info["order"] = len(clips)
        clips.append(clip_info)
        draft["clips"] = clips
        draft["updated_at"] = _utc_now()
        new_state = await self._set_session_state(draft_id, {"draft": draft})
        return self._serialize_draft(new_state)

    async def reorder_clips(self, draft_id: str, clip_ids: list[str]) -> dict[str, Any]:
        state = await self.get_raw_draft_state(draft_id)
        draft = dict(state.get("draft") or {})
        clips_by_id = {c["clip_id"]: dict(c) for c in (draft.get("clips") or [])}
        reordered: list[dict[str, Any]] = []
        for idx, cid in enumerate(clip_ids):
            if cid in clips_by_id:
                item = clips_by_id.pop(cid)
                item["order"] = idx
                reordered.append(item)
        for item in clips_by_id.values():
            item["order"] = len(reordered)
            reordered.append(item)
        draft["clips"] = reordered
        draft["updated_at"] = _utc_now()
        new_state = await self._set_session_state(draft_id, {"draft": draft})
        return self._serialize_draft(new_state)

    async def delete_clip(self, draft_id: str, clip_id: str) -> dict[str, Any]:
        state = await self.get_raw_draft_state(draft_id)
        draft = dict(state.get("draft") or {})
        kept: list[dict[str, Any]] = []
        removed_filename: str | None = None
        for clip in draft.get("clips") or []:
            if clip["clip_id"] == clip_id:
                removed_filename = str(clip.get("filename") or "")
            else:
                kept.append(dict(clip))
        for idx, clip in enumerate(kept):
            clip["order"] = idx
        draft["clips"] = kept
        draft["updated_at"] = _utc_now()
        new_state = await self._set_session_state(draft_id, {"draft": draft})
        if removed_filename:
            from ..audio.clips import delete_clip_file

            delete_clip_file(draft_id, removed_filename)
        return self._serialize_draft(new_state)

    async def delete_draft(self, draft_id: str) -> None:
        delete_draft_audio(draft_id)
        ss = self._session_service()
        await ss.delete_session(app_name=APP_NAME, user_id=DEFAULT_USER_ID, session_id=draft_id)

    async def get_clip_path(self, draft_id: str, clip_id: str) -> Path:
        state = await self.get_raw_draft_state(draft_id)
        draft = dict(state.get("draft") or {})
        for clip in draft.get("clips") or []:
            if clip["clip_id"] == clip_id:
                p = Path(str(clip.get("path") or ""))
                if p.is_file():
                    return p
        raise FileNotFoundError(f"Clip '{clip_id}' not found.")

    async def refine(
        self, draft_id: str, *, speaking_language: str | None = None
    ) -> dict[str, Any]:
        """Runs ADK Workflow Stage 1: prepare_clips -> transcribe_clips -> cleanup_agent -> RequestInput #1."""
        if speaking_language:
            await self.update_draft(draft_id, {"speaking_language": speaking_language})

        runner = self._build_runner()
        invocation_id: str | None = None
        interrupt_id: str | None = None

        async for ev in runner.run_async(
            user_id=DEFAULT_USER_ID,
            session_id=draft_id,
            new_message=types.Content(role="user", parts=[types.Part(text="refine")]),
        ):
            if ev.invocation_id:
                invocation_id = ev.invocation_id
            if ev.long_running_tool_ids:
                interrupt_id = next(iter(ev.long_running_tool_ids))

        await self._set_session_state(
            draft_id,
            {
                "pending_invocation_id": invocation_id,
                "pending_interrupt_id": interrupt_id,
            },
        )
        return await self.get_draft(draft_id)

    async def structure(
        self,
        draft_id: str,
        *,
        cleaned_draft: str,
        template_id: str = "default_hook_middle_end",
        custom_outline: str = "",
    ) -> dict[str, Any]:
        """Resumes ADK Workflow past RequestInput #1 (or loops Stage 2) into structure_agent -> RequestInput #2."""
        state = await self.get_raw_draft_state(draft_id)
        inv_id = state.get("pending_invocation_id")
        int_id = state.get("pending_interrupt_id")
        if not inv_id or not int_id:
            raise ValueError("Draft must complete Stage 1 refinement before structuring.")

        action = "retry_template" if str(int_id).startswith("stage2_review") else "structure"
        payload = {
            "action": action,
            "cleaned_draft": cleaned_draft,
            "template_id": template_id,
            "custom_outline": custom_outline,
        }

        runner = self._build_runner()
        next_inv_id = inv_id
        next_int_id: str | None = None
        async for ev in runner.run_async(
            user_id=DEFAULT_USER_ID,
            session_id=draft_id,
            invocation_id=str(inv_id),
            new_message=types.Content(
                role="user",
                parts=[create_request_input_response(str(int_id), payload)],
            ),
        ):
            if ev.invocation_id:
                next_inv_id = ev.invocation_id
            if ev.long_running_tool_ids:
                next_int_id = next(iter(ev.long_running_tool_ids))

        await self._set_session_state(
            draft_id,
            {
                "pending_invocation_id": next_inv_id,
                "pending_interrupt_id": next_int_id,
            },
        )
        return await self.get_draft(draft_id)

    async def finalize(
        self,
        draft_id: str,
        *,
        title: str,
        final_script: str,
        template_used: str | None = None,
        tags: list[str] | None = None,
        summary: str | None = None,
    ) -> dict[str, Any]:
        """Resumes ADK Workflow into finalize_and_save_raw: writes raw/notes/<id>.md (0444) and deletes temp audio."""
        state = await self.get_raw_draft_state(draft_id)
        inv_id = state.get("pending_invocation_id")
        int_id = state.get("pending_interrupt_id")
        draft = dict(state.get("draft") or {})

        if inv_id and int_id:
            action = "save_direct" if int_id == "stage1_review" else "confirm"
            payload = {
                "action": action,
                "cleaned_draft": final_script,
                "final_script": final_script,
                "title": title,
                "template_used": template_used or draft.get("template_id") or "raw_cleaned_draft",
                "tags": tags or draft.get("tags") or [],
                "summary": summary or draft.get("summary") or "",
            }
            runner = self._build_runner()
            async for _ev in runner.run_async(
                user_id=DEFAULT_USER_ID,
                session_id=draft_id,
                invocation_id=str(inv_id),
                new_message=types.Content(
                    role="user",
                    parts=[create_request_input_response(str(int_id), payload)],
                ),
            ):
                pass
            updated_state = await self.get_raw_draft_state(draft_id)
            result = updated_state.get("finalize_result")
            if isinstance(result, dict):
                await self._set_session_state(
                    draft_id,
                    {"pending_invocation_id": None, "pending_interrupt_id": None},
                )
                return result

        # Direct fallback when finalizing an un-refined text draft
        result = self.wiki_service.save_note(
            title=title,
            final_script=final_script,
            language=str(draft.get("speaking_language") or "en"),
            template_used=template_used or str(draft.get("template_id") or "raw_cleaned_draft"),
            tags=tags or list(draft.get("tags") or []),
            summary=summary or str(draft.get("summary") or ""),
            draft_id=draft_id,
        )
        draft["status"] = "finalized"
        draft["clips"] = []
        draft["finalized_note_id"] = result["note"]["id"]
        draft["updated_at"] = _utc_now()
        await self._set_session_state(draft_id, {"draft": draft})
        return result
