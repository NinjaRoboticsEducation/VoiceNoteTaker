"""Strictly read-only ADK ToolContext tools for searching and reading the Personal Notes Wiki."""

from __future__ import annotations

from typing import Any

from google.adk.tools import ToolContext

from ..wiki.service import PersonalWikiService, _load_llmwiki


def make_wiki_tools(wiki_service: PersonalWikiService) -> list[Any]:
    """Creates read-only ToolContext functions bound to a PersonalWikiService."""

    def search_notes_wiki(
        tool_context: ToolContext,
        query: str,
        language: str = "",
        tag: str = "",
    ) -> dict[str, Any]:
        """Searches ingested wiki pages and notes, reporting any remaining un-ingested notes."""
        root = wiki_service.ensure_initialized()
        lw = _load_llmwiki(root)
        cfg = lw["config"].Config.load(root)
        bundle_hits = [
            item.to_dict()
            for item in lw["search"].search_bundle(cfg.bundle_root, query, limit=10)
        ]
        ingested_notes = wiki_service.list_notes(
            q=query,
            language=language,
            tag=tag,
            ingestion_status="ingested",
        )
        all_notes = wiki_service.list_notes()
        un_ingested_count = sum(1 for n in all_notes if n["ingestion_status"] == "not_ingested")

        tool_context.state["last_wiki_search_query"] = query
        tool_context.state["un_ingested_count"] = un_ingested_count
        return {
            "query": query,
            "wiki_hits": bundle_hits,
            "ingested_notes": ingested_notes,
            "un_ingested_count": un_ingested_count,
        }

    def load_note_source(tool_context: ToolContext, note_id: str) -> dict[str, Any]:
        """Loads a saved note's metadata and transcript strictly read-only from raw/notes/."""
        note = wiki_service.get_note(note_id)
        loaded = list(tool_context.state.get("loaded_source_ids") or [])
        if note["id"] not in loaded:
            loaded.append(note["id"])
        tool_context.state["loaded_source_ids"] = loaded
        return {
            "id": note["id"],
            "title": note["title"],
            "date": note["date"],
            "language": note["language"],
            "tags": note["tags"],
            "ingestion_status": note["ingestion_status"],
            "final_transcript": note["final_transcript"],
        }

    def list_ingested_notes(tool_context: ToolContext) -> dict[str, Any]:
        """Lists all ingested notes available for Q&A and remixing, plus un-ingested count."""
        all_notes = wiki_service.list_notes()
        ingested = [n for n in all_notes if n["ingestion_status"] == "ingested"]
        un_ingested_count = len(all_notes) - len(ingested)
        tool_context.state["un_ingested_count"] = un_ingested_count
        return {
            "ingested_notes": ingested,
            "un_ingested_count": un_ingested_count,
        }

    return [search_notes_wiki, load_note_source, list_ingested_notes]
