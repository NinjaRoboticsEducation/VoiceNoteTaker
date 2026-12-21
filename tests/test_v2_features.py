"""Tests for word-level teleprompter, Gemini Live fallback latching, streaming ingest/ask, note deletion, and templates CRUD."""

from __future__ import annotations

import asyncio
import io
import json
import stat
import wave
from collections.abc import AsyncGenerator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from voicenotetaker import config
from voicenotetaker.agents.polishing_workflow import _template_sections_text
from voicenotetaker.agents.wiki_agent import WikiAgentService
from voicenotetaker.main import create_app
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.teleprompter.engine import (
    TeleprompterEngine,
    _extract_cumulative_delta,
    extract_pcm_16k,
)
from voicenotetaker.teleprompter.matcher import ForgivingTeleprompterMatcher
from voicenotetaker.wiki.service import PersonalWikiService, _load_llmwiki


def _make_wav_16k(duration_samples: int = 1600) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x01\x00" * duration_samples)
    return buf.getvalue()


def _parse_sse(raw_text: str) -> list[tuple[str, dict[str, Any]]]:
    events: list[tuple[str, dict[str, Any]]] = []
    for block in raw_text.strip().split("\n\n"):
        event_name = ""
        data_lines: list[str] = []
        for line in block.splitlines():
            if line.startswith("event:"):
                event_name = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].strip())
        if data_lines:
            payload = json.loads("\n".join(data_lines))
            events.append((event_name or str(payload.get("event") or ""), payload))
    return events


def test_word_level_matcher_long_sentence_incremental_and_cjk() -> None:
    long_sentence = (
        "When you set up a solo video studio inside a small apartment room "
        "make sure your soft key light sits forty five degrees off axis "
        "and keep your dynamic microphone close so room echo stays minimal "
        "during recording."
    )
    next_sentence = "Now we switch to checking our audio gain levels carefully."
    matcher = ForgivingTeleprompterMatcher([long_sentence, next_sentence], language="en")
    assert len(matcher._sent_tokens[0]) == 38

    chunks = [
        "When you set up a solo",
        "video studio inside a small apartment",
        "room make sure your soft key",
        "light sits forty five degrees off",
        "axis and keep your dynamic microphone",
    ]
    # First 4 chunks (< 70% of 35 words): stays on sentence 0 while advancing cursor smoothly
    prev_cursor = 0
    for chunk in chunks[:4]:
        cue = matcher.process_transcript(chunk)
        assert cue.off_script is False
        assert cue.current_index == 0
        assert matcher.token_cursor > prev_cursor
        prev_cursor = matcher.token_cursor

    # Chunk 5 crosses 70% (reaches word ~30 of 35) -> smoothly advances cue to sentence 1
    cue_advance = matcher.process_transcript(chunks[4])
    assert cue_advance.off_script is False
    assert cue_advance.current_index == 1
    assert cue_advance.next_index == 1

    # Finishing the tail of sentence 0 stays calmly on sentence 1 (forward-only, not off-script)
    cue_tail = matcher.process_transcript("close so room echo stays minimal during recording")
    assert cue_tail.off_script is False
    assert cue_tail.current_index == 1

    # Tangent ignored
    tangent = matcher.process_transcript("sorry my dog just barked outside")
    assert tangent.off_script is True
    assert matcher.current_index == 1

    # Jump resets cleanly and allows manual backward override
    jumped = matcher.jump(0)
    assert jumped.current_index == 0
    assert matcher.token_cursor == 0

    # Long CJK sentence incremental tracking
    cjk_s1 = "今天我們來詳細講解如何在家裡搭建一個安靜又專業的錄音環境並且調整麥克風的位置與距離。"
    cjk_s2 = "接下來測試降噪濾鏡的效果。"
    cjk_matcher = ForgivingTeleprompterMatcher([cjk_s1, cjk_s2], language="zh-Hant")
    c1 = cjk_matcher.process_transcript("今天我们来详细讲解")  # Simplified input matched against Traditional
    assert c1.off_script is False
    assert c1.current_index == 0
    c2 = cjk_matcher.process_transcript("搭建一个安静又专业的录音环境")
    assert c2.off_script is False
    assert c2.current_index == 0
    c3 = cjk_matcher.process_transcript("调整麦克风的位置与距离")
    assert c3.off_script is False
    assert c3.current_index == 1


def test_matcher_backward_overlap_tail_anchor_skip_recovery_and_interim() -> None:
    sentences = [
        "First we welcome everyone back to our studio desk today.",
        "Second we check our camera framing and lens focus carefully.",
        "Third we adjust the soft key light forty five degrees.",
        "Fourth we measure room acoustics before turning on microphones.",
        "Fifth we test our monitor headphones for background hiss.",
        "Sixth we configure color balance with a neutral grey card.",
        "Seventh we rehearse the opening hook with natural pacing.",
        "Eighth we record a short clapping sync marker for editing.",
        "Ninth we switch on our backup battery power pack.",
        "Tenth we review the final teleprompter font size clearly.",
        "Eleventh we roll the main camera and start recording now.",
    ]
    matcher = ForgivingTeleprompterMatcher(sentences, language="en")
    assert matcher.lookahead_window == 5

    # 1. Backward overlap tolerance: speaking tokens overlapping behind cursor still matches
    c1 = matcher.process_transcript("welcome everyone back to our studio desk today")
    assert c1.off_script is False
    assert c1.current_index == 1
    cursor_after_s0 = matcher.token_cursor

    # Minor overlap behind cursor (last 4 words of s0 + start of s1) matches & moves strictly forward
    c2 = matcher.process_transcript("our studio desk today second we check our camera")
    assert c2.off_script is False
    assert matcher.token_cursor > cursor_after_s0

    # 2. Trailing-tail window scoring for long cumulative chunk (> 8 tokens)
    long_cumulative = (
        "uh yeah earlier blah random extra filler words before "
        "check our camera framing and lens focus carefully"
    )
    c_tail = matcher.process_transcript(long_cumulative)
    assert c_tail.off_script is False
    assert c_tail.current_index >= 2

    # 3. Interim safety: tentative hypothesis does NOT pollute _recent_tokens or lock _token_cursor
    cursor_before_interim = matcher.token_cursor
    recent_before_interim = list(matcher._recent_tokens)
    c_interim = matcher.process_transcript(
        "measure room acoustics before turning on microphones",
        is_final=False,
    )
    assert c_interim.off_script is False
    assert matcher.token_cursor == cursor_before_interim
    assert list(matcher._recent_tokens) == recent_before_interim

    # 4. Adaptive skip recovery (+12 scan) after 2 consecutive final misses
    far_matcher = ForgivingTeleprompterMatcher(sentences, language="en")
    miss1 = far_matcher.process_transcript("roll the main camera and start recording now")
    assert miss1.off_script is True
    assert far_matcher.current_index == 0
    # Second consecutive final miss triggers wider +12 forward scan (threshold >= 0.62)
    rec = far_matcher.process_transcript("roll the main camera and start recording now")
    assert rec.off_script is False
    assert rec.current_index == 10
    assert far_matcher._consecutive_misses == 0


def test_gemini_live_config_and_helpers() -> None:
    assert config.GEMINI_LIVE_MODEL == "gemini-transcribe-live-1"
    assert config.AVAILABLE_GEMINI_MODELS["teleprompter"] == [
        "gemini-transcribe-live-1",
        "gemini-3.5-transcribe-live",
    ]

    wav = _make_wav_16k(800)
    pcm = extract_pcm_16k(wav)
    assert len(pcm) == 1600  # 800 int16 samples

    assert _extract_cumulative_delta("", "Hello world") == "Hello world"
    assert _extract_cumulative_delta("Hello world", "Hello world") == ""
    assert _extract_cumulative_delta("Hello world", "Hello world today") == "today"
    assert _extract_cumulative_delta("Hello there", "Hello there friend") == "friend"


def test_ws_teleprompter_cloud_live_session_fallback_latching(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-gemini-key-1234567890")
    config.save_settings(
        {
            "ai_mode": "cloud",
            "auto_fallback_to_local": True,
        }
    )

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    engine = TeleprompterEngine(router)
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    cloud_attempts = 0
    local_attempts = 0

    class _FailingLiveSession:
        async def connect(self) -> None:
            raise RuntimeError("429 RESOURCE_EXHAUSTED")

        async def close(self) -> None:
            pass

    def _fake_create_cloud(**_kwargs: Any) -> Any:
        nonlocal cloud_attempts
        cloud_attempts += 1
        return _FailingLiveSession()

    async def _fake_local_chunk(
        _audio: bytes, _lang: str, _hint: str, **_kwargs: Any
    ) -> str:
        nonlocal local_attempts
        local_attempts += 1
        return "second line follows" if local_attempts == 1 else "third line ends"

    monkeypatch.setattr(engine, "create_cloud_live_session", _fake_create_cloud)
    monkeypatch.setattr(engine, "transcribe_local_chunk", _fake_local_chunk)
    monkeypatch.setattr(engine, "is_whisper_tiny_running", lambda: True)

    app = create_app(router=router, wiki_service=wiki_svc, teleprompter_engine=engine)
    wav = _make_wav_16k(800)

    with TestClient(app) as client:
        with client.websocket_connect("/ws/teleprompter") as ws:
            ws.send_json(
                {
                    "type": "init",
                    "sentences": ["First opening line.", "Second line follows.", "Third line ends."],
                    "language": "en",
                    "current_index": 0,
                }
            )
            notice = ws.receive_json()
            assert notice["type"] == "notice"
            assert notice["code"] == "cloud_fallback_local"

            status = ws.receive_json()
            assert status["type"] == "status"
            assert status["engine"] == "local-whisper-tiny"

            init_cue = ws.receive_json()
            assert init_cue["type"] == "cue"
            assert init_cue["tracker_engine"] == "local-whisper-tiny"

            # Two binary chunks must use local whisper-tiny without retrying Cloud Live
            ws.send_bytes(wav)
            cue1 = ws.receive_json()
            assert cue1["type"] == "cue"
            assert cue1["tracker_engine"] == "local-whisper-tiny"
            assert cue1["heard_text"] == "second line follows"
            assert cue1["current_index"] == 1

            ws.send_bytes(wav)
            cue2 = ws.receive_json()
            assert cue2["type"] == "cue"
            assert cue2["tracker_engine"] == "local-whisper-tiny"
            assert cue2["heard_text"] == "third line ends"
            assert cue2["current_index"] == 2
            ws.send_json({"type": "stop"})

    assert cloud_attempts == 1
    assert local_attempts == 2


@pytest.mark.asyncio
async def test_ingest_stream_and_delete_note_synced_wiki_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    saved = wiki_svc.save_note(
        title="Lighting Notes",
        final_script="Set a diffused key light forty five degrees from the subject.",
        language="en",
    )
    note_id = saved["note"]["id"]

    async def _fake_generate(
        task: str,
        system_prompt: str,
        user_prompt: str,
        *,
        temperature: float = 0.2,
        notice_cb: Any = None,
        **_kwargs: Any,
    ) -> str:
        if notice_cb is not None:
            await notice_cb(
                {
                    "event": "notice",
                    "code": "cloud_fallback_local",
                    "task": task,
                    "reason": "rate_limit_429",
                    "message": "Switched to local AI.",
                }
            )
        return "## Overview\n\nDiffused key light setup."

    monkeypatch.setattr(router, "generate_text", _fake_generate)

    app = create_app(router=router, wiki_service=wiki_svc)
    with TestClient(app) as client:
        # 1. Streaming ingest
        resp = client.post(f"/api/notes/{note_id}/ingest/stream")
        assert resp.status_code == 200
        assert "text/event-stream" in resp.headers["content-type"]
        events = _parse_sse(resp.text)
        stages = [p.get("stage") for name, p in events if name == "progress"]
        assert "registering" in stages
        assert "normalizing" in stages
        assert "synthesizing" in stages
        assert "applying" in stages
        assert "complete" in stages
        assert any(name == "notice" and p.get("code") == "cloud_fallback_local" for name, p in events)

        done_events = [p for name, p in events if name == "done"]
        assert len(done_events) == 1
        done_payload = done_events[0]
        assert done_payload["already_ingested"] is False
        assert done_payload["note"]["ingestion_status"] == "ingested"
        source_id = done_payload["source_id"]
        assert source_id

        raw_file = data_dir / "notes_wiki" / "raw" / "notes" / f"{note_id}.md"
        assert stat.S_IMODE(raw_file.stat().st_mode) == 0o444
        ref_file = data_dir / "notes_wiki" / "wiki" / "references" / f"{note_id}.md"
        derived_dir = data_dir / "notes_wiki" / "raw" / "_derived" / source_id
        catalog_file = data_dir / "notes_wiki" / "raw" / "_catalog" / f"{source_id}.yaml"
        assert raw_file.is_file()
        assert ref_file.is_file()
        assert derived_dir.is_dir()
        assert catalog_file.is_file()

        # 2. Invalid path traversal & missing note checks
        bad_del = client.delete("/api/notes/not-a-real-note")
        assert bad_del.status_code == 404

        # 3. Delete ingested note -> removes raw + reference + derived + catalog & keeps maintenance clean
        del_resp = client.delete(f"/api/notes/{note_id}")
        assert del_resp.status_code == 200
        del_data = del_resp.json()
        assert del_data["deleted"] is True
        assert del_data["note_id"] == note_id
        cleaned = set(del_data["cleaned_wiki_files"])
        assert f"raw/notes/{note_id}.md" in cleaned
        assert f"wiki/references/{note_id}.md" in cleaned
        assert f"raw/_derived/{source_id}" in cleaned
        assert f"raw/_catalog/{source_id}.yaml" in cleaned
        assert not raw_file.exists()
        assert not ref_file.exists()
        assert not derived_dir.exists()
        assert not catalog_file.exists()

        # Verify run_maintenance() is completely healthy afterward
        report = wiki_svc.run_maintenance()
        assert report["status"] == "healthy"
        assert all(i["severity"] != "error" for i in report["issues"])

        lw = _load_llmwiki(data_dir / "notes_wiki")
        cfg = lw["config"].Config.load(data_dir / "notes_wiki")
        assert lw["sources"].list_records(cfg) == []


@pytest.mark.asyncio
async def test_ask_wiki_stream_progress_and_thinking_heartbeat(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    note = wiki_svc.save_note(
        title="Hook Strategy",
        final_script="Open every video with a clear visual payoff.",
        language="en",
    )["note"]
    d = note["date"][:10]

    async def _stub_ingest_generate(*_args: Any, **_kwargs: Any) -> str:
        return "## Overview\n\nOpen every video with a clear visual payoff."

    monkeypatch.setattr(router, "generate_text", _stub_ingest_generate)
    await wiki_svc.ingest_note(note["id"], router)

    async def _slow_stream(
        _task: str,
        _sys: str,
        _usr: str,
        *,
        temperature: float = 0.2,
        notice_cb: Any = None,
        **_kwargs: Any,
    ) -> AsyncGenerator[str, None]:
        # Exceed 2s timeout once to verify elapsed thinking heartbeat fires
        await asyncio.sleep(2.15)
        if notice_cb is not None:
            await notice_cb(
                {
                    "event": "notice",
                    "code": "cloud_fallback_local",
                    "task": "ask_wiki",
                    "reason": "timeout",
                    "message": "Switched to local AI.",
                }
            )
        yield "Open with a visual payoff "
        yield f"[Hook Strategy, {d}]"

    monkeypatch.setattr(router, "stream_text", _slow_stream)
    app = create_app(
        router=router,
        wiki_service=wiki_svc,
        wiki_agent_service=WikiAgentService(router, wiki_svc),
    )

    with TestClient(app) as client:
        resp = client.post(
            "/api/wiki/ask/stream",
            json={"prompt": "How to hook viewers?", "mode": "qa"},
        )
        assert resp.status_code == 200
        events = _parse_sse(resp.text)
        progress_events = [p for name, p in events if name == "progress"]
        stages = [p.get("stage") for p in progress_events]
        assert "searching" in stages
        assert "context" in stages
        assert "thinking" in stages
        assert "verifying" in stages
        assert "complete" in stages
        thinking_ticks = [p for p in progress_events if p.get("stage") == "thinking"]
        assert len(thinking_ticks) >= 2
        assert any(int(p.get("elapsed_seconds", 0)) >= 2 for p in thinking_ticks)
        assert any(name == "notice" for name, _ in events)
        assert any(name == "token" for name, _ in events)
        done = next(p for name, p in events if name == "done")
        assert len(done["citations"]) == 1
        assert done["citations"][0]["note_id"] == note["id"]


def test_templates_crud_and_builtin_override_reset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()
    app = create_app(router=router, wiki_service=wiki_svc)

    with TestClient(app) as client:
        initial = client.get("/api/templates").json()
        assert len(initial) >= 6
        assert all(t["is_builtin"] is True and t["is_customized"] is False for t in initial)

        # Create custom template
        created_resp = client.post(
            "/api/templates",
            json={
                "name": "Podcast Solo Episode",
                "description": "Weekly solo audio/video note.",
                "sections": ["Cold Open", "Main Thesis", "Listener Q&A", "Outro"],
            },
        )
        assert created_resp.status_code == 200
        created = created_resp.json()
        assert created["is_builtin"] is False
        assert created["is_customized"] is False
        custom_id = created["id"]
        assert "Cold Open" in _template_sections_text(custom_id)
        assert (data_dir / "templates.json").is_file()

        # Update custom template
        upd_resp = client.put(
            f"/api/templates/{custom_id}",
            json={
                "name": "Podcast Deep Dive",
                "description": "Updated weekly format.",
                "sections": ["Teaser", "Core Story", "Takeaway"],
            },
        )
        assert upd_resp.status_code == 200
        assert upd_resp.json()["name"] == "Podcast Deep Dive"
        assert "Core Story" in _template_sections_text(custom_id)

        # Override a built-in template
        override_resp = client.put(
            "/api/templates/youtube_tutorial",
            json={
                "name": "My YouTube Tutorial",
                "description": "Tailored tutorial outline.",
                "sections": ["Instant Demo", "Build Steps", "Summary"],
            },
        )
        assert override_resp.status_code == 200
        overridden = override_resp.json()
        assert overridden["is_builtin"] is True
        assert overridden["is_customized"] is True
        assert "Instant Demo" in _template_sections_text("youtube_tutorial")

        # Reset built-in back to default
        reset_resp = client.delete("/api/templates/youtube_tutorial")
        assert reset_resp.status_code == 200
        reset_data = reset_resp.json()
        assert reset_data["deleted"] is True
        assert reset_data["reset_builtin"] is True
        yt_after = next(t for t in reset_data["templates"] if t["id"] == "youtube_tutorial")
        assert yt_after["is_customized"] is False
        assert "Prerequisites & Setup" in _template_sections_text("youtube_tutorial")

        # Delete custom template
        del_resp = client.delete(f"/api/templates/{custom_id}")
        assert del_resp.status_code == 200
        del_data = del_resp.json()
        assert del_data["deleted"] is True
        assert del_data["reset_builtin"] is False
        assert all(t["id"] != custom_id for t in del_data["templates"])

        # Missing template returns 404
        assert client.delete("/api/templates/does-not-exist").status_code == 404
