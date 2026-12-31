"""Offline tests for forgiving multilingual teleprompter, Ask Wiki citations, and FastAPI endpoints."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from voicenotetaker.agents.wiki_agent import WikiAgentService, verify_citations
from voicenotetaker.main import create_app
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.teleprompter.matcher import (
    ForgivingTeleprompterMatcher,
    split_script_sentences,
)
from voicenotetaker.wiki.service import PersonalWikiService


def test_forgiving_teleprompter_multilingual_alignment() -> None:
    # 1. English: forward-only, off-script improvisation ignored, next-sentence cueing
    en_script = (
        "Welcome back to the channel today. "
        "First we check our camera exposure settings. "
        "Next we calibrate the studio microphone."
    )
    en_sentences = split_script_sentences(en_script, "en")
    assert len(en_sentences) == 3
    matcher = ForgivingTeleprompterMatcher(en_sentences, language="en")
    assert matcher.next_index == 1

    # Off-script tangent -> stays calm (tracking) and does not jump
    tangent = matcher.process_transcript("haha let me grab a sip of water real quick")
    assert tangent.off_script is False
    assert tangent.tracking_state == "tracking"
    assert matcher.current_index == 0
    assert matcher.next_index == 1

    # Speak second half of sentence 0 -> cues sentence 1
    cue1 = matcher.process_transcript("back to the channel today")
    assert cue1.off_script is False
    assert cue1.current_index == 1
    assert cue1.next_index == 2

    # Speak sentence 2 directly (skipping sentence 1) -> advances forward cleanly
    cue2 = matcher.process_transcript("calibrate the studio microphone")
    assert cue2.current_index == 2
    assert cue2.next_index == 2

    # Bidirectional nearby rewind (-2) requires cooldown elapsed + 2 confirming frames
    matcher._last_advance_ts = 0.0
    r1 = matcher.process_transcript("welcome back")
    assert r1.current_index == 2
    back_cue = matcher.process_transcript("welcome back to the channel")
    assert back_cue.off_script is False
    assert back_cue.current_index == 0
    assert back_cue.jumped_from == 2

    # 2. Japanese
    ja_sentences = split_script_sentences(
        "今日はスタジオのカメラ設定を解説します。次にマイクの音量を確認しましょう。",
        "ja",
    )
    assert len(ja_sentences) == 2
    ja_matcher = ForgivingTeleprompterMatcher(ja_sentences, language="ja")
    ja_cue = ja_matcher.process_transcript("カメラ設定を解説します")
    assert ja_cue.off_script is False
    assert ja_cue.current_index == 1

    # 3. Traditional Chinese (even if recognizer emits Simplified characters!)
    hant_sentences = split_script_sentences(
        "歡迎回到我們的攝影教學頻道。接下來介紹燈光擺放技巧。",
        "zh-Hant",
    )
    hant_matcher = ForgivingTeleprompterMatcher(hant_sentences, language="zh-Hant")
    hant_cue = hant_matcher.process_transcript("摄影教学频道")
    assert hant_cue.off_script is False
    assert hant_cue.current_index == 1

    # 4. Simplified Chinese
    hans_sentences = split_script_sentences(
        "大家好今天分享剪辑工作流。最后总结三个核心要点。",
        "zh-Hans",
    )
    hans_matcher = ForgivingTeleprompterMatcher(hans_sentences, language="zh-Hans")
    hans_cue = hans_matcher.process_transcript("分享剪辑工作流")
    assert hans_cue.off_script is False
    assert hans_cue.current_index == 1


def test_citation_verification_strips_hallucinated_sources() -> None:
    sources = [
        {"id": "2026-12-18-mic", "title": "Mic Guide", "date": "2026-12-18T10:00:00Z"},
        {"id": "2026-12-18-cam", "title": "Camera Rig", "date": "2026-12-18T12:00:00Z"},
    ]
    raw_answer = (
        "Use a dynamic mic [Mic Guide, 2026-12-18] with a prime lens [Camera Rig, 2026-12-18] "
        "and avoid fake tips [Nonexistent Note, 2026-01-01]."
    )
    cleaned, verified = verify_citations(raw_answer, sources)
    assert "[Mic Guide, 2026-12-18]" in cleaned
    assert "[Camera Rig, 2026-12-18]" in cleaned
    assert "Nonexistent Note" not in cleaned
    assert [c["note_id"] for c in verified] == ["2026-12-18-mic", "2026-12-18-cam"]


@pytest.mark.asyncio
async def test_fastapi_endpoints_ask_wiki_and_teleprompter_ws(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    # Save 2 notes: ingest 1, leave 1 un-ingested
    n1 = wiki_svc.save_note(
        title="Hook Ideas",
        final_script="Start every YouTube video with a 5-second visual payoff.",
        language="en",
    )["note"]
    n2 = wiki_svc.save_note(
        title="Un-ingested Draft",
        final_script="This note is not yet ingested.",
        language="en",
    )["note"]
    async def fake_generate(
        task: str, system_prompt: str, user_prompt: str, temperature: float = 0.2, **_kwargs: object
    ) -> str:
        d = n1["date"][:10]
        return f"Start with a 5-second visual payoff [Hook Ideas, {d}] and ignore [Fake Source, 2025-01-01]."

    monkeypatch.setattr(router, "generate_text", fake_generate)
    await wiki_svc.ingest_note(n1["id"], router)

    app = create_app(
        router=router,
        wiki_service=wiki_svc,
        wiki_agent_service=WikiAgentService(router, wiki_svc),
    )

    with TestClient(app) as client:
        live = client.get("/api/health/live")
        assert live.status_code == 200
        assert live.json()["ready"] is True
        assert live.json()["app"] == "VoiceNoteTaker"
        assert live.json()["port"] == 8810

        health = client.get("/api/health")
        assert health.status_code == 200
        assert health.json()["ready"] is True
        assert health.json()["port"] == 8810

        notes_resp = client.get("/api/notes")
        assert notes_resp.status_code == 200
        assert len(notes_resp.json()) == 2

        ask_resp = client.post("/api/wiki/ask", json={"prompt": "How should I start videos?", "mode": "qa"})
        assert ask_resp.status_code == 200
        ask_data = ask_resp.json()
        assert ask_data["un_ingested_count"] == 1
        assert len(ask_data["citations"]) == 1
        assert ask_data["citations"][0]["note_id"] == n1["id"]
        assert "Fake Source" not in ask_data["answer"]

        # Save remix as brand-new note without touching originals
        remix_resp = client.post(
            "/api/notes/from-remix",
            json={
                "title": "60s Hook Remix",
                "content": ask_data["answer"],
                "language": "en",
                "source_note_ids": [n1["id"]],
            },
        )
        assert remix_resp.status_code == 200
        assert remix_resp.json()["note"]["id"] != n1["id"]
        assert wiki_svc.get_note(n1["id"])["id"] == n1["id"]
        assert wiki_svc.get_note(n2["id"])["ingestion_status"] == "not_ingested"

        # Teleprompter WebSocket test
        with client.websocket_connect("/ws/teleprompter") as ws:
            ws.send_json(
                {
                    "type": "init",
                    "sentences": ["First line on camera.", "Second line follows."],
                    "language": "en",
                    "current_index": 0,
                }
            )
            init_cue = ws.receive_json()
            assert init_cue["next_index"] == 1
            init_status = ws.receive_json()
            assert init_status["type"] == "status"

            ws.send_json({"type": "transcript", "text": "line on camera"})
            next_cue = ws.receive_json()
            assert next_cue["current_index"] == 1
            assert next_cue["is_final"] is True

            ws.send_json({"type": "jump", "index": 0})
            jumped = ws.receive_json()
            assert jumped["current_index"] == 0
            ws.send_json({"type": "stop"})

        # Prepare + WS integration with headings & cues skipped
        mixed_script = (
            "# Demo Talk\n"
            "## Opening Hook\n"
            "[Pause and smile]\n"
            "First spoken line on camera today.\n"
            "## Second Section\n"
            "> Hint: Slow down here.\n"
            "Second spoken line follows smoothly.\n"
        )
        prep = client.post("/api/teleprompter/prepare", json={"text": mixed_script, "language": "en"})
        assert prep.status_code == 200
        prep_data = prep.json()
        assert prep_data["initial_index"] == 3
        sents = prep_data["sentences"]
        assert sents[0]["kind"] == "heading" and sents[0]["speakable"] is False
        assert sents[2]["kind"] == "cue" and sents[2]["speakable"] is False
        assert sents[3]["kind"] == "spoken" and sents[3]["speakable"] is True
        assert sents[6]["kind"] == "spoken" and sents[6]["speakable"] is True

        with client.websocket_connect("/ws/teleprompter") as ws2:
            ws2.send_json(
                {
                    "type": "init",
                    "sentences": sents,
                    "language": "en",
                    "current_index": 0,
                }
            )
            init_cue2 = ws2.receive_json()
            assert init_cue2["current_index"] == 3
            assert init_cue2["next_index"] == 6
            assert ws2.receive_json()["type"] == "status"

            ws2.send_json({"type": "transcript", "text": "spoken line on camera today"})
            cue_after = ws2.receive_json()
            assert cue_after["current_index"] == 6
            assert cue_after["next_index"] == 6

            # Jump onto heading index 4 snaps to first spoken line after it (index 6)
            ws2.send_json({"type": "jump", "index": 4})
            jumped2 = ws2.receive_json()
            assert jumped2["current_index"] == 6
            ws2.send_json({"type": "stop"})


@pytest.mark.asyncio
async def test_teleprompter_engine_wav_passthrough_and_invalid_fragment_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import io
    import wave

    from voicenotetaker.teleprompter.engine import TeleprompterEngine, _ensure_wav_16k_bytes

    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    # Build a valid 0.1s 16 kHz mono PCM WAV
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x00\x00" * 1600)
    valid_wav = buf.getvalue()

    assert _ensure_wav_16k_bytes(valid_wav) == valid_wav
    # Corrupt / headerless WebM fragment returns empty bytes instead of HTTP 400 spam
    assert _ensure_wav_16k_bytes(b"\x1a\x45\xdf\xa3corrupt") == b""

    monkeypatch.setenv("VOICENOTE_LIVE_STT_ENGINE", "whisper-tiny")
    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    engine = TeleprompterEngine(router)
    monkeypatch.setattr(engine, "is_live_stt_running", lambda: True)

    posted: dict[str, object] = {}

    class _FakeResp:
        status_code = 200

        def json(self) -> dict[str, str]:
            return {"text": "First line on camera"}

    class _FakeAsyncClient:
        def __init__(self, timeout: float = 10.0) -> None:
            pass

        async def __aenter__(self) -> _FakeAsyncClient:
            return self

        async def __aexit__(self, *args: object) -> None:
            pass

        async def post(self, url: str, data: dict[str, str], files: dict[str, tuple[str, bytes, str]]) -> _FakeResp:
            posted["url"] = url
            posted["filename"] = files["file"][0]
            posted["content_type"] = files["file"][2]
            posted["bytes"] = files["file"][1]
            return _FakeResp()

    monkeypatch.setattr("voicenotetaker.teleprompter.engine.httpx.AsyncClient", _FakeAsyncClient)

    out = await engine.transcribe_live_chunk(valid_wav, "en", "First line")
    assert out == "First line on camera"
    assert posted["filename"] == "chunk.wav"
    assert posted["content_type"] == "audio/wav"
    assert posted["bytes"] == valid_wav

    # WebSocket binary WAV frame advances cue automatically
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()
    app = create_app(router=router, wiki_service=wiki_svc, teleprompter_engine=engine)
    with TestClient(app) as client:
        with client.websocket_connect("/ws/teleprompter") as ws:
            ws.send_json(
                {
                    "type": "init",
                    "sentences": ["First line on camera.", "Second line follows."],
                    "language": "en",
                    "current_index": 0,
                }
            )
            init_cue = ws.receive_json()
            assert init_cue["current_index"] == 0
            assert init_cue["next_index"] == 1
            init_status = ws.receive_json()
            assert init_status["type"] == "status"

            ws.send_bytes(valid_wav)
            cue = ws.receive_json()
            assert cue["type"] == "cue"
            assert cue["current_index"] == 1
            assert cue["next_index"] == 1
            assert cue["is_final"] is True
            ws.send_json({"type": "stop"})
