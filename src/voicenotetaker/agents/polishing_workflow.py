"""ADK 2.x Resumable Multi-Clip Voice Note Polishing Workflow."""

from __future__ import annotations

import hashlib
import inspect
import logging
import re
import time
import uuid
from collections.abc import AsyncGenerator, Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from google.adk import Context, Workflow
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
from ..audio.chinese import normalize_chinese_script
from ..audio.chunker import cleanup_chunks, split_audio_into_chunks
from ..audio.clips import delete_draft_audio
from ..audio.stt import transcribe_audio_file
from ..models.router import HybridModelRouter
from ..templates_store import BUILTIN_TEMPLATES, get_template
from ..wiki.service import PersonalWikiService

logger = logging.getLogger("voicenotetaker.polishing")

APP_NAME = "VoiceNoteTaker"
DEFAULT_USER_ID = "creator"
CLEANUP_TARGET_WORDS = 800
CLEANUP_TARGET_CJK_CHARS = 1600
ProgressCallback = Callable[[dict[str, Any]], Awaitable[None]]
CheckpointCallback = Callable[[str, dict[str, Any]], Awaitable[None]]

LANGUAGE_LABELS = {
    "en": "English",
    "ja": "Japanese (日本語)",
    "zh-Hant": "Traditional Chinese (繁體中文)",
    "zh-Hans": "Simplified Chinese (简体中文)",
}

_CJK_CHAR_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")

SPOKEN_SCRIPT_STYLE_RULES = (
    "SPOKEN PRESENTATION STYLE RULES (WRITE FOR THE EAR, NOT THE PAGE):\n"
    "1. Produce natural, plain, conversational spoken prose meant to be read aloud directly to an audience "
    "('you', 'we', natural spoken rhythm). Keep sentences clear and breathable (typically 12-25 English words, "
    "or natural spoken clauses in Japanese/Chinese).\n"
    "2. NO AI note-taking formatting or stiff written phrasing:\n"
    "   - Never use dash or colon definitions (e.g., avoid 'VoiceNoteTaker – An AI note-taking tool', "
    "'Visual Moats: A unique style', or 'Step 1 — Install'). Write complete spoken clauses instead.\n"
    "   - Never emit fragmented bullet lists or bold lead-in labels in spoken prose (e.g., avoid "
    "'- **Fast Setup:** Runs locally in minutes.'). Convert lists into flowing spoken sentences with "
    "natural verbal signposts ('First, ...', 'Second, ...', 'Next, ...', 'And finally, ...').\n"
    "   - Never use slash pairs ('fast/accurate', 'and/or') or scatter inline **bold**/*italic* clutter "
    "inside spoken sentences. Spell them out naturally ('fast and accurate', 'or').\n"
    "3. Language-specific spoken rewrite examples:\n"
    "   - English (en): Avoid 'VoiceNoteTaker – An AI note-taking tool' -> "
    "Write 'VoiceNoteTaker, which is an AI note-taking tool.'\n"
    "   - Japanese (ja): Use natural spoken です・ます phrasing. Avoid 'VoiceNoteTaker — AIノートツール' "
    "or '・特徴：高速' -> Write 'VoiceNoteTakerは、AIを活用したノート作成ツールです。'\n"
    "   - Traditional Chinese (zh-Hant): Use natural spoken phrasing (台灣常用口語講稿風格). "
    "Avoid 'VoiceNoteTaker — AI 筆記工具' or '重點一：速度' -> "
    "Write 'VoiceNoteTaker 是一款 AI 筆記工具，第一個重點就是它的速度很快。'\n"
    "   - Simplified Chinese (zh-Hans): Use natural spoken phrasing. "
    "Avoid 'VoiceNoteTaker — AI 笔记工具' or '重点一：速度' -> "
    "Write 'VoiceNoteTaker 是一款 AI 笔记工具，第一个重点就是它的速度很快。'\n"
    "4. Clean separation of annotations vs. spoken lines:\n"
    "   - Put section headings ONLY on dedicated Markdown heading lines (e.g., '## Opening Hook').\n"
    "   - If the draft or outline calls for a stage hint or slide reminder, put it ONLY on its own "
    "dedicated cue line ('[Cue: ...]' or '> Hint: ...') — NEVER inline inside a spoken sentence.\n"
    "5. Preserve 100% of the speaker's facts, numbers, names, and authentic voice. Never invent facts."
)

_DEFAULT_SPEAKING_STYLE = (
    "Natural, conversational spoken presentation script written to be read aloud smoothly to an audience."
)

_DEDICATED_CUE_PREFIX_RE = re.compile(
    r"^(?:cue|hint|tip|note|visual|slide|b-?roll|stage\s+direction|tone|delivery|pacing)\s*[:：]|"
    r"^(?:提示|備註|备注|演出|ヒント|メモ|スライド)\s*[:：]",
    re.IGNORECASE,
)
_WHOLE_LINE_BRACKET_RE = re.compile(
    r"^(?:\[[^\[\]\r\n]+\]|\([^()\r\n]+\)|【[^【】\r\n]+】|（[^（）\r\n]+）)$"
)
_HR_LINE_RE = re.compile(r"^(?:---|\*\*\*|___)\s*$")
_INLINE_BOLD_STAR_RE = re.compile(r"\*\*([^*\r\n]+?)\*\*")
_INLINE_BOLD_UNDER_RE = re.compile(r"__([^_\r\n]+?)__")
_PROSE_BULLET_PREFIX_RE = re.compile(r"^[-*+]\s+")


def _is_preserved_annotation_line(stripped: str) -> bool:
    if not stripped:
        return True
    if stripped.startswith("#") or stripped.startswith(">"):
        return True
    if _HR_LINE_RE.match(stripped):
        return True
    if _WHOLE_LINE_BRACKET_RE.match(stripped):
        return True
    if _DEDICATED_CUE_PREFIX_RE.match(stripped):
        return True
    return False


def _clean_spoken_script_formatting(text: str) -> str:
    """Gently strips stray inline **bold**/__bold__ and bare prose bullets without touching headings, cues, or facts."""
    if not text:
        return text
    cleaned_lines: list[str] = []
    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if _is_preserved_annotation_line(stripped):
            cleaned_lines.append(raw_line)
            continue
        # Preserve standalone bold-only title lines (treated as headings by teleprompter classifier)
        if re.fullmatch(r"(?:\*\*[^*\r\n]+?\*\*|__[^_\r\n]+?__)", stripped):
            cleaned_lines.append(raw_line)
            continue
        line = _PROSE_BULLET_PREFIX_RE.sub("", stripped)
        line = _INLINE_BOLD_STAR_RE.sub(r"\1", line)
        line = _INLINE_BOLD_UNDER_RE.sub(r"\1", line)
        cleaned_lines.append(line)
    return "\n".join(cleaned_lines)


class _DeferredUnreachableLlm(BaseLlm):
    """Placeholder BaseLlm so unused workflow nodes never trigger eager model resolution."""

    model: str = "deferred-unused"

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        raise RuntimeError("Deferred unused workflow model should not be invoked in this step.")
        yield  # pragma: no cover


def _utc_now() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _template_sections_text(template_id: str, custom_outline: str = "") -> str:
    if template_id == "custom" and custom_outline.strip():
        return custom_outline.strip()
    tpl = get_template(template_id)
    if tpl and tpl.get("sections"):
        return "\n".join(f"- {sec}" for sec in tpl["sections"])
    default_tpl = get_template("default_hook_middle_end")
    sections = default_tpl["sections"] if default_tpl and default_tpl.get("sections") else BUILTIN_TEMPLATES[0]["sections"]
    return "\n".join(f"- {sec}" for sec in sections)


def _template_speaking_style_text(template_id: str) -> str:
    tpl = get_template(template_id)
    if tpl and str(tpl.get("speaking_style") or "").strip():
        return str(tpl["speaking_style"]).strip()
    default_tpl = get_template("default_hook_middle_end")
    if default_tpl and str(default_tpl.get("speaking_style") or "").strip():
        return str(default_tpl["speaking_style"]).strip()
    return _DEFAULT_SPEAKING_STYLE


def split_text_into_segments(
    text: str,
    *,
    target_words: int = 800,
    target_cjk_chars: int = 1800,
) -> list[str]:
    """Splits long transcripts into ~800-word (or ~1800-CJK-char) segments at paragraph/sentence boundaries."""
    cleaned = text.strip()
    if not cleaned:
        return []

    cjk_count = len(_CJK_CHAR_RE.findall(cleaned))
    is_cjk_dominant = cjk_count > max(40, len(cleaned) // 3)

    if is_cjk_dominant:
        if len(cleaned) <= target_cjk_chars:
            return [cleaned]
        units = re.split(r"(\n\n+|(?<=[。！？!?]))", cleaned)
        segments: list[str] = []
        buf = ""
        for piece in units:
            if not piece:
                continue
            if buf and len(buf) + len(piece) > target_cjk_chars:
                segments.append(buf.strip())
                buf = piece
            else:
                buf += piece
        if buf.strip():
            segments.append(buf.strip())
        return segments or [cleaned]

    words = cleaned.split()
    if len(words) <= target_words:
        return [cleaned]

    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", cleaned) if p.strip()]
    segments = []
    current_parts: list[str] = []
    current_words = 0

    for para in paragraphs:
        para_words = para.split()
        if len(para_words) > target_words:
            # Flush pending paragraphs first, then split oversized paragraph by sentence/words.
            if current_parts:
                segments.append("\n\n".join(current_parts).strip())
                current_parts = []
                current_words = 0
            sentences = re.split(r"(?<=[.!?])\s+", para)
            sent_buf: list[str] = []
            sent_words = 0
            for sent in sentences:
                sw = len(sent.split())
                if sent_buf and sent_words + sw > target_words:
                    segments.append(" ".join(sent_buf).strip())
                    sent_buf = [sent]
                    sent_words = sw
                else:
                    sent_buf.append(sent)
                    sent_words += sw
            if sent_buf:
                # Hard-slice if a single sentence still exceeds target_words significantly
                joined = " ".join(sent_buf).strip()
                jwords = joined.split()
                for start in range(0, len(jwords), target_words):
                    segments.append(" ".join(jwords[start : start + target_words]).strip())
            continue

        if current_parts and current_words + len(para_words) > target_words:
            segments.append("\n\n".join(current_parts).strip())
            current_parts = [para]
            current_words = len(para_words)
        else:
            current_parts.append(para)
            current_words += len(para_words)

    if current_parts:
        segments.append("\n\n".join(current_parts).strip())
    return segments or [cleaned]


def _build_cleanup_prompt(lang: str, raw_transcript: str) -> str:
    lang_label = LANGUAGE_LABELS.get(lang, lang)
    return (
        f"Language: {lang_label} ({lang}).\n"
        "Clean up the following stitched voice transcript. Remove filler words (um, uh, ah, あの, えっと, 那個, 然後), "
        "fix speech-to-text typos and punctuation, and keep 100% of the speaker's original ideas, facts, and tone.\n"
        "Return ONLY the cleaned draft text in the same language and script.\n\n"
        f"Raw Transcript:\n{raw_transcript}"
    )


def _extract_response_text(resp: LlmResponse) -> str:
    content = getattr(resp, "content", None)
    if not content:
        return ""
    parts = getattr(content, "parts", None) or []
    return "".join(str(p.text) for p in parts if getattr(p, "text", None))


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


def _structure_before_model(
    callback_context: CallbackContext, llm_request: LlmRequest
) -> LlmResponse | None:
    """Injects the cleaned draft, chosen template outline, and spoken-first rules into the structuring LLM request."""
    lang = str(callback_context.state.get("speaking_language") or "en")
    cleaned = str(callback_context.state.get("stage1_cleaned_draft") or "")
    template_id = str(callback_context.state.get("template_id") or "default_hook_middle_end")
    custom_outline = str(callback_context.state.get("custom_outline") or "")
    sections = _template_sections_text(template_id, custom_outline)
    speaking_style = _template_speaking_style_text(template_id)
    lang_label = LANGUAGE_LABELS.get(lang, lang)
    prompt = (
        f"Language: {lang_label} ({lang}).\n"
        f"Delivery Style: {speaking_style}\n\n"
        f"{SPOKEN_SCRIPT_STYLE_RULES}\n\n"
        "Reorganize and polish the cleaned draft below into a camera-ready spoken presentation script following these exact sections:\n"
        f"{sections}\n\n"
        "Keep every factual point complete and authentic. Output clean Markdown headings (## ...) on their own lines for each section, "
        "and natural spoken sentences underneath.\n\n"
        f"Cleaned Draft:\n{cleaned}"
    )
    llm_request.contents = [types.Content(role="user", parts=[types.Part(text=prompt)])]
    return None


async def _invoke_transcribe(
    audio_path: Path,
    language: str,
    router: HybridModelRouter,
    *,
    provider_override: str | None = None,
    notice_cb: ProgressCallback | None = None,
) -> str:
    """Calls transcribe_audio_file, gracefully supporting simpler test monkeypatches."""
    sig = inspect.signature(transcribe_audio_file)
    kwargs: dict[str, Any] = {}
    if "provider_override" in sig.parameters:
        kwargs["provider_override"] = provider_override
    if "notice_cb" in sig.parameters:
        kwargs["notice_cb"] = notice_cb
    return await transcribe_audio_file(audio_path, language, router, **kwargs)


VALID_TRANSCRIPTION_SOURCES = ("high_accuracy", "live_preview")


def build_polishing_workflow(
    router: HybridModelRouter,
    wiki_service: PersonalWikiService,
    *,
    cleanup_model: BaseLlm | None = None,
    structure_model: BaseLlm | None = None,
    resolve_cleanup_model: bool = True,
    resolve_structure_model: bool = True,
    provider_override: str | None = None,
    transcription_source: str = "high_accuracy",
    progress_emitter: Callable[[str, dict[str, Any]], Awaitable[None]] | None = None,
    checkpoint_emitter: CheckpointCallback | None = None,
) -> Workflow:
    """Builds the ADK 2.x resumable multi-clip voice note polishing Workflow graph.

    Supports lazy per-step model resolution so Stage 1 Local / Stage 2 Cloud never crashes
    when the unused stage's provider key is missing.
    """
    if transcription_source not in VALID_TRANSCRIPTION_SOURCES:
        raise ValueError(
            f"Unsupported transcription_source '{transcription_source}'. "
            f"Expected one of {VALID_TRANSCRIPTION_SOURCES}."
        )

    async def _emit_progress(ctx: Context, payload: dict[str, Any]) -> None:
        if progress_emitter is None:
            return
        draft_obj = ctx.state.get("draft") or {}
        did = str(draft_obj.get("draft_id") or "")
        if did:
            await progress_emitter(did, payload)

    async def _emit_notice(ctx: Context, notice_payload: dict[str, Any]) -> None:
        await _emit_progress(ctx, {"event": "notice", **notice_payload})

    async def _checkpoint(ctx: Context, delta: dict[str, Any]) -> None:
        if checkpoint_emitter is None:
            return
        draft_obj = ctx.state.get("draft") or {}
        did = str(draft_obj.get("draft_id") or "")
        if did:
            await checkpoint_emitter(did, delta)

    def _make_notice_cb() -> ProgressCallback | None:
        if progress_emitter is None:
            return None

        async def _forward_notice(payload: dict[str, Any]) -> None:
            did = _active_draft_id[0]
            if did:
                await progress_emitter(did, payload)

        return _forward_notice

    def _resolve_cleanup_llm() -> BaseLlm:
        if cleanup_model is not None:
            return cleanup_model
        if not resolve_cleanup_model:
            return _DeferredUnreachableLlm()
        return router.get_resilient_adk_model(
            "cleanup",
            provider_override=provider_override,
            notice_cb=_make_notice_cb(),
        )

    def _resolve_structure_llm() -> BaseLlm:
        if structure_model is not None:
            return structure_model
        if not resolve_structure_model:
            return _DeferredUnreachableLlm()
        return router.get_resilient_adk_model(
            "structuring",
            provider_override=provider_override,
            notice_cb=_make_notice_cb(),
        )

    _active_draft_id: list[str] = [""]

    @node
    async def prepare_clips(ctx: Context, node_input: Any) -> dict[str, Any]:
        draft = dict(ctx.state.get("draft") or {})
        _active_draft_id[0] = str(draft.get("draft_id") or "")
        clips = list(draft.get("clips") or [])
        clips.sort(key=lambda c: int(c.get("order", 0)))
        if not clips and not str(ctx.state.get("stage1_raw_transcript") or "").strip():
            raise ValueError("No voice clips recorded for this draft.")
        ordered_meta: list[dict[str, Any]] = []
        verified_paths: list[str] = []
        for idx, clip in enumerate(clips):
            clip_path = Path(str(clip.get("path") or ""))
            if not clip_path.is_file():
                raise FileNotFoundError(f"Audio clip missing on disk: {clip.get('filename')}")
            size_bytes = int(clip.get("size_bytes") or clip_path.stat().st_size)
            clip_id = str(clip.get("clip_id") or f"clip-{idx}")
            ordered_meta.append(
                {
                    "clip_id": clip_id,
                    "filename": str(clip.get("filename") or clip_path.name),
                    "path": str(clip_path),
                    "size_bytes": size_bytes,
                    "live_transcript": str(clip.get("live_transcript") or ""),
                }
            )
            verified_paths.append(str(clip_path))
        ctx.state["ordered_clip_paths"] = verified_paths
        ctx.state["ordered_clips_meta"] = ordered_meta
        ctx.state["speaking_language"] = str(draft.get("speaking_language") or "en")
        await _emit_progress(
            ctx,
            {
                "stage": "preparing",
                "pct": 8,
                "message": f"Preparing {len(verified_paths)} audio clip(s)...",
            },
        )
        return {"clip_count": len(verified_paths)}

    @node
    async def transcribe_clips(ctx: Context, node_input: Any) -> dict[str, Any]:
        draft = dict(ctx.state.get("draft") or {})
        _active_draft_id[0] = str(draft.get("draft_id") or "")
        clips_meta = list(ctx.state.get("ordered_clips_meta") or [])
        if not clips_meta:
            raw_paths = list(ctx.state.get("ordered_clip_paths") or [])
            for idx, rp in enumerate(raw_paths):
                p = Path(rp)
                clips_meta.append(
                    {
                        "clip_id": p.stem or f"clip-{idx}",
                        "filename": p.name,
                        "path": str(p),
                        "size_bytes": p.stat().st_size if p.is_file() else 0,
                    }
                )

        lang = str(ctx.state.get("speaking_language") or "en")
        chunk_cache: dict[str, str] = dict(ctx.state.get("chunk_transcripts") or {})
        effective_source = transcription_source

        if clips_meta:
            # Dual-path: in live_preview mode reuse normalized live_transcript per clip and run
            # chunked batch STT only for clips missing a live transcript.
            clip_parts_map: dict[str, list[str]] = {}
            clip_order: list[str] = []
            plan: list[tuple[dict[str, Any], Any]] = []
            all_chunks_for_cleanup: list[Any] = []
            reused_live_count = 0
            try:
                for clip in clips_meta:
                    clip_id = str(clip["clip_id"])
                    clip_order.append(clip_id)
                    clip_parts_map[clip_id] = []
                    live_text = str(clip.get("live_transcript") or "").strip()
                    if effective_source == "live_preview" and live_text:
                        normalized_live = normalize_chinese_script(live_text, lang).strip()
                        if normalized_live:
                            clip_parts_map[clip_id].append(normalized_live)
                            reused_live_count += 1
                            await _emit_progress(
                                ctx,
                                {
                                    "stage": "transcribing",
                                    "pct": 12 + int((reused_live_count / max(1, len(clips_meta))) * 46),
                                    "cached": True,
                                    "reused_live": True,
                                    "message": f"Reusing live preview transcript ({clip['filename']})...",
                                },
                            )
                            continue

                    clip_path = Path(str(clip["path"]))
                    chunks = split_audio_into_chunks(clip_path, max_chunk_seconds=180.0)
                    all_chunks_for_cleanup.extend(chunks)
                    for ch in chunks:
                        plan.append((clip, ch))

                total_chunks = len(plan)

                async def _notice_proxy(payload: dict[str, Any]) -> None:
                    await _emit_notice(ctx, payload)

                for flat_idx, (clip, ch) in enumerate(plan):
                    clip_id = str(clip["clip_id"])
                    size_bytes = int(clip.get("size_bytes") or 0)
                    cache_key = f"{clip_id}:{ch.index}:{size_bytes}"
                    pct = 12 + int((flat_idx / max(1, total_chunks)) * 46)

                    cached = chunk_cache.get(cache_key)
                    if isinstance(cached, str) and cached.strip():
                        clip_parts_map[clip_id].append(cached.strip())
                        await _emit_progress(
                            ctx,
                            {
                                "stage": "transcribing",
                                "pct": pct,
                                "chunk_index": flat_idx + 1,
                                "chunk_total": total_chunks,
                                "cached": True,
                                "message": f"Reusing cached transcript chunk {flat_idx + 1} of {total_chunks}...",
                            },
                        )
                        continue

                    await _emit_progress(
                        ctx,
                        {
                            "stage": "transcribing",
                            "pct": pct,
                            "chunk_index": flat_idx + 1,
                            "chunk_total": total_chunks,
                            "cached": False,
                            "message": f"Transcribing chunk {flat_idx + 1} of {total_chunks} ({clip['filename']})...",
                        },
                    )
                    text = await _invoke_transcribe(
                        ch.path,
                        lang,
                        router,
                        provider_override=provider_override,
                        notice_cb=_notice_proxy,
                    )
                    clean_chunk_text = text.strip()
                    if clean_chunk_text:
                        clip_parts_map[clip_id].append(clean_chunk_text)
                        chunk_cache[cache_key] = clean_chunk_text
                        ctx.state["chunk_transcripts"] = dict(chunk_cache)
                        # Durable per-chunk checkpoint directly into sessions.db so retries skip completed chunks.
                        await _checkpoint(ctx, {"chunk_transcripts": dict(chunk_cache)})

                stitched_clips = [
                    " ".join(clip_parts_map[cid]).strip()
                    for cid in clip_order
                    if any(p.strip() for p in clip_parts_map[cid])
                ]
                stitched = "\n\n".join(stitched_clips).strip()
                if not stitched:
                    raise ValueError("No spoken speech was detected in the recorded audio clips.")
            finally:
                cleanup_chunks(all_chunks_for_cleanup)
        else:
            stitched = str(ctx.state.get("stage1_raw_transcript") or "").strip()

        ctx.state["chunk_transcripts"] = dict(chunk_cache)
        ctx.state["stage1_raw_transcript"] = stitched
        draft["stage1_raw_transcript"] = stitched
        draft["updated_at"] = _utc_now()
        ctx.state["draft"] = draft
        await _checkpoint(
            ctx,
            {
                "chunk_transcripts": dict(chunk_cache),
            },
        )
        await _emit_progress(
            ctx,
            {
                "stage": "cleaning",
                "pct": 60,
                "message": "Cleaning transcript with AI...",
            },
        )
        return {"raw_transcript": stitched}

    resolved_cleanup_llm = _resolve_cleanup_llm()

    @node
    async def cleanup_segments(ctx: Context, node_input: Any) -> dict[str, Any]:
        """Runs Stage 1 cleanup in ~800-word checkpointed streaming segments."""
        draft = dict(ctx.state.get("draft") or {})
        _active_draft_id[0] = str(draft.get("draft_id") or "")
        lang = str(ctx.state.get("speaking_language") or "en")
        raw_transcript = str(
            ctx.state.get("stage1_raw_transcript") or draft.get("stage1_raw_transcript") or ""
        ).strip()
        if not raw_transcript:
            ctx.state["stage1_cleaned_draft"] = ""
            return {"cleaned_draft": ""}

        trace = list(ctx.state.get("agent_trace") or [])
        trace.append({"agent": "cleanup_agent", "event": "start", "at": _utc_now()})
        ctx.state["agent_trace"] = trace[-20:]

        segments = split_text_into_segments(
            raw_transcript,
            target_words=CLEANUP_TARGET_WORDS,
            target_cjk_chars=CLEANUP_TARGET_CJK_CHARS,
        )
        cached_raw_len = ctx.state.get("cleaned_segments_source_len")
        cached_segments: dict[str, str] = (
            dict(ctx.state.get("cleaned_segments") or {})
            if cached_raw_len == len(raw_transcript)
            else {}
        )

        total_segs = len(segments)
        cleaned_parts: list[str] = []

        for idx, segment_text in enumerate(segments):
            seg_key = str(idx)
            pct = 62 + int((idx / max(1, total_segs)) * 30)
            existing = cached_segments.get(seg_key)
            if isinstance(existing, str) and existing.strip():
                cleaned_parts.append(existing.strip())
                await _emit_progress(
                    ctx,
                    {
                        "stage": "cleaning",
                        "pct": pct,
                        "segment_index": idx + 1,
                        "segment_total": total_segs,
                        "cached": True,
                        "message": f"Reusing cleaned segment {idx + 1} of {total_segs}...",
                    },
                )
                continue

            await _emit_progress(
                ctx,
                {
                    "stage": "cleaning",
                    "pct": pct,
                    "segment_index": idx + 1,
                    "segment_total": total_segs,
                    "message": (
                        f"Cleaning segment {idx + 1} of {total_segs}..."
                        if total_segs > 1
                        else "Cleaning transcript with AI..."
                    ),
                },
            )
            prompt = _build_cleanup_prompt(lang, segment_text)
            llm_request = LlmRequest(
                model=getattr(resolved_cleanup_llm, "model", ""),
                contents=[types.Content(role="user", parts=[types.Part(text=prompt)])],
                config=types.GenerateContentConfig(
                    system_instruction=(
                        "You are a careful script editor. Clean voice transcripts while preserving "
                        "100% of the creator's meaning, wording style, and target language/script."
                    ),
                    temperature=0.2,
                ),
            )

            partial_chunks: list[str] = []
            final_text = ""
            async for resp in resolved_cleanup_llm.generate_content_async(llm_request, stream=True):
                chunk_text = _extract_response_text(resp)
                if not chunk_text:
                    continue
                if getattr(resp, "partial", False):
                    partial_chunks.append(chunk_text)
                    await _emit_progress(
                        ctx,
                        {
                            "event": "token",
                            "text": chunk_text,
                        },
                    )
                else:
                    final_text = chunk_text
                    if not partial_chunks:
                        await _emit_progress(
                            ctx,
                            {
                                "event": "token",
                                "text": chunk_text,
                            },
                        )

            seg_output = (final_text or "".join(partial_chunks)).strip()
            if not seg_output:
                raise RuntimeError(
                    "AI cleanup model returned an empty draft. Check your Local LLM or Gemini API settings."
                )
            if idx < total_segs - 1:
                await _emit_progress(ctx, {"event": "token", "text": "\n\n"})

            cached_segments[seg_key] = seg_output
            cleaned_parts.append(seg_output)
            ctx.state["cleaned_segments"] = dict(cached_segments)
            ctx.state["cleaned_segments_source_len"] = len(raw_transcript)
            await _checkpoint(
                ctx,
                {
                    "cleaned_segments": dict(cached_segments),
                    "cleaned_segments_source_len": len(raw_transcript),
                },
            )

        cleaned_draft = "\n\n".join(cleaned_parts).strip()
        ctx.state["stage1_cleaned_draft"] = cleaned_draft
        trace = list(ctx.state.get("agent_trace") or [])
        trace.append({"agent": "cleanup_agent", "event": "complete", "at": _utc_now()})
        ctx.state["agent_trace"] = trace[-20:]
        return {"cleaned_draft": cleaned_draft}

    @node(rerun_on_resume=True)
    async def stage1_review_gate(ctx: Context, node_input: Any) -> AsyncGenerator[RequestInput, None]:
        draft = dict(ctx.state.get("draft") or {})
        _active_draft_id[0] = str(draft.get("draft_id") or "")
        raw_transcript = str(
            ctx.state.get("stage1_raw_transcript") or draft.get("stage1_raw_transcript") or ""
        ).strip()
        ai_cleaned = str(ctx.state.get("stage1_cleaned_draft") or "").strip()
        if raw_transcript and not ai_cleaned:
            raise RuntimeError("AI cleanup model returned an empty draft. Check your Local LLM or Gemini API settings.")
        cleaned = ai_cleaned or raw_transcript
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

    resolved_structure_llm = _resolve_structure_llm()

    def _build_structure_prompt(
        lang_code: str, sections_text: str, body: str, speaking_style: str = _DEFAULT_SPEAKING_STYLE
    ) -> str:
        lang_label = LANGUAGE_LABELS.get(lang_code, lang_code)
        return (
            f"Language: {lang_label} ({lang_code}).\n"
            f"Delivery Style: {speaking_style}\n\n"
            f"{SPOKEN_SCRIPT_STYLE_RULES}\n\n"
            "Reorganize and polish the cleaned draft below into a camera-ready spoken presentation script following these exact sections:\n"
            f"{sections_text}\n\n"
            "Keep every factual point complete and authentic. Output clean Markdown headings (## ...) on their own lines for each section, "
            "and natural spoken sentences underneath.\n\n"
            f"Cleaned Draft:\n{body}"
        )

    def _build_map_notes_prompt(
        lang_code: str, sections_text: str, segment_text: str, seg_idx: int, total_segs: int
    ) -> str:
        lang_label = LANGUAGE_LABELS.get(lang_code, lang_code)
        return (
            f"Language: {lang_label} ({lang_code}).\n"
            f"You are extracting structured notes from segment {seg_idx} of {total_segs} of a long presentation draft.\n"
            "Target template sections:\n"
            f"{sections_text}\n\n"
            "Extract ALL key facts, concrete examples, numbers, names, quotes, and main takeaways from this segment, "
            "grouped under the matching target section headings. Do NOT omit details and do NOT invent facts.\n\n"
            f"Segment {seg_idx} of {total_segs}:\n{segment_text}"
        )

    def _build_reduce_script_prompt(
        lang_code: str,
        sections_text: str,
        combined_notes: str,
        speaking_style: str = _DEFAULT_SPEAKING_STYLE,
    ) -> str:
        lang_label = LANGUAGE_LABELS.get(lang_code, lang_code)
        return (
            f"Language: {lang_label} ({lang_code}).\n"
            f"Delivery Style: {speaking_style}\n\n"
            f"{SPOKEN_SCRIPT_STYLE_RULES}\n\n"
            "Synthesize the structured segment notes below into ONE cohesive, camera-ready spoken presentation script "
            "following these exact sections:\n"
            f"{sections_text}\n\n"
            "Convert ALL bulleted or fragmented notes back into continuous, natural spoken sentences meant to be read aloud. "
            "Preserve every important fact, example, and number from the notes, remove redundancy across segments, "
            "and write smooth spoken transitions with clean Markdown headings (## ...) on their own lines for each section.\n\n"
            f"Combined Section Notes:\n{combined_notes}"
        )

    async def _stream_structure_llm(
        ctx: Context,
        prompt: str,
        *,
        system_instruction: str,
        emit_tokens: bool,
        heartbeat_payload: dict[str, Any] | None = None,
    ) -> str:
        llm_request = LlmRequest(
            model=getattr(resolved_structure_llm, "model", ""),
            contents=[types.Content(role="user", parts=[types.Part(text=prompt)])],
            config=types.GenerateContentConfig(
                system_instruction=system_instruction,
                temperature=0.2,
            ),
        )
        partial_chunks: list[str] = []
        final_text = ""
        last_hb = time.monotonic()
        async for resp in resolved_structure_llm.generate_content_async(llm_request, stream=True):
            chunk_text = _extract_response_text(resp)
            if chunk_text:
                if getattr(resp, "partial", False):
                    partial_chunks.append(chunk_text)
                    if emit_tokens:
                        await _emit_progress(ctx, {"event": "token", "text": chunk_text})
                else:
                    final_text = chunk_text
                    if emit_tokens and not partial_chunks:
                        await _emit_progress(ctx, {"event": "token", "text": chunk_text})
            if not emit_tokens and heartbeat_payload is not None and (time.monotonic() - last_hb) >= 2.0:
                await _emit_progress(ctx, dict(heartbeat_payload))
                last_hb = time.monotonic()
        return (final_text or "".join(partial_chunks)).strip()

    @node
    async def structure_agent(ctx: Context, node_input: Any) -> dict[str, Any]:
        """Streams Stage 2 structuring directly (short drafts) or via checkpointed Map-Reduce (long drafts)."""
        draft = dict(ctx.state.get("draft") or {})
        _active_draft_id[0] = str(draft.get("draft_id") or "")

        trace = list(ctx.state.get("agent_trace") or [])
        trace.append({"agent": "structure_agent", "event": "start", "at": _utc_now()})
        ctx.state["agent_trace"] = trace[-20:]

        lang = str(ctx.state.get("speaking_language") or "en")
        cleaned = str(ctx.state.get("stage1_cleaned_draft") or "")
        template_id = str(ctx.state.get("template_id") or "default_hook_middle_end")
        custom_outline = str(ctx.state.get("custom_outline") or "")
        sections = _template_sections_text(template_id, custom_outline)
        speaking_style = _template_speaking_style_text(template_id)

        system_instruction = (
            "You are a presentation script coach. Reorganize drafts into natural, plain, conversational spoken "
            "presentation scripts meant to be read aloud directly on a teleprompter, following the requested section "
            "outline without dropping factual details.\n\n"
            f"{SPOKEN_SCRIPT_STYLE_RULES}"
        )
        segments = split_text_into_segments(cleaned, target_words=650, target_cjk_chars=1600)

        if len(segments) <= 1:
            await _emit_progress(
                ctx,
                {
                    "stage": "structuring",
                    "pct": 30,
                    "message": "Structuring presentation script with AI...",
                },
            )
            prompt = _build_structure_prompt(lang, sections, cleaned, speaking_style=speaking_style)
            structured_output = await _stream_structure_llm(
                ctx,
                prompt,
                system_instruction=system_instruction,
                emit_tokens=True,
            )
        else:
            cache_key = hashlib.sha256(
                f"{lang}|{template_id}|{custom_outline}|{cleaned}".encode()
            ).hexdigest()[:20]
            raw_cached = ctx.state.get("structured_chunk_notes")
            cached_notes: dict[str, str] = (
                dict(raw_cached)
                if ctx.state.get("structured_chunk_key") == cache_key and isinstance(raw_cached, dict)
                else {}
            )
            total_segs = len(segments)
            mapped_parts: list[str] = []

            for idx, segment_text in enumerate(segments):
                seg_key = str(idx)
                pct = 28 + int((idx / max(1, total_segs)) * 44)
                existing_note = cached_notes.get(seg_key)
                if isinstance(existing_note, str) and existing_note.strip():
                    mapped_parts.append(f"### Segment {idx + 1} Notes\n{existing_note.strip()}")
                    await _emit_progress(
                        ctx,
                        {
                            "stage": "structuring",
                            "pct": pct,
                            "segment_index": idx + 1,
                            "segment_total": total_segs,
                            "cached": True,
                            "message": f"Reusing mapped notes for segment {idx + 1} of {total_segs}...",
                        },
                    )
                    continue

                hb_payload = {
                    "stage": "structuring",
                    "pct": pct,
                    "segment_index": idx + 1,
                    "segment_total": total_segs,
                    "message": f"Mapping segment {idx + 1} of {total_segs} to template...",
                }
                await _emit_progress(ctx, dict(hb_payload))
                map_prompt = _build_map_notes_prompt(lang, sections, segment_text, idx + 1, total_segs)
                note_output = await _stream_structure_llm(
                    ctx,
                    map_prompt,
                    system_instruction=(
                        "You are an analytical script editor extracting complete section-mapped notes "
                        "without losing facts, examples, or numbers."
                    ),
                    emit_tokens=False,
                    heartbeat_payload=hb_payload,
                )
                if not note_output:
                    raise RuntimeError(
                        "AI structuring model returned empty notes during segment mapping. "
                        "Check your Local LLM or Gemini API settings."
                    )
                cached_notes[seg_key] = note_output
                mapped_parts.append(f"### Segment {idx + 1} Notes\n{note_output}")
                ctx.state["structured_chunk_notes"] = dict(cached_notes)
                ctx.state["structured_chunk_key"] = cache_key
                await _checkpoint(
                    ctx,
                    {
                        "structured_chunk_notes": dict(cached_notes),
                        "structured_chunk_key": cache_key,
                    },
                )

            await _emit_progress(
                ctx,
                {
                    "stage": "structuring",
                    "pct": 76,
                    "message": "Synthesizing final presentation script...",
                },
            )
            reduce_prompt = _build_reduce_script_prompt(
                lang, sections, "\n\n".join(mapped_parts), speaking_style=speaking_style
            )
            structured_output = await _stream_structure_llm(
                ctx,
                reduce_prompt,
                system_instruction=system_instruction,
                emit_tokens=True,
            )

        if structured_output:
            structured_output = _clean_spoken_script_formatting(structured_output)

        if lang in ("zh-Hant", "zh-Hans") and structured_output:
            structured_output = normalize_chinese_script(structured_output, lang)

        if not structured_output:
            raise RuntimeError(
                "AI structuring model returned an empty script. Check your Local LLM or Gemini API settings."
            )

        ctx.state["stage2_structured_script"] = structured_output
        trace = list(ctx.state.get("agent_trace") or [])
        trace.append({"agent": "structure_agent", "event": "complete", "at": _utc_now()})
        ctx.state["agent_trace"] = trace[-20:]
        return {"structured_script": structured_output}

    @node(rerun_on_resume=True)
    async def stage2_review_gate(ctx: Context, node_input: Any) -> AsyncGenerator[RequestInput, None]:
        draft = dict(ctx.state.get("draft") or {})
        _active_draft_id[0] = str(draft.get("draft_id") or "")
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
            (transcribe_clips, cleanup_segments),
            (cleanup_segments, stage1_review_gate),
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
        self._progress_callbacks: dict[str, ProgressCallback] = {}
        self._pending_checkpoints: dict[str, dict[str, Any]] = {}

    async def _dispatch_progress(self, draft_id: str, payload: dict[str, Any]) -> None:
        cb = self._progress_callbacks.get(draft_id)
        if cb is not None:
            await cb(payload)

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

    def _build_runner(
        self,
        *,
        resolve_cleanup_model: bool = True,
        resolve_structure_model: bool = True,
        provider_override: str | None = None,
        transcription_source: str = "high_accuracy",
    ) -> Runner:
        workflow = build_polishing_workflow(
            self.router,
            self.wiki_service,
            cleanup_model=self._cleanup_model,
            structure_model=self._structure_model,
            resolve_cleanup_model=resolve_cleanup_model,
            resolve_structure_model=resolve_structure_model,
            provider_override=provider_override,
            transcription_source=transcription_source,
            progress_emitter=self._dispatch_progress,
            checkpoint_emitter=self._checkpoint_session_state,
        )
        adk_app = App(
            name=APP_NAME,
            root_agent=workflow,
            resumability_config=ResumabilityConfig(is_resumable=True),
        )
        return Runner(app=adk_app, session_service=self._session_service())

    async def _checkpoint_session_state(self, session_id: str, state_delta: dict[str, Any]) -> None:
        """Buffers per-chunk checkpoints during active ADK runs to avoid StaleSessionError,
        and mirrors them atomically to a draft sidecar JSON file for crash durability."""
        import json

        pending = self._pending_checkpoints.setdefault(session_id, {})
        pending.update(state_delta)
        try:
            cache_dir = config.get_temp_audio_dir() / session_id
            cache_dir.mkdir(parents=True, exist_ok=True)
            cache_file = cache_dir / "workflow_checkpoint.json"
            tmp_file = cache_dir / "workflow_checkpoint.json.tmp"
            serializable = {
                k: v
                for k, v in pending.items()
                if k
                in {
                    "chunk_transcripts",
                    "cleaned_segments",
                    "cleaned_segments_source_len",
                    "structured_chunk_notes",
                    "structured_chunk_key",
                }
            }
            if serializable:
                tmp_file.write_text(json.dumps(serializable, ensure_ascii=False), encoding="utf-8")
                tmp_file.replace(cache_file)
        except OSError:
            pass

    async def _flush_checkpoints(self, session_id: str) -> None:
        """Flushes buffered checkpoints into sessions.db after the ADK Runner finishes or errors."""
        delta = self._pending_checkpoints.pop(session_id, None)
        if not delta:
            return
        try:
            await self._set_session_state(session_id, delta)
        except Exception as exc:
            logger.warning("Failed to flush workflow checkpoint to sessions.db for %s: %s", session_id, exc)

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
                "live_transcript": str(c.get("live_transcript") or ""),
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
        clip_info["live_transcript"] = str(clip_info.get("live_transcript") or "").strip()
        clips.append(clip_info)
        draft["clips"] = clips
        draft["updated_at"] = _utc_now()
        new_state = await self._set_session_state(draft_id, {"draft": draft})
        return self._serialize_draft(new_state)

    async def update_clip_live_transcript(
        self, draft_id: str, clip_id: str, live_transcript: str
    ) -> dict[str, Any]:
        """Updates the stored Pass-1 live preview transcript for a single draft clip."""
        state = await self.get_raw_draft_state(draft_id)
        draft = dict(state.get("draft") or {})
        clips = [dict(c) for c in (draft.get("clips") or [])]
        found = False
        for clip in clips:
            if clip.get("clip_id") == clip_id:
                clip["live_transcript"] = (live_transcript or "").strip()
                found = True
                break
        if not found:
            raise FileNotFoundError(f"Clip '{clip_id}' not found.")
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
        self,
        draft_id: str,
        *,
        speaking_language: str | None = None,
        provider_override: str | None = None,
        transcription_source: str = "high_accuracy",
        progress_cb: ProgressCallback | None = None,
    ) -> dict[str, Any]:
        """Runs ADK Workflow Stage 1: prepare_clips -> transcribe_clips -> cleanup_segments -> RequestInput #1."""
        if transcription_source not in VALID_TRANSCRIPTION_SOURCES:
            raise ValueError(
                f"Unsupported transcription_source '{transcription_source}'. "
                f"Expected one of {VALID_TRANSCRIPTION_SOURCES}."
            )
        if speaking_language:
            await self.update_draft(draft_id, {"speaking_language": speaking_language})

        # Merge any crash-durable sidecar checkpoint into sessions.db before Runner loads session.
        cache_file = config.get_temp_audio_dir() / draft_id / "workflow_checkpoint.json"
        if cache_file.is_file():
            try:
                import json

                sidecar = json.loads(cache_file.read_text(encoding="utf-8"))
                if isinstance(sidecar, dict):
                    raw_state = await self.get_raw_draft_state(draft_id)
                    merge_delta: dict[str, Any] = {}
                    sc_chunks = sidecar.get("chunk_transcripts")
                    if isinstance(sc_chunks, dict) and sc_chunks:
                        merged_chunks = {**sc_chunks, **dict(raw_state.get("chunk_transcripts") or {})}
                        if merged_chunks != (raw_state.get("chunk_transcripts") or {}):
                            merge_delta["chunk_transcripts"] = merged_chunks
                    sc_segs = sidecar.get("cleaned_segments")
                    if isinstance(sc_segs, dict) and sc_segs and not raw_state.get("cleaned_segments"):
                        merge_delta["cleaned_segments"] = sc_segs
                        if sidecar.get("cleaned_segments_source_len") is not None:
                            merge_delta["cleaned_segments_source_len"] = sidecar["cleaned_segments_source_len"]
                    if merge_delta:
                        await self._set_session_state(draft_id, merge_delta)
            except Exception:
                pass

        if progress_cb is not None:
            self._progress_callbacks[draft_id] = progress_cb
        # Lazy model resolution: only resolve cleanup model during Stage 1 refine.
        runner = self._build_runner(
            resolve_cleanup_model=True,
            resolve_structure_model=False,
            provider_override=provider_override,
            transcription_source=transcription_source,
        )
        invocation_id: str | None = None
        interrupt_id: str | None = None

        try:
            async for ev in runner.run_async(
                user_id=DEFAULT_USER_ID,
                session_id=draft_id,
                new_message=types.Content(role="user", parts=[types.Part(text="refine")]),
            ):
                if ev.invocation_id:
                    invocation_id = ev.invocation_id
                if ev.long_running_tool_ids:
                    interrupt_id = next(iter(ev.long_running_tool_ids))
        finally:
            self._progress_callbacks.pop(draft_id, None)
            await self._flush_checkpoints(draft_id)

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
        provider_override: str | None = None,
        progress_cb: ProgressCallback | None = None,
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

        if progress_cb is not None:
            self._progress_callbacks[draft_id] = progress_cb
            await progress_cb(
                {
                    "stage": "structuring",
                    "pct": 25,
                    "message": "Structuring presentation script with AI...",
                }
            )
        # Merge any crash-durable Stage 2 sidecar checkpoint into sessions.db before Runner resumes.
        cache_file = config.get_temp_audio_dir() / draft_id / "workflow_checkpoint.json"
        if cache_file.is_file():
            try:
                import json

                sidecar = json.loads(cache_file.read_text(encoding="utf-8"))
                if isinstance(sidecar, dict):
                    merge_delta: dict[str, Any] = {}
                    sc_notes = sidecar.get("structured_chunk_notes")
                    sc_key = sidecar.get("structured_chunk_key")
                    if isinstance(sc_notes, dict) and sc_notes and isinstance(sc_key, str) and sc_key:
                        if state.get("structured_chunk_key") != sc_key or not state.get("structured_chunk_notes"):
                            merge_delta["structured_chunk_notes"] = sc_notes
                            merge_delta["structured_chunk_key"] = sc_key
                    if merge_delta:
                        await self._set_session_state(draft_id, merge_delta)
            except Exception:
                pass
        # Lazy model resolution: only resolve structuring model during Stage 2 structure.
        runner = self._build_runner(
            resolve_cleanup_model=False,
            resolve_structure_model=True,
            provider_override=provider_override,
        )
        next_inv_id = inv_id
        next_int_id: str | None = None
        try:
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
        finally:
            self._progress_callbacks.pop(draft_id, None)
            await self._flush_checkpoints(draft_id)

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
            # Lazy model resolution: finalize resolves NO LLM models at all.
            runner = self._build_runner(
                resolve_cleanup_model=False,
                resolve_structure_model=False,
            )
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
