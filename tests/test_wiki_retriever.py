"""Tests for pure-Python BM25 passage retriever, context budgeting, and Ask Wiki error handling."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from voicenotetaker.agents.wiki_agent import WikiAgentService
from voicenotetaker.main import create_app
from voicenotetaker.models.router import (
    ContextLengthExceededError,
    HybridModelRouter,
    LocalNetworkViolationError,
    is_context_length_exceeded_error,
)
from voicenotetaker.wiki.retriever import (
    chunk_text_overlapping,
    estimate_tokens,
    retrieve_passages,
    tokenize_multilingual,
)
from voicenotetaker.wiki.service import PersonalWikiService


def test_multilingual_tokenizer_and_chunking() -> None:
    en_toks = tokenize_multilingual("What are the 4 modern AI product development techniques?")
    assert "what" not in en_toks
    assert "the" not in en_toks
    assert "are" not in en_toks
    assert "modern" in en_toks
    assert "techniques" in en_toks

    ja_toks = tokenize_multilingual("SNS成長の戦略について")
    # Contains CJK unigrams and bigrams so unspaced Japanese queries match
    assert "成" in ja_toks
    assert "長" in ja_toks
    assert "成長" in ja_toks
    assert "戦略" in ja_toks

    # EN overlapping chunking
    long_en = " ".join(f"word{i}" for i in range(950))
    en_chunks = chunk_text_overlapping(long_en)
    assert len(en_chunks) >= 3
    assert "word399" in en_chunks[0]
    # Overlap carries tail words into next chunk
    assert "word360" in en_chunks[1]

    # CJK overlapping chunking
    long_ja = "音声認識の精度を上げるための重要なポイントです。" * 80
    ja_chunks = chunk_text_overlapping(long_ja)
    assert len(ja_chunks) >= 2


def test_retriever_scale_25_long_notes_under_8192_slot_budget() -> None:
    # 25 synthetic long notes (~8 KB each = ~200 KB total)
    filler = "Systems reliability requires careful measurement and clean observability practices. " * 95
    notes: list[dict[str, Any]] = []
    for i in range(25):
        title = f"Note {i}: General Architecture"
        body = filler
        if i == 17:
            title = "4 Modern AI Product Development Techniques"
            body = "Evaluation driven development and rapid prototyping power modern AI products. " + filler
        notes.append(
            {
                "id": f"2026-12-{i + 1:02d}-note-{i}",
                "title": title,
                "date": f"2026-12-{i + 1:02d}T10:00:00Z",
                "tags": ["ai", "product"] if i == 17 else ["architecture"],
                "final_transcript": body,
                "wiki_reference_text": f"## Overview\n\nCompact summary for {title}.\n",
            }
        )

    slot_budget = 8192 - 2500  # 5692 tokens
    selected = retrieve_passages(
        "4 modern AI product development techniques evaluation prototyping",
        notes,
        token_budget=slot_budget,
        max_passages_per_note=3,
    )
    assert len(selected) > 0
    total_tokens = sum(sp.passage.token_estimate for sp in selected)
    assert total_tokens <= slot_budget
    # Target note ranked first with title/tag/phrase boosts
    assert selected[0].passage.note_id == "2026-12-18-note-17"
    # Per-note diversity cap enforced
    counts: dict[str, int] = {}
    for sp in selected:
        counts[sp.passage.note_id] = counts.get(sp.passage.note_id, 0) + 1
    assert max(counts.values()) <= 3

    # Broad query falls back to compact per-note overviews without dumping raw transcripts
    broad = retrieve_passages(
        "Summarize everything across all my notes",
        notes,
        token_budget=slot_budget,
    )
    assert len(broad) >= 5
    assert sum(estimate_tokens(sp.passage.text) for sp in broad) <= slot_budget


def test_context_length_error_detection() -> None:
    assert is_context_length_exceeded_error(
        RuntimeError("request (12691 tokens) exceeds the available context size (8192 tokens)")
    )
    assert is_context_length_exceeded_error(
        RuntimeError("INVALID_ARGUMENT: input token count exceeds the maximum number of tokens")
    )
    assert not is_context_length_exceeded_error(RuntimeError("rate limit 429 exceeded"))


@pytest.mark.asyncio
async def test_ask_wiki_overflow_retry_once_and_clean_http_error_mapping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    # Avoid hitting any live local llama-server on :8080 during test setup
    async def _fake_ingest_gen(*_a: Any, **_kw: Any) -> str:
        return "## Overview\n\nSynthetic AI product development summary."

    monkeypatch.setattr(router, "generate_text", _fake_ingest_gen)

    # Ingest 3 long notes
    created_ids: list[str] = []
    for idx in range(3):
        note = wiki_svc.save_note(
            title=f"AI Technique {idx}",
            final_script=("AI product development evaluation prototyping metrics. " * 220),
            language="en",
            tags=["ai", "product"],
        )["note"]
        await wiki_svc.ingest_note(note["id"], router)
        created_ids.append(note["id"])

    agent = WikiAgentService(router, wiki_svc)

    # 1. Forced overflow on attempt 1 -> drops lowest 35% of passages & succeeds on attempt 2
    calls: list[int] = []

    async def _overflow_once(
        _task: str, _sys: str, user_prompt: str, temperature: float = 0.2, **_kw: Any
    ) -> str:
        passage_count = user_prompt.count("### Passage ")
        calls.append(passage_count)
        if len(calls) == 1:
            raise ContextLengthExceededError("request exceeds the available context size")
        cited = next(
            (wiki_svc.get_note(cid) for cid in created_ids if cid in user_prompt),
            wiki_svc.get_note(created_ids[0]),
        )
        return f"Grounded summary [{cited['title']}, {cited['date'][:10]}]."

    monkeypatch.setattr(router, "generate_text", _overflow_once)
    ans = await agent.ask("AI product development evaluation")
    assert len(calls) == 2
    assert calls[1] < calls[0]
    assert len(ans["citations"]) == 1

    # 2. Persistent errors return structured JSON (422, 502, 504, 403), NEVER 500
    app = create_app(router=router, wiki_service=wiki_svc, wiki_agent_service=agent)
    with TestClient(app) as client:
        async def _always_overflow(*_a: Any, **_kw: Any) -> str:
            raise ContextLengthExceededError("still exceeds context")

        monkeypatch.setattr(router, "generate_text", _always_overflow)
        r422 = client.post("/api/wiki/ask", json={"prompt": "AI product evaluation"})
        assert r422.status_code == 422
        assert r422.json()["error_code"] == "context_length_exceeded"

        async def _always_http_err(*_a: Any, **_kw: Any) -> str:
            req = httpx.Request("POST", "http://127.0.0.1:8080/v1/chat/completions")
            resp = httpx.Response(503, request=req)
            raise httpx.HTTPStatusError("upstream bad", request=req, response=resp)

        monkeypatch.setattr(router, "generate_text", _always_http_err)
        r502 = client.post("/api/wiki/ask", json={"prompt": "AI product evaluation"})
        assert r502.status_code == 502
        assert r502.json()["error_code"] == "upstream_http_error"

        async def _always_timeout(*_a: Any, **_kw: Any) -> str:
            raise httpx.ReadTimeout("timed out")

        monkeypatch.setattr(router, "generate_text", _always_timeout)
        r504 = client.post("/api/wiki/ask", json={"prompt": "AI product evaluation"})
        assert r504.status_code == 504
        assert r504.json()["error_code"] == "upstream_timeout"

        async def _always_privacy(*_a: Any, **_kw: Any) -> str:
            raise LocalNetworkViolationError("blocked in local mode")

        monkeypatch.setattr(router, "generate_text", _always_privacy)
        r403 = client.post("/api/wiki/ask", json={"prompt": "AI product evaluation"})
        assert r403.status_code == 403
        assert r403.json()["error_code"] == "local_network_violation"

        # Stream endpoint emits structured error event with error_code
        async def _stream_overflow(*_a: Any, **_kw: Any) -> Any:
            raise ContextLengthExceededError("stream overflow")
            yield ""  # pragma: no cover

        monkeypatch.setattr(router, "stream_text", _stream_overflow)
        with client.stream("POST", "/api/wiki/ask/stream", json={"prompt": "AI product evaluation"}) as sresp:
            body = "".join(sresp.iter_text())
        assert "event: error" in body
        assert "context_length_exceeded" in body


@pytest.mark.asyncio
async def test_ask_wiki_cross_lingual_retrieval_and_native_translation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from voicenotetaker.agents.wiki_agent import detect_query_language

    assert detect_query_language("筆記裡提到讓社群媒體成長十倍的核心策略是什麼？") == "zh-Hant"
    assert detect_query_language("笔记里提到让社交媒体成长十倍的核心策略是什么？") == "zh-Hans"
    assert detect_query_language("SNSを10倍速く成長させるコツは何ですか？") == "ja"
    assert detect_query_language("How do I grow social media 10x faster?") == "en"

    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    async def _fake_ingest(*_a: Any, **_kw: Any) -> str:
        return "## Overview\n\nBuild visual moats and anti-slop hooks to grow social media 10x faster."

    monkeypatch.setattr(router, "generate_text", _fake_ingest)
    note = wiki_svc.save_note(
        title="You Will Hate This, But It’ll Grow Your Social Media 10x Faster",
        final_script="Build visual moats, strong hooks, and anti-slop content to grow social media 10x faster.",
        language="en",
        tags=["Visual Moats", "Social Media"],
    )["note"]
    await wiki_svc.ingest_note(note["id"], router)
    date_short = note["date"][:10]

    captured_prompts: list[tuple[str, str]] = []

    async def _cross_lingual_mock(
        _task: str, system_prompt: str, user_prompt: str, **_kw: Any
    ) -> str:
        captured_prompts.append((system_prompt, user_prompt))
        if "cross-lingual document retrieval" in system_prompt:
            return "social media grow 10x faster visual moats hooks"
        # Intentionally include 1 Simplified char ('体') to verify post-normalization outside citations
        return (
            "要在社群媒体快速成長，核心是建立獨特的視覺護城河，避免流於平庸的 AI 模板內容 "
            f"[You Will Hate This, But It’ll Grow Your Social Media 10x Faster, {date_short}]。"
        )

    monkeypatch.setattr(router, "generate_text", _cross_lingual_mock)
    agent = WikiAgentService(router, wiki_svc)
    res = await agent.ask("請問筆記裡提到讓社群媒體成長十倍的核心策略是什麼？")

    # 1. Triggered cross-lingual keyword expansion + final semantic answer
    assert len(captured_prompts) == 2
    final_sys, final_user = captured_prompts[1]
    assert "Traditional Chinese" in final_sys
    assert "semantic translation" in final_sys
    assert "visual moats" in final_user.lower()
    # 2. Pure Traditional Chinese outside citation brackets + verified citation preserved verbatim
    assert "社群媒體" in res["answer"]
    assert "社群媒体" not in res["answer"]
    assert len(res["citations"]) == 1
    assert res["citations"][0]["title"] == "You Will Hate This, But It’ll Grow Your Social Media 10x Faster"
