"""Ask Wiki & Content Remixing ADK 2.x retrieval service with passage RAG & citation checks."""

from __future__ import annotations

import asyncio
import logging
import os
import platform
import re
import time
from collections.abc import AsyncGenerator
from functools import lru_cache
from typing import Any

from google.adk.agents import LlmAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.models.base_llm import BaseLlm
from google.genai import types
from opencc import OpenCC

from .. import config
from ..audio.chinese import normalize_chinese_script
from ..models.router import ContextLengthExceededError, HybridModelRouter
from ..wiki.retriever import ScoredPassage, retrieve_passages
from ..wiki.service import PersonalWikiService
from .wiki_tools import make_wiki_tools

logger = logging.getLogger("voicenotetaker.wiki_agent")

CITATION_BRACKET_RE = re.compile(r"\[([^\[\]]+?),\s*(\d{4}-\d{2}-\d{2})\]")
_JA_KANA_RE = re.compile(r"[\u3040-\u30ff]")
_CJK_IDEOGRAPH_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")

_LANG_LABELS: dict[str, str] = {
    "en": "English",
    "ja": "Japanese",
    "zh-Hant": "Traditional Chinese",
    "zh-Hans": "Simplified Chinese",
}


def detect_query_language(prompt: str, *, fallback_zh: str = "zh-Hant") -> str:
    """Detects the language/script of a user's Ask Wiki question (en, ja, zh-Hant, zh-Hans)."""
    text = (prompt or "").strip()
    if not text:
        return "en"
    if _JA_KANA_RE.search(text):
        return "ja"
    if _CJK_IDEOGRAPH_RE.search(text):
        try:
            as_hans = normalize_chinese_script(text, "zh-Hans")
            as_hant = normalize_chinese_script(text, "zh-Hant")
            trad_markers = sum(1 for a, b in zip(text, as_hans, strict=False) if a != b)
            simp_markers = sum(1 for a, b in zip(text, as_hant, strict=False) if a != b)
            if trad_markers > simp_markers:
                return "zh-Hant"
            if simp_markers > trad_markers:
                return "zh-Hans"
        except Exception:  # noqa: BLE001
            pass
        return fallback_zh if fallback_zh in {"zh-Hant", "zh-Hans"} else "zh-Hant"
    return "en"


def _build_language_instruction(query_lang: str) -> str:
    """Builds a semantic, native-speaker translation instruction for the detected query language."""
    if query_lang == "zh-Hant":
        return (
            " LANGUAGE & TRANSLATION RULE: The user asked in Traditional Chinese (繁體中文). "
            "Write your entire answer in natural, plain, idiomatic Traditional Chinese (繁體中文) "
            "as a native speaker would write it. When source passages are in English, Japanese, or "
            "Simplified Chinese, perform semantic translation — convey the ideas clearly and naturally "
            "in native Traditional Chinese phrasing; NEVER translate word-by-word or produce stiff "
            "literal '翻譯腔'. Keep well-known English product or technical names where clearer, and "
            "ALWAYS keep inline citations in their exact original format [Note Title, YYYY-MM-DD] "
            "without translating the title inside the brackets."
        )
    if query_lang == "zh-Hans":
        return (
            " LANGUAGE & TRANSLATION RULE: The user asked in Simplified Chinese (简体中文). "
            "Write your entire answer in natural, plain, idiomatic Simplified Chinese (简体中文) "
            "as a native speaker would write it. When source passages are in English, Japanese, or "
            "Traditional Chinese, perform semantic translation — convey the ideas clearly and naturally "
            "in native Simplified Chinese phrasing; NEVER translate word-by-word or produce stiff "
            "literal '翻译腔'. Keep well-known English product or technical names where clearer, and "
            "ALWAYS keep inline citations in their exact original format [Note Title, YYYY-MM-DD] "
            "without translating the title inside the brackets."
        )
    if query_lang == "ja":
        return (
            " LANGUAGE & TRANSLATION RULE: The user asked in Japanese (日本語). "
            "Write your entire answer in natural, plain, idiomatic Japanese (自然な日本語) "
            "as a native speaker would write it. When source passages are in English or Chinese, "
            "perform semantic translation — convey the ideas clearly and naturally in native Japanese "
            "phrasing; NEVER translate word-by-word (直訳を避ける). Keep well-known English product "
            "or technical names where clearer, and ALWAYS keep inline citations in their exact original "
            "format [Note Title, YYYY-MM-DD] without translating the title inside the brackets."
        )
    return (
        " LANGUAGE & TRANSLATION RULE: The user asked in English. "
        "Write your entire answer in clear, plain, natural English as a native speaker would write it. "
        "When source passages are in Japanese or Chinese, perform semantic translation — convey the "
        "ideas clearly and naturally in idiomatic English; NEVER translate word-by-word. "
        "ALWAYS keep inline citations in their exact original format [Note Title, YYYY-MM-DD] "
        "without translating the title inside the brackets."
    )


@lru_cache(maxsize=2)
def _get_answer_opencc(profile: str) -> OpenCC:
    return OpenCC(profile)


def _normalize_answer_chinese_script(answer: str, query_lang: str) -> str:
    """Ensures pure zh-Hant (Taiwan standard s2tw) / zh-Hans outside [Title, YYYY-MM-DD] citations."""
    if query_lang not in {"zh-Hant", "zh-Hans"} or not answer:
        return answer
    converter = _get_answer_opencc("s2tw" if query_lang == "zh-Hant" else "t2s")
    parts: list[str] = []
    last = 0
    for m in CITATION_BRACKET_RE.finditer(answer):
        parts.append(str(converter.convert(answer[last : m.start()])))
        parts.append(m.group(0))
        last = m.end()
    parts.append(str(converter.convert(answer[last:])))
    return "".join(parts)

_PROMPT_HEADROOM_TOKENS = 2500
_LOCAL_FALLBACK_BUDGET_TOKENS = 5500
_LOCAL_CPU_MAX_BUDGET_TOKENS = 1800
_LOCAL_MAX_BUDGET_TOKENS = 11500
_CLOUD_MAX_BUDGET_TOKENS = 24000
_OVERFLOW_DROP_RATIO = 0.35


def _local_hardware_budget_cap() -> int:
    """Caps local Ask Wiki context on CPU-only x86_64 hosts so prefill stays responsive."""
    raw = os.getenv("VOICENOTE_LOCAL_ASK_BUDGET_TOKENS", "").strip()
    if raw:
        try:
            parsed = int(raw)
            if parsed >= 400:
                return min(parsed, _LOCAL_MAX_BUDGET_TOKENS)
        except ValueError:
            pass
    if platform.machine().lower() in {"x86_64", "amd64"}:
        return _LOCAL_CPU_MAX_BUDGET_TOKENS
    return _LOCAL_MAX_BUDGET_TOKENS


def _before_wiki_agent(callback_context: CallbackContext) -> types.Content | None:
    callback_context.state["wiki_agent_invoked"] = True
    return None


def _after_wiki_agent(callback_context: CallbackContext) -> types.Content | None:
    callback_context.state["wiki_agent_completed"] = True
    return None


def _short_date(date_str: str) -> str:
    return (date_str or "")[:10] if len(date_str or "") >= 10 else (date_str or "unknown")


def verify_citations(
    answer: str,
    available_notes: list[dict[str, Any]],
) -> tuple[str, list[dict[str, str]]]:
    """Verifies inline [Title, YYYY-MM-DD] citations against real files on disk.

    Strips any hallucinated citation whose title/date does not match an actual note.
    """
    by_label: dict[str, dict[str, Any]] = {}
    by_title_lower: dict[str, dict[str, Any]] = {}
    for note in available_notes:
        title = str(note.get("title") or "")
        date_short = _short_date(str(note.get("date") or ""))
        label = f"[{title}, {date_short}]"
        by_label[label.lower()] = note
        by_title_lower[title.strip().lower()] = note

    verified: list[dict[str, str]] = []
    seen_ids: set[str] = set()

    def _replace_match(match: re.Match[str]) -> str:
        cited_title = match.group(1).strip()
        cited_date = match.group(2).strip()
        candidate_key = f"[{cited_title}, {cited_date}]".lower()
        note = by_label.get(candidate_key) or by_title_lower.get(cited_title.lower())
        if note is None:
            return ""
        real_title = str(note["title"])
        real_date = _short_date(str(note["date"]))
        real_label = f"[{real_title}, {real_date}]"
        nid = str(note["id"])
        if nid not in seen_ids:
            seen_ids.add(nid)
            verified.append(
                {
                    "note_id": nid,
                    "title": real_title,
                    "date": real_date,
                    "label": real_label,
                }
            )
        return real_label

    cleaned = CITATION_BRACKET_RE.sub(_replace_match, answer)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned).strip()
    return cleaned, verified


def _trim_lowest_ranked_passages(passages: list[ScoredPassage]) -> list[ScoredPassage]:
    """Drops the lowest-ranked 35% of passages (always keeping at least 1 when possible)."""
    if len(passages) <= 1:
        return []
    drop_count = max(1, int(round(len(passages) * _OVERFLOW_DROP_RATIO)))
    keep_count = max(1, len(passages) - drop_count)
    return passages[:keep_count]


class WikiAgentService:
    """Read-only Ask Wiki Q&A and script remixing powered by ADK 2.x LlmAgent + Passage RAG."""

    def __init__(
        self,
        router: HybridModelRouter,
        wiki_service: PersonalWikiService,
    ) -> None:
        self.router = router
        self.wiki_service = wiki_service

    def build_agent(self, *, model: BaseLlm | None = None) -> LlmAgent:
        """Builds the ADK 2.x read-only wiki_remix_agent with ToolContext tools."""
        return LlmAgent(
            name="wiki_remix_agent",
            model=model or self.router.get_resilient_adk_model("ask_wiki"),
            instruction=(
                "You are a creator's Personal Notes Wiki assistant. Answer questions or remix saved voice scripts "
                "using ONLY facts from the provided ingested notes. Cite every claim or section inline using "
                "the exact format [Note Title, YYYY-MM-DD]. Never invent note titles or modify original notes."
            ),
            tools=make_wiki_tools(self.wiki_service),
            before_agent_callback=_before_wiki_agent,
            after_agent_callback=_after_wiki_agent,
        )

    async def _compute_context_budget(self) -> int:
        route = self.router.resolve_route("ask_wiki")
        if route.provider == "gemini":
            return _CLOUD_MAX_BUDGET_TOKENS
        hw_cap = _local_hardware_budget_cap()
        slot_ctx = await self.router.get_local_slot_ctx_size()
        if slot_ctx is None or slot_ctx <= 0:
            return min(_LOCAL_FALLBACK_BUDGET_TOKENS, hw_cap)
        usable = slot_ctx - _PROMPT_HEADROOM_TOKENS
        if usable <= 800:
            return min(max(400, slot_ctx // 2), hw_cap)
        return min(usable, hw_cap)

    def _load_candidate_notes(
        self, note_ids: list[str] | None = None
    ) -> tuple[list[dict[str, Any]], int]:
        all_notes = self.wiki_service.list_notes()
        un_ingested_count = sum(1 for n in all_notes if n["ingestion_status"] == "not_ingested")

        if note_ids:
            selected_ids = set(note_ids)
            summaries = [n for n in all_notes if n["id"] in selected_ids]
        else:
            summaries = [n for n in all_notes if n["ingestion_status"] == "ingested"]

        wiki_root = self.wiki_service.wiki_dir
        details: list[dict[str, Any]] = []
        for summary in summaries:
            detail = self.wiki_service.get_note(summary["id"])
            ref_rel = detail.get("wiki_reference_path")
            ref_text = ""
            if isinstance(ref_rel, str) and ref_rel:
                ref_path = wiki_root / ref_rel
                if ref_path.is_file():
                    try:
                        ref_text = ref_path.read_text(encoding="utf-8")
                    except OSError:
                        ref_text = ""
            detail["wiki_reference_text"] = ref_text
            details.append(detail)
        return details, un_ingested_count

    async def _expand_cross_lingual_query(
        self,
        prompt: str,
        *,
        query_lang: str,
        target_langs: list[str],
    ) -> str:
        """Generates concise search keywords in target note languages for cross-lingual RAG."""
        target_names = [_LANG_LABELS.get(lang, lang) for lang in target_langs]
        expand_sys = (
            "You generate search keywords for cross-lingual document retrieval. "
            "Output ONLY 6 to 10 concise space-separated keywords or short phrases in the requested "
            "target language(s) that capture the core concepts of the user's question. "
            "No bullets, no numbering, no explanations."
        )
        expand_user = f"Target language(s): {', '.join(target_names)}\nQuestion: {prompt}"
        try:
            raw = await self.router.generate_text(
                "ask_wiki", expand_sys, expand_user, temperature=0.0
            )
            cleaned = re.sub(r"[\r\n•*\-]+", " ", raw or "").strip()
            cleaned = re.sub(r"\s+", " ", cleaned)
            return cleaned[:200]
        except Exception as exc:  # noqa: BLE001
            logger.debug("Cross-lingual keyword expansion skipped: %s", exc)
            return ""

    async def _select_passages(
        self,
        prompt: str,
        *,
        note_ids: list[str] | None = None,
        query_lang: str | None = None,
    ) -> tuple[list[ScoredPassage], list[dict[str, Any]], int]:
        candidate_notes, un_ingested_count = self._load_candidate_notes(note_ids=note_ids)
        if not candidate_notes:
            return [], [], un_ingested_count
        budget = await self._compute_context_budget()
        passages = retrieve_passages(
            prompt,
            candidate_notes,
            token_budget=budget,
            max_passages_per_note=3,
        )

        # Cross-lingual retrieval boost: if query script differs from candidate note languages
        # and lexical BM25 produced weak/fallback scores, expand concise search keywords once.
        detected = query_lang or detect_query_language(prompt)
        q_family = "zh" if detected.startswith("zh") else detected
        other_langs = sorted(
            {
                str(n.get("language") or "en")
                for n in candidate_notes
                if (
                    ("zh" if str(n.get("language") or "en").startswith("zh") else str(n.get("language") or "en"))
                    != q_family
                )
            }
        )
        max_score = max((sp.score for sp in passages), default=0.0)
        if other_langs and max_score <= 1.2:
            expanded = await self._expand_cross_lingual_query(
                prompt, query_lang=detected, target_langs=other_langs
            )
            if expanded:
                reranked = retrieve_passages(
                    f"{prompt} {expanded}",
                    candidate_notes,
                    token_budget=budget,
                    max_passages_per_note=3,
                )
                if reranked:
                    passages = reranked

        return passages, candidate_notes, un_ingested_count

    @staticmethod
    def _build_prompts_from_passages(
        prompt: str,
        mode: str,
        passages: list[ScoredPassage],
        *,
        query_lang: str = "en",
    ) -> tuple[str, str]:
        system_prompt = (
            "You are the VoiceNoteTaker Ask Wiki & Remixing agent. "
            "Use ONLY the provided wiki passages below. Cite every factual point or remixed section inline using "
            "the exact bracket format [Note Title, YYYY-MM-DD]. Never fabricate sources."
        )
        system_prompt += _build_language_instruction(query_lang)
        if mode == "remix":
            system_prompt += (
                " The user wants a remixed camera-ready script combining elements from the sources. "
                "Keep the script natural and spoken, while tagging each borrowed idea inline with [Note Title, YYYY-MM-DD]."
            )

        context_blocks: list[str] = []
        for idx, sp in enumerate(passages, 1):
            p = sp.passage
            kind_label = (
                "Wiki Reference"
                if p.source_kind == "wiki_reference"
                else ("Summary" if p.source_kind == "ai_tldr" else "Raw Transcript")
            )
            context_blocks.append(
                f"### Passage {idx}: {p.title} ({kind_label} · {p.section}) | "
                f"Date: {p.date} | ID: {p.note_id} | Citation: [{p.title}, {p.date}]\n"
                f"{p.text}"
            )
        user_prompt = (
            f"User Request ({mode}): {prompt}\n\n"
            "Relevant Wiki Passages:\n\n" + "\n\n".join(context_blocks)
        )
        return system_prompt, user_prompt

    @staticmethod
    def _notes_for_passages(
        passages: list[ScoredPassage], candidate_notes: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        included_ids = {sp.passage.note_id for sp in passages}
        return [n for n in candidate_notes if n.get("id") in included_ids]

    async def ask(
        self,
        prompt: str,
        *,
        mode: str = "qa",
        note_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        clean_prompt = (prompt or "").strip()
        if not clean_prompt:
            raise ValueError("Prompt cannot be empty.")

        ui_lang = str(config.load_settings().get("ui_language") or "zh-Hant")
        query_lang = detect_query_language(clean_prompt, fallback_zh=ui_lang)

        passages, candidate_notes, un_ingested_count = await self._select_passages(
            clean_prompt, note_ids=note_ids, query_lang=query_lang
        )
        if not passages:
            hint = (
                f"You currently have {un_ingested_count} un-ingested note(s) in raw/notes/. "
                "Open a note and click 'Ingest into Wiki' first so Ask Wiki can search and cite it."
                if un_ingested_count > 0
                else "No ingested notes found yet. Save a note and click 'Ingest into Wiki' first."
            )
            return {
                "answer": hint,
                "citations": [],
                "un_ingested_count": un_ingested_count,
                "mode": mode,
                "can_launch_teleprompter": False,
            }

        system_prompt, user_prompt = self._build_prompts_from_passages(
            clean_prompt, mode, passages, query_lang=query_lang
        )
        try:
            raw_answer = await self.router.generate_text(
                "ask_wiki", system_prompt, user_prompt, temperature=0.2
            )
        except ContextLengthExceededError:
            trimmed = _trim_lowest_ranked_passages(passages)
            if not trimmed:
                raise
            logger.warning(
                "Ask Wiki hit context limit; trimming passages %d -> %d and retrying once.",
                len(passages),
                len(trimmed),
            )
            passages = trimmed
            system_prompt, user_prompt = self._build_prompts_from_passages(
                clean_prompt, mode, passages, query_lang=query_lang
            )
            raw_answer = await self.router.generate_text(
                "ask_wiki", system_prompt, user_prompt, temperature=0.2
            )

        active_sources = self._notes_for_passages(passages, candidate_notes)
        verified_answer, citations = verify_citations(raw_answer, active_sources)
        verified_answer = _normalize_answer_chinese_script(verified_answer, query_lang)

        return {
            "answer": verified_answer,
            "citations": citations,
            "un_ingested_count": un_ingested_count,
            "mode": mode,
            "can_launch_teleprompter": bool(verified_answer.strip()),
        }

    async def ask_stream(
        self,
        prompt: str,
        *,
        mode: str = "qa",
        note_ids: list[str] | None = None,
    ) -> AsyncGenerator[dict[str, Any], None]:
        clean_prompt = (prompt or "").strip()
        if not clean_prompt:
            raise ValueError("Prompt cannot be empty.")

        started_at = time.monotonic()
        ui_lang = str(config.load_settings().get("ui_language") or "zh-Hant")
        query_lang = detect_query_language(clean_prompt, fallback_zh=ui_lang)

        yield {
            "event": "progress",
            "stage": "searching",
            "pct": 15,
            "message": "Searching ingested wiki...",
            "elapsed_seconds": 0,
        }

        passages, candidate_notes, un_ingested_count = await self._select_passages(
            clean_prompt, note_ids=note_ids, query_lang=query_lang
        )
        if not passages:
            msg = (
                f"You have {un_ingested_count} un-ingested note(s). Click 'Ingest into Wiki' on a note first."
                if un_ingested_count > 0
                else "No ingested notes found yet."
            )
            yield {
                "event": "progress",
                "stage": "complete",
                "pct": 100,
                "message": "Complete",
                "elapsed_seconds": int(time.monotonic() - started_at),
            }
            yield {
                "event": "done",
                "answer": msg,
                "citations": [],
                "un_ingested_count": un_ingested_count,
                "mode": mode,
                "can_launch_teleprompter": False,
            }
            return

        unique_note_count = len({sp.passage.note_id for sp in passages})
        yield {
            "event": "progress",
            "stage": "context",
            "pct": 30,
            "message": f"Selected {len(passages)} passage(s) from {unique_note_count} note(s)...",
            "elapsed_seconds": int(time.monotonic() - started_at),
        }

        for attempt in range(2):
            system_prompt, user_prompt = self._build_prompts_from_passages(
                clean_prompt, mode, passages, query_lang=query_lang
            )
            yield {
                "event": "progress",
                "stage": "thinking",
                "pct": 45,
                "message": (
                    "Trimming context & retrying..."
                    if attempt == 1
                    else "Model reading context & thinking..."
                ),
                "elapsed_seconds": int(time.monotonic() - started_at),
            }

            queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
            chunks: list[str] = []
            stream_error: dict[str, BaseException] = {}

            async def _collect_notice(payload: dict[str, Any]) -> None:
                await queue.put({"_kind": "notice", **payload})

            async def _produce() -> None:
                try:
                    async for token in self.router.stream_text(
                        "ask_wiki",
                        system_prompt,
                        user_prompt,
                        temperature=0.2,
                        notice_cb=_collect_notice,
                    ):
                        await queue.put({"_kind": "token", "text": token})
                except BaseException as exc:  # noqa: BLE001
                    stream_error["error"] = exc
                finally:
                    await queue.put({"_kind": "done"})

            producer = asyncio.create_task(_produce())
            got_first_token = False
            thinking_pct = 45
            try:
                while True:
                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=2.0)
                    except TimeoutError:
                        elapsed = int(time.monotonic() - started_at)
                        if not got_first_token:
                            thinking_pct = min(80, thinking_pct + 2)
                            yield {
                                "event": "progress",
                                "stage": "thinking",
                                "pct": thinking_pct,
                                "message": "Model reading context & thinking...",
                                "elapsed_seconds": elapsed,
                            }
                        continue

                    kind = item.pop("_kind", "")
                    if kind == "notice":
                        item.setdefault("event", "notice")
                        yield item
                    elif kind == "token":
                        got_first_token = True
                        token_text = str(item.get("text") or "")
                        chunks.append(token_text)
                        yield {"event": "token", "text": token_text}
                    elif kind == "done":
                        break
            finally:
                if not producer.done():
                    producer.cancel()

            if "error" in stream_error:
                err = stream_error["error"]
                if (
                    attempt == 0
                    and not got_first_token
                    and isinstance(err, ContextLengthExceededError)
                ):
                    trimmed = _trim_lowest_ranked_passages(passages)
                    if trimmed:
                        logger.warning(
                            "Ask Wiki stream hit context limit; trimming passages %d -> %d and retrying once.",
                            len(passages),
                            len(trimmed),
                        )
                        passages = trimmed
                        continue
                raise err

            yield {
                "event": "progress",
                "stage": "verifying",
                "pct": 85,
                "message": "Verifying citations...",
                "elapsed_seconds": int(time.monotonic() - started_at),
            }
            active_sources = self._notes_for_passages(passages, candidate_notes)
            verified_answer, citations = verify_citations("".join(chunks), active_sources)
            verified_answer = _normalize_answer_chinese_script(verified_answer, query_lang)
            yield {
                "event": "progress",
                "stage": "complete",
                "pct": 100,
                "message": "Complete",
                "elapsed_seconds": int(time.monotonic() - started_at),
            }
            yield {
                "event": "done",
                "answer": verified_answer,
                "citations": citations,
                "un_ingested_count": un_ingested_count,
                "mode": mode,
                "can_launch_teleprompter": bool(verified_answer.strip()),
            }
            return
