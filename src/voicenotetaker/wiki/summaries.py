"""Quick-recall AI note summary sidecars (never modifies 0444 raw notes)."""

from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .. import config
from ..audio.chinese import normalize_chinese_script
from ..models.router import HybridModelRouter

ProgressCallback = Callable[[dict[str, Any]], Awaitable[None]]
NoticeCallback = Callable[[dict[str, Any]], Awaitable[None]]

LANGUAGE_LABELS = {
    "en": "English",
    "ja": "Japanese (日本語)",
    "zh-Hant": "Traditional Chinese (繁體中文)",
    "zh-Hans": "Simplified Chinese (简体中文)",
}

_FENCED_BLOCK_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)\s*```", re.IGNORECASE)
_LOCAL_MODEL_NOTICE_RE = re.compile(r"Local AI \(([^)]+)\)")


def _utc_now() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def compute_content_sha256(text: str) -> str:
    """Computes a stable SHA-256 hex digest for note content."""
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def _sanitize_note_id(note_id: str) -> str:
    raw = (note_id or "").strip()
    if not raw or "/" in raw or "\\" in raw or ".." in raw or "\x00" in raw:
        raise ValueError(f"Invalid note ID: '{note_id}'")
    safe = Path(raw).name
    if safe != raw or safe in {".", ".."}:
        raise ValueError(f"Invalid note ID: '{note_id}'")
    return safe


def _summary_path(note_id: str) -> Path:
    safe_id = _sanitize_note_id(note_id)
    base_dir = config.get_note_summaries_dir().resolve()
    candidate = (base_dir / f"{safe_id}.json").resolve()
    if not candidate.is_relative_to(base_dir):
        raise ValueError(f"Invalid note ID path: '{note_id}'")
    return candidate


def load_note_summary(
    note_id: str,
    *,
    expected_sha256: str | None = None,
) -> dict[str, Any] | None:
    """Loads a saved quick-recall summary sidecar, validating SHA-256 when provided."""
    try:
        path = _summary_path(note_id)
    except ValueError:
        return None
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    if expected_sha256 is not None and data.get("content_sha256") != expected_sha256:
        return None
    return data


def save_note_summary(summary_data: dict[str, Any]) -> dict[str, Any]:
    """Atomically persists a note summary sidecar under data/note_summaries/."""
    note_id = str(summary_data.get("note_id") or "")
    path = _summary_path(note_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.parent / f".{path.stem}.{uuid.uuid4().hex[:8]}.tmp"
    serialized = json.dumps(summary_data, indent=2, ensure_ascii=False) + "\n"
    try:
        tmp_path.write_text(serialized, encoding="utf-8")
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return summary_data


def delete_note_summary(note_id: str) -> bool:
    """Deletes a note summary sidecar if it exists."""
    try:
        path = _summary_path(note_id)
    except ValueError:
        return False
    if path.is_file():
        path.unlink()
        return True
    return False


def _parse_summary_response(raw_text: str) -> tuple[str, list[str], str]:
    """Parses JSON (raw or fenced) or falls back cleanly to plain Markdown."""
    cleaned = (raw_text or "").strip()
    if not cleaned:
        return "", [], ""

    candidates = [cleaned]
    for match in _FENCED_BLOCK_RE.finditer(cleaned):
        inner = match.group(1).strip()
        if inner:
            candidates.append(inner)
    first_brace = cleaned.find("{")
    last_brace = cleaned.rfind("}")
    if first_brace >= 0 and last_brace > first_brace:
        candidates.append(cleaned[first_brace : last_brace + 1])

    for candidate in candidates:
        try:
            parsed = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            tldr = str(parsed.get("tldr") or "").strip()
            raw_topics = parsed.get("key_topics")
            key_topics = (
                [str(item).strip() for item in raw_topics if str(item).strip()]
                if isinstance(raw_topics, list)
                else []
            )
            summary_md = str(parsed.get("summary_markdown") or parsed.get("summary") or "").strip()
            if not summary_md and (tldr or key_topics):
                bullets = "\n".join(f"- {t}" for t in key_topics)
                summary_md = f"{tldr}\n\n{bullets}".strip()
            if not tldr and summary_md:
                tldr = next(
                    (ln.strip("# -*") for ln in summary_md.splitlines() if ln.strip()),
                    "",
                )[:240]
            return tldr, key_topics[:10], summary_md

    # Plain Markdown fallback
    first_line = next(
        (
            ln.strip().lstrip("#").strip()
            for ln in cleaned.splitlines()
            if ln.strip() and not ln.strip().startswith("```")
        ),
        "",
    )
    fallback_topics: list[str] = []
    for line in cleaned.splitlines():
        stripped = line.strip()
        if stripped.startswith(("- ", "* ")) and len(stripped) > 2:
            topic = stripped[2:].strip()
            if topic:
                fallback_topics.append(topic[:80])
            if len(fallback_topics) >= 6:
                break
    return first_line[:240], fallback_topics, cleaned


async def generate_note_summary(
    note: dict[str, Any],
    router: HybridModelRouter,
    *,
    provider_override: str | None = None,
    progress_cb: ProgressCallback | None = None,
    notice_cb: NoticeCallback | None = None,
) -> dict[str, Any]:
    """Generates and persists a quick-recall summary sidecar for a saved voice note."""
    note_id = _sanitize_note_id(str(note.get("id") or ""))
    lang = str(note.get("language") or "en")
    lang_label = LANGUAGE_LABELS.get(lang, lang)
    title = str(note.get("title") or note_id)
    transcript = str(note.get("final_transcript") or note.get("raw_markdown") or "").strip()
    if not transcript:
        raise ValueError("Cannot summarize an empty note.")

    content_sha = compute_content_sha256(transcript)
    route = router.resolve_route("summary", provider_override=provider_override)
    fallback_used = False
    fallback_model: str | None = None

    async def _wrapped_notice(payload: dict[str, Any]) -> None:
        nonlocal fallback_used, fallback_model
        if payload.get("code") == "cloud_fallback_local":
            fallback_used = True
            match = _LOCAL_MODEL_NOTICE_RE.search(str(payload.get("message") or ""))
            if match:
                fallback_model = match.group(1).strip()
        if notice_cb is not None:
            await notice_cb(payload)

    if progress_cb is not None:
        await progress_cb(
            {
                "stage": "summarizing",
                "pct": 18,
                "message": "Generating quick-recall summary with AI...",
            }
        )

    system_prompt = (
        "You are a concise executive editor creating a quick-recall summary card for a creator's saved voice note. "
        f"Always write strictly in {lang_label} ({lang}). "
        "Respond with valid JSON containing exactly these keys:\n"
        '{"tldr": "One crisp 1-2 sentence takeaway.", '
        '"key_topics": ["Short topic 1", "Short topic 2"], '
        '"summary_markdown": "Concise Markdown summary with ### Overview and ### Key Takeaways bullets."}\n'
        "Do not invent facts not present in the note."
    )
    user_prompt = (
        f"Title: {title}\n"
        f"Language: {lang_label} ({lang})\n"
        f"Tags: {', '.join(str(t) for t in (note.get('tags') or []))}\n\n"
        f"Voice Note Script:\n{transcript}"
    )

    raw_response = await router.generate_text(
        "summary",
        system_prompt,
        user_prompt,
        temperature=0.2,
        provider_override=provider_override,
        notice_cb=_wrapped_notice,
    )

    if progress_cb is not None:
        await progress_cb(
            {
                "stage": "saving",
                "pct": 85,
                "message": "Saving quick-recall summary sidecar...",
            }
        )

    tldr, key_topics, summary_md = _parse_summary_response(raw_response)
    if not summary_md:
        raise RuntimeError(
            "AI summary model returned an empty response. Check your Local LLM or Gemini API settings."
        )

    if lang in ("zh-Hant", "zh-Hans"):
        tldr = normalize_chinese_script(tldr, lang)
        key_topics = [normalize_chinese_script(t, lang) for t in key_topics]
        summary_md = normalize_chinese_script(summary_md, lang)

    if fallback_used:
        final_provider = "local"
        settings = config.load_settings(include_model_status=False)
        final_model = fallback_model or str(
            settings.get("local_llm_tier") or config.DEFAULT_LOCAL_LLM_ID
        )
    else:
        final_provider = route.provider
        final_model = (
            (router._active_local_model or route.model)
            if route.provider == "local"
            else route.model
        )

    record: dict[str, Any] = {
        "note_id": note_id,
        "content_sha256": content_sha,
        "language": lang,
        "tldr": tldr,
        "key_topics": key_topics,
        "summary_markdown": summary_md,
        "model_used": final_model,
        "provider": final_provider,
        "fallback_used": fallback_used,
        "generated_at": _utc_now(),
    }
    return save_note_summary(record)
