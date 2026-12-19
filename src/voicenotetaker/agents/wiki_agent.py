"""Ask Wiki & Content Remixing ADK 2.x retrieval service with citation verification."""

from __future__ import annotations

import asyncio
import re
import time
from collections.abc import AsyncGenerator
from typing import Any

from google.adk.agents import LlmAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.models.base_llm import BaseLlm
from google.genai import types

from ..models.router import HybridModelRouter
from ..wiki.service import PersonalWikiService
from .wiki_tools import make_wiki_tools

CITATION_BRACKET_RE = re.compile(r"\[([^\[\]]+?),\s*(\d{4}-\d{2}-\d{2})\]")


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
            # Reject hallucinated citation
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


class WikiAgentService:
    """Read-only Ask Wiki Q&A and script remixing powered by ADK 2.x LlmAgent + ToolContext."""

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

    def _select_sources(
        self, prompt: str, note_ids: list[str] | None = None
    ) -> tuple[list[dict[str, Any]], int]:
        all_notes = self.wiki_service.list_notes()
        un_ingested_count = sum(1 for n in all_notes if n["ingestion_status"] == "not_ingested")
        ingested_summaries = [n for n in all_notes if n["ingestion_status"] == "ingested"]

        if note_ids:
            selected_ids = set(note_ids)
            chosen_summaries = [n for n in all_notes if n["id"] in selected_ids]
        else:
            tokens = {tok.lower() for tok in re.findall(r"[\w\u4e00-\u9fff\u3040-\u30ff]+", prompt) if len(tok) > 1}
            scored: list[tuple[int, dict[str, Any]]] = []
            for summary in ingested_summaries:
                detail = self.wiki_service.get_note(summary["id"])
                hay = f"{detail['title']} {' '.join(detail['tags'])} {detail['final_transcript']}".lower()
                score = sum(1 for tok in tokens if tok in hay)
                scored.append((score, detail))
            scored.sort(key=lambda pair: pair[0], reverse=True)
            positive = [item for score, item in scored if score > 0]
            chosen_details = (positive or [item for _, item in scored])[:6]
            return chosen_details, un_ingested_count

        details = [self.wiki_service.get_note(n["id"]) for n in chosen_summaries[:6]]
        return details, un_ingested_count

    @staticmethod
    def _build_prompts(
        prompt: str, mode: str, sources: list[dict[str, Any]]
    ) -> tuple[str, str]:
        system_prompt = (
            "You are the VoiceNoteTaker Ask Wiki & Remixing agent. "
            "Use ONLY the provided note sources below. Cite every factual point or remixed section inline using "
            "the exact bracket format [Note Title, YYYY-MM-DD]. Never fabricate sources."
        )
        if mode == "remix":
            system_prompt += (
                " The user wants a remixed camera-ready script combining elements from the sources. "
                "Keep the script natural and spoken, while tagging each borrowed idea inline with [Note Title, YYYY-MM-DD]."
            )

        context_blocks: list[str] = []
        for idx, src in enumerate(sources, 1):
            d = _short_date(str(src.get("date") or ""))
            context_blocks.append(
                f"### Source {idx}: {src['title']} | Date: {d} | ID: {src['id']} | Citation: [{src['title']}, {d}]\n"
                f"{src['final_transcript']}"
            )
        user_prompt = f"User Request ({mode}): {prompt}\n\nAvailable Wiki Sources:\n\n" + "\n\n".join(context_blocks)
        return system_prompt, user_prompt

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

        sources, un_ingested_count = self._select_sources(clean_prompt, note_ids=note_ids)
        if not sources:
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

        system_prompt, user_prompt = self._build_prompts(clean_prompt, mode, sources)
        raw_answer = await self.router.generate_text(
            "ask_wiki", system_prompt, user_prompt, temperature=0.2
        )
        verified_answer, citations = verify_citations(raw_answer, sources)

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
        yield {
            "event": "progress",
            "stage": "searching",
            "pct": 15,
            "message": "Searching ingested wiki...",
            "elapsed_seconds": 0,
        }

        sources, un_ingested_count = self._select_sources(clean_prompt, note_ids=note_ids)
        if not sources:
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

        yield {
            "event": "progress",
            "stage": "context",
            "pct": 30,
            "message": f"Found {len(sources)} source note(s)...",
            "elapsed_seconds": int(time.monotonic() - started_at),
        }

        system_prompt, user_prompt = self._build_prompts(clean_prompt, mode, sources)
        yield {
            "event": "progress",
            "stage": "thinking",
            "pct": 45,
            "message": "Model reading context & thinking...",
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
            raise stream_error["error"]

        yield {
            "event": "progress",
            "stage": "verifying",
            "pct": 85,
            "message": "Verifying citations...",
            "elapsed_seconds": int(time.monotonic() - started_at),
        }
        verified_answer, citations = verify_citations("".join(chunks), sources)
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
