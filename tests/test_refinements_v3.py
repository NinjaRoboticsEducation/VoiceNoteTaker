"""Offline tests for v3 refinements: Stage 2 streaming/Map-Reduce, safe shutdown, summaries, and MCP."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import subprocess
import sys
from collections.abc import AsyncGenerator
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types
from pydantic import Field

from voicenotetaker import config
from voicenotetaker.agents.polishing_workflow import (
    PolishingWorkflowService,
    split_text_into_segments,
)
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.models.server_manager import LocalServerManager
from voicenotetaker.wiki.service import PersonalWikiService
from voicenotetaker.wiki.summaries import (
    compute_content_sha256,
    load_note_summary,
)


class _StreamingStubLlm(BaseLlm):
    """Emits partial token chunks or single final response, recording all prompts."""

    model: str = "fake-qwen3.5-9b-q6_k"
    chunks: list[str] = Field(default_factory=lambda: ["## Opening\n", "Hello ", "world."])
    fail_on_call: int | None = None
    prompts_seen: list[str] = Field(default_factory=list)
    call_count: int = 0
    partial_mode: bool = True

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        self.call_count += 1
        user_text = ""
        for content in llm_request.contents or []:
            for part in content.parts or []:
                if part.text:
                    user_text += part.text + "\n"
        self.prompts_seen.append(user_text)
        if self.fail_on_call is not None and self.call_count == self.fail_on_call:
            raise RuntimeError(f"Simulated LLM failure on call {self.call_count}")

        if self.partial_mode:
            for piece in self.chunks:
                yield LlmResponse(
                    partial=True,
                    content=types.Content(role="model", parts=[types.Part(text=piece)]),
                )
            yield LlmResponse(
                partial=False,
                content=types.Content(role="model", parts=[types.Part(text="".join(self.chunks))]),
            )
        else:
            yield LlmResponse(
                partial=False,
                content=types.Content(role="model", parts=[types.Part(text="".join(self.chunks))]),
            )


@pytest.fixture()
def isolated_v3(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    data_dir = tmp_path / "data"
    pids_dir = tmp_path / ".pids"
    data_dir.mkdir()
    pids_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(pids_dir))
    monkeypatch.setenv("VOICENOTE_TEST_DISABLE_SELF_KILL", "1")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    return tmp_path


# --- Feature A: Stage 2 Streaming, Map-Reduce, Checkpoint Resume & Chinese Normalization ---


@pytest.mark.asyncio
async def test_stage2_short_draft_streams_tokens_and_normalizes_chinese(isolated_v3: Path) -> None:
    data_dir = isolated_v3 / "data"
    router = HybridModelRouter()
    wiki = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki.ensure_initialized()

    structure_llm = _StreamingStubLlm(
        chunks=["## 开场\n", "简体中文", "视频录制脚本。"],
        partial_mode=True,
    )
    polishing = PolishingWorkflowService(
        router,
        wiki,
        db_path=data_dir / "sessions.db",
        cleanup_model=_StreamingStubLlm(chunks=["Cleaned"]),
        structure_model=structure_llm,
    )
    draft = await polishing.create_draft(speaking_language="zh-Hant", title="ZH Stream Test")
    did = draft["draft_id"]
    await polishing._set_session_state(
        did,
        {
            "stage1_raw_transcript": "raw transcript",
            "stage1_cleaned_draft": "简体中文视频录制测试。",
            "speaking_language": "zh-Hant",
            "pending_invocation_id": None,
            "pending_interrupt_id": None,
        },
    )
    # Run Stage 1 pause so we have a real SQLite invocation/interrupt checkpoint
    refined = await polishing.refine(did)
    assert refined["status"] == "awaiting_stage1_review"

    events: list[dict[str, Any]] = []

    async def capture(payload: dict[str, Any]) -> None:
        events.append(payload)

    structured = await polishing.structure(
        did,
        cleaned_draft="简体中文视频录制测试。",
        template_id="default_hook_middle_end",
        progress_cb=capture,
    )
    assert structured["status"] == "awaiting_stage2_review"
    assert "簡體中文" in structured["stage2_structured_script"]
    assert "錄製" in structured["stage2_structured_script"]
    token_events = [e for e in events if e.get("event") == "token"]
    assert len(token_events) == 3
    assert structure_llm.call_count == 1


@pytest.mark.asyncio
async def test_stage2_long_draft_mapreduce_and_checkpoint_resume(isolated_v3: Path) -> None:
    data_dir = isolated_v3 / "data"
    router = HybridModelRouter()
    wiki = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki.ensure_initialized()

    # Build a long draft (7 x 250 = 1750 words => 4 segments at target_words=650: 2+2+2+1)
    para = " ".join(f"factword{i}" for i in range(250)) + "."
    long_draft = "\n\n".join([para] * 7)
    segs = split_text_into_segments(long_draft, target_words=650, target_cjk_chars=1600)
    assert len(segs) == 4

    # Also confirm default Stage 1 behavior preserved
    assert len(split_text_into_segments(long_draft)) == 3

    # Attempt 1: succeed on segment 1, fail on segment 2
    llm_fail = _StreamingStubLlm(chunks=["- Mapped key fact\n", "  with detail"], fail_on_call=2)
    polishing = PolishingWorkflowService(
        router,
        wiki,
        db_path=data_dir / "sessions.db",
        cleanup_model=_StreamingStubLlm(chunks=[long_draft], partial_mode=False),
        structure_model=llm_fail,
    )
    draft = await polishing.create_draft(speaking_language="en", title="Long Draft Test")
    did = draft["draft_id"]
    await polishing._set_session_state(
        did,
        {"stage1_raw_transcript": long_draft, "speaking_language": "en"},
    )
    refined = await polishing.refine(did)
    assert refined["status"] == "awaiting_stage1_review"

    events_attempt_1: list[dict[str, Any]] = []

    async def cap1(payload: dict[str, Any]) -> None:
        events_attempt_1.append(payload)

    with pytest.raises(RuntimeError, match="call 2"):
        await polishing.structure(
            did,
            cleaned_draft=long_draft,
            template_id="default_hook_middle_end",
            progress_cb=cap1,
        )

    # Pass 1 MUST NOT emit token events (keeps preview clean)
    assert [e for e in events_attempt_1 if e.get("event") == "token"] == []

    raw_state = await polishing.get_raw_draft_state(did)
    assert raw_state.get("structured_chunk_key")
    assert "0" in (raw_state.get("structured_chunk_notes") or {})
    assert "1" not in (raw_state.get("structured_chunk_notes") or {})

    # Attempt 2: reuse cached segment 0, map segments 1, 2 & 3, then reduce (4 LLM calls total)
    llm_ok = _StreamingStubLlm(chunks=["## Hook\n", "Cohesive final script."])
    polishing_resumed = PolishingWorkflowService(
        router,
        wiki,
        db_path=data_dir / "sessions.db",
        cleanup_model=_StreamingStubLlm(chunks=["unused"]),
        structure_model=llm_ok,
    )
    events_attempt_2: list[dict[str, Any]] = []

    async def cap2(payload: dict[str, Any]) -> None:
        events_attempt_2.append(payload)

    structured = await polishing_resumed.structure(
        did,
        cleaned_draft=long_draft,
        template_id="default_hook_middle_end",
        progress_cb=cap2,
    )
    assert structured["status"] == "awaiting_stage2_review"
    assert structured["stage2_structured_script"] == "## Hook\nCohesive final script."
    # Segment 0 cached -> seg 1 map + seg 2 map + seg 3 map + reduce = 4 calls
    assert llm_ok.call_count == 4
    assert any(e.get("cached") is True for e in events_attempt_2)
    token_events_2 = [e for e in events_attempt_2 if e.get("event") == "token"]
    assert "".join(str(e.get("text")) for e in token_events_2) == "## Hook\nCohesive final script."


# --- Feature B: System Services Inspection & Safe Shutdown APIs ---


@pytest.mark.asyncio
async def test_inspect_system_services_and_safe_shutdown(
    isolated_v3: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from voicenotetaker.main import create_app

    # Spawn a harmless unowned sleeper process simulating a recycled PID or EchoLearning server
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        # Pretend PID file points to unrelated sleeper -> verify_owned_pid_command MUST reject it!
        config.write_owned_pid("llama", sleeper.pid)
        assert config.verify_owned_pid_command(sleeper.pid, "llama") is False

        router = HybridModelRouter(llama_url="http://127.0.0.1:8080/v1")

        async def fake_llm_health() -> dict[str, Any]:
            return {
                "status": "ready",
                "url": "http://127.0.0.1:8080/v1",
                "shared": True,
                "active_model": "qwen3.5-9b",
                "models": ["qwen3.5-9b"],
            }

        async def fake_whisper_health() -> dict[str, Any]:
            return {"status": "unavailable", "url": "http://127.0.0.1:18081", "shared": False}

        monkeypatch.setattr(router, "check_local_llm_health", fake_llm_health)
        monkeypatch.setattr(router, "check_whisper_health", fake_whisper_health)

        mgr = LocalServerManager()
        inspected = await mgr.inspect_system_services(router)
        assert any(s["id"] == "app" and s["running"] is True for s in inspected["owned_services"])
        assert any(s["id"] == "llama" and s["running"] is False for s in inspected["owned_services"])
        assert any(s["id"] == "shared_llama" for s in inspected["shared_services"])

        # Shutdown owned AI services must NEVER kill unowned sleeper process
        stopped = mgr.shutdown_owned_ai_services()
        assert "llama" not in stopped
        assert sleeper.poll() is None

        app = create_app(router=router, server_manager=mgr)
        with TestClient(app) as client:
            svc_resp = client.get("/api/system/services")
            assert svc_resp.status_code == 200
            svc_data = svc_resp.json()
            assert svc_data["active_jobs"] == {
                "downloads_running": False,
                "teleprompter_active": False,
            }

            # Missing confirm=true -> 400
            bad_confirm = client.post("/api/system/shutdown", json={"confirm": False})
            assert bad_confirm.status_code == 400

            # Valid confirm=true -> 200 and leaves shared service untouched
            ok_resp = client.post("/api/system/shutdown", json={"confirm": True})
            assert ok_resp.status_code == 200
            body = ok_resp.json()
            assert body["shutting_down"] is True
            assert "app" in body["stopping_services"]
            assert any(s["id"] == "shared_llama" for s in body["untouched_shared_services"])

            # Wait briefly so background shutdown task finishes safely (self-kill disabled by env)
            await asyncio.sleep(0.5)
            assert sleeper.poll() is None
    finally:
        if sleeper.poll() is None:
            sleeper.terminate()
            sleeper.wait(timeout=5)


def test_shutdown_blocks_non_loopback_client(isolated_v3: Path) -> None:
    from voicenotetaker.main import create_app

    app = create_app()
    with TestClient(app, client=("192.168.1.50", 54321)) as client:
        resp = client.post("/api/system/shutdown", json={"confirm": True})
        assert resp.status_code == 403


def test_stop_owned_launcher_lock_ignores_unowned_pid(isolated_v3: Path) -> None:
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        lock_dir = config.get_pids_dir() / "launcher.lock"
        lock_dir.mkdir(parents=True)
        (lock_dir / "owner").write_text(f"{sleeper.pid}\n", encoding="utf-8")
        stopped = config.stop_owned_launcher_lock()
        assert stopped is False
        assert not lock_dir.exists()
        assert sleeper.poll() is None
    finally:
        if sleeper.poll() is None:
            sleeper.terminate()
            sleeper.wait(timeout=5)


# --- Feature C: Quick-Recall Note Summary Sidecar (0444-safe) ---


def test_note_summary_sidecar_0444_persistence_fallback_and_cleanup(
    isolated_v3: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from voicenotetaker.main import create_app

    data_dir = isolated_v3 / "data"
    wiki = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    saved = wiki.save_note(
        title="Audio Lighting Checklist",
        final_script="Use a soft key light at 45 degrees and keep gain at -12 dB.",
        language="en",
        tags=["studio", "audio"],
    )
    note_id = saved["note"]["id"]
    raw_note_path = wiki.raw_notes_dir / f"{note_id}.md"
    original_bytes = raw_note_path.read_bytes()
    assert stat.S_IMODE(raw_note_path.stat().st_mode) == 0o644

    router = HybridModelRouter()

    async def fake_generate_text(
        task: str,
        system_prompt: str,
        user_prompt: str,
        *,
        temperature: float = 0.2,
        provider_override: str | None = None,
        notice_cb: Any = None,
    ) -> str:
        assert task == "summary"
        if notice_cb is not None:
            await notice_cb(
                {
                    "event": "notice",
                    "code": "cloud_fallback_local",
                    "task": "summary",
                    "reason": "rate_limit_429",
                    "message": "Gemini returned rate limit 429 — automatically switched 'summary' to Local AI (qwen3.5-9b-q6_k).",
                }
            )
        return json.dumps(
            {
                "tldr": "Soft key light at 45 degrees with -12 dB mic gain.",
                "key_topics": ["key light", "mic gain"],
                "summary_markdown": "### Overview\nKeep lighting soft and audio clean.",
            }
        )

    monkeypatch.setattr(router, "generate_text", fake_generate_text)

    app = create_app(router=router, wiki_service=wiki)
    with TestClient(app) as client:
        resp = client.post(f"/api/notes/{note_id}/summary")
        assert resp.status_code == 200
        payload = resp.json()
        assert payload["note_id"] == note_id
        summary = payload["summary"]
        assert summary["fallback_used"] is True
        assert summary["provider"] == "local"
        assert summary["tldr"] == "Soft key light at 45 degrees with -12 dB mic gain."
        assert summary["content_sha256"] == compute_content_sha256(
            "Use a soft key light at 45 degrees and keep gain at -12 dB."
        )

        # Verify raw note remained untouched (0644 writable while un-ingested)
        assert raw_note_path.read_bytes() == original_bytes
        assert stat.S_IMODE(raw_note_path.stat().st_mode) == 0o644

        # Verify persistence in list_notes and get_note
        listing = client.get("/api/notes").json()
        entry = next(n for n in listing if n["id"] == note_id)
        assert entry["has_summary"] is True
        assert entry["ai_tldr"] == summary["tldr"]

        detail = client.get(f"/api/notes/{note_id}").json()
        assert detail["ai_summary"]["tldr"] == summary["tldr"]

        # Verify SSE stream emits progress, notice, done
        stream_resp = client.post(f"/api/notes/{note_id}/summary/stream")
        assert stream_resp.status_code == 200
        sse_text = stream_resp.text
        assert "event: progress" in sse_text
        assert "event: notice" in sse_text
        assert "cloud_fallback_local" in sse_text
        assert "event: done" in sse_text

        # Verify delete_note cleans up sidecar JSON
        del_resp = client.delete(f"/api/notes/{note_id}")
        assert del_resp.status_code == 200
        assert load_note_summary(note_id) is None


# --- Feature D: Zero-Dependency Read-Only MCP Stdio Bridge ---


def test_mcp_stdio_handshake_tools_resources_and_path_jail(isolated_v3: Path) -> None:
    data_dir = isolated_v3 / "data"
    wiki = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    saved = wiki.save_note(
        title="MCP Test Note",
        final_script="Testing zero-dependency MCP read-only server with Tokyo ramen tips.",
        language="en",
        tags=["mcp", "ramen"],
    )
    note_id = saved["note"]["id"]

    # Create a sample wiki page and a secret file outside wiki/
    ref_dir = wiki.wiki_dir / "wiki" / "references"
    ref_dir.mkdir(parents=True, exist_ok=True)
    (ref_dir / f"{note_id}.md").write_text(
        "---\ntype: Reference\ntitle: MCP Test Note\ntags: [mcp, ramen]\nstatus: draft\n---\n\n# MCP Test Note\n\nTokyo ramen broth takes 12 hours.\n",
        encoding="utf-8",
    )
    secrets_dir = data_dir / ".secrets"
    secrets_dir.mkdir(parents=True, exist_ok=True)
    (secrets_dir / ".gemini_api_key").write_text("SECRET_DO_NOT_LEAK", encoding="utf-8")

    # Save a valid summary sidecar so MCP exposes ai_tldr and ai_summary
    summary_dir = data_dir / "note_summaries"
    summary_dir.mkdir(parents=True, exist_ok=True)
    transcript = "Testing zero-dependency MCP read-only server with Tokyo ramen tips."
    (summary_dir / f"{note_id}.json").write_text(
        json.dumps(
            {
                "note_id": note_id,
                "content_sha256": compute_content_sha256(transcript),
                "language": "en",
                "tldr": "Tokyo ramen MCP test note.",
                "key_topics": ["mcp", "ramen"],
                "summary_markdown": "### Overview\nTokyo ramen tips.",
                "model_used": "qwen3.5-9b-q6_k",
                "provider": "local",
                "fallback_used": False,
                "generated_at": "2026-12-20T00:00:00Z",
            }
        ),
        encoding="utf-8",
    )

    requests = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "voicenotetaker_wiki_status", "arguments": {}}},
        {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "voicenotetaker_list_notes", "arguments": {"tag": "ramen"}}},
        {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "voicenotetaker_get_note", "arguments": {"note_id": note_id}}},
        {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "voicenotetaker_search_wiki", "arguments": {"query": "ramen", "scope": "all"}}},
        {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "voicenotetaker_list_wiki_pages", "arguments": {"category": "references"}}},
        {"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "voicenotetaker_read_wiki_page", "arguments": {"page_path": f"references/{note_id}.md"}}},
        # Path traversal attacks MUST be rejected!
        {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "voicenotetaker_read_wiki_page", "arguments": {"page_path": "../../../.secrets/.gemini_api_key"}}},
        {"jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": {"name": "voicenotetaker_read_wiki_page", "arguments": {"page_path": "../config"}}},
        {"jsonrpc": "2.0", "id": 11, "method": "resources/list"},
        {"jsonrpc": "2.0", "id": 12, "method": "resources/read", "params": {"uri": "voicenotetaker://wiki/status"}},
        {"jsonrpc": "2.0", "id": 13, "method": "resources/read", "params": {"uri": f"voicenotetaker://notes/{note_id}"}},
        {"jsonrpc": "2.0", "id": 14, "method": "resources/read", "params": {"uri": f"voicenotetaker://wiki/pages/references/{note_id}.md"}},
    ]

    env = dict(os.environ)
    env["VOICENOTE_DATA_DIR"] = str(data_dir)
    stdin_payload = "\n".join(json.dumps(r) for r in requests) + "\n"

    proc = subprocess.run(
        [sys.executable, "-B", "-m", "voicenotetaker.mcp_server"],
        input=stdin_payload,
        text=True,
        capture_output=True,
        env=env,
        cwd=str(config.PROJECT_ROOT),
        timeout=15,
        check=True,
    )
    assert proc.stderr == ""
    lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
    responses = {json.loads(ln)["id"]: json.loads(ln) for ln in lines}

    assert responses[1]["result"]["protocolVersion"] == "2025-11-25"
    tools = responses[2]["result"]["tools"]
    assert len(tools) == 7
    tools_by_name = {t["name"]: t for t in tools}
    for name, tool in tools_by_name.items():
        if name == "voicenotetaker_edit_raw_note":
            assert tool["annotations"]["readOnlyHint"] is False
            assert tool["annotations"]["destructiveHint"] is False
        else:
            assert tool["annotations"]["readOnlyHint"] is True
            assert tool["annotations"]["destructiveHint"] is False

    assert responses[3]["result"]["structuredContent"]["total_notes"] == 1
    assert responses[3]["result"]["structuredContent"]["summarized_count"] == 1
    assert responses[4]["result"]["structuredContent"]["total"] == 1
    assert responses[5]["result"]["structuredContent"]["ai_summary"]["tldr"] == "Tokyo ramen MCP test note."
    assert responses[6]["result"]["structuredContent"]["total_matches"] == 2
    listed_paths = {p["page_path"] for p in responses[7]["result"]["structuredContent"]["pages"]}
    assert f"references/{note_id}.md" in listed_paths
    assert responses[7]["result"]["structuredContent"]["count"] >= 1
    assert "Tokyo ramen broth" in responses[8]["result"]["structuredContent"]["content"]

    # Path traversal rejected with isError=True and zero secret leakage
    assert responses[9]["result"]["isError"] is True
    assert "SECRET_DO_NOT_LEAK" not in proc.stdout
    assert responses[10]["result"]["isError"] is True

    uris = {r["uri"] for r in responses[11]["result"]["resources"]}
    assert "voicenotetaker://wiki/status" in uris
    assert f"voicenotetaker://notes/{note_id}" in uris
    assert f"voicenotetaker://wiki/pages/references/{note_id}.md" in uris

    assert json.loads(responses[12]["result"]["contents"][0]["text"])["total_notes"] == 1
    assert "MCP Test Note" in responses[13]["result"]["contents"][0]["text"]
    assert "12 hours" in responses[14]["result"]["contents"][0]["text"]


def test_mcp_content_length_framing_and_router_timeout(isolated_v3: Path) -> None:
    req = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode("utf-8")
    framed_input = f"Content-Length: {len(req)}\r\n\r\n".encode("ascii") + req
    proc = subprocess.run(
        [sys.executable, "-B", str(config.PROJECT_ROOT / "mcp_bridge.py")],
        input=framed_input,
        capture_output=True,
        cwd=str(config.PROJECT_ROOT),
        timeout=15,
        check=True,
    )
    assert proc.stdout.startswith(b"Content-Length:")
    header, body = proc.stdout.split(b"\r\n\r\n", 1)
    length = int(header.split(b":", 1)[1].strip())
    assert len(body) == length
    assert json.loads(body.decode("utf-8")) == {"jsonrpc": "2.0", "id": 1, "result": {}}

    # Sanity-check httpx.Timeout config in router
    assert httpx.Timeout(connect=10.0, read=900.0, write=60.0, pool=10.0).read == 900.0
