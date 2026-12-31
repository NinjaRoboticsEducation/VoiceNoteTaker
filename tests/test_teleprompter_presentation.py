"""Presentation-safe teleprompter matcher & WebSocket race-guard tests."""

from __future__ import annotations

import asyncio
import io
import threading
import wave
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from voicenotetaker.main import create_app
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.teleprompter.engine import TeleprompterEngine
from voicenotetaker.teleprompter.matcher import ForgivingTeleprompterMatcher
from voicenotetaker.wiki.service import PersonalWikiService

EN_DECK = [
    "Good morning everyone and welcome to our quarterly architecture briefing.",
    "Today we review cloud latency benchmarks across three regional clusters.",
    "Our engineering team migrated legacy queues into partitioned worker pools.",
    "Database failover drills completed inside forty five seconds without packet loss.",
    "Memory consumption dropped sharply after tuning garbage collection thresholds.",
    "Observability dashboards now surface tail latency spikes before user impact.",
    "Security audits validated strict loopback isolation for all local microservices.",
    "Customer onboarding friction fell dramatically during the September release.",
    "Next quarter focuses on automated regression testing for voice pipelines.",
    "Finally we share pricing projections and invite executive questions.",
    "Thank you all for attending this technical roadmap presentation today.",
]

JA_DECK = [
    "皆様本日は四半期アーキテクチャ報告会にお越しいただきありがとうございます。",
    "最初に三つのリージョンにおけるクラウド遅延の計測結果を確認します。",
    "開発チームは従来のキュー処理を分割ワーカー構成へ移行しました。",
    "データベースの切り替え訓練はパケット損失なしで四十五秒以内に完了しました。",
    "メモリ使用量はガベージコレクション調整により大幅に削減されました。",
    "監視ダッシュボードは障害発生前に遅延スパイクを即座に検知します。",
    "セキュリティ監査では全ローカルサービスのループバック隔離が確認されました。",
    "九月リリース後に新規顧客のオンボーディング離脱率が大きく低下しました。",
    "来四半期は音声パイプラインの自動回帰テスト強化に注力します。",
    "最後に予算見通しを共有し質疑応答の時間に入ります。",
]


def _make_wav_16k(duration_samples: int = 1600) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x01\x00" * duration_samples)
    return buf.getvalue()


def test_mumbling_fillers_and_ja_particles_hold_position() -> None:
    en_matcher = ForgivingTeleprompterMatcher(EN_DECK, language="en")
    for idx, filler in enumerate(
        (
            "um ah so basically",
            "the and to of in on for with",
            "yeah okay well right like just really",
            "er ah uh hmm ok so",
        )
    ):
        cue = en_matcher.process_transcript(filler)
        # Sustained off-script enters at 4th non-filler miss; holds position throughout
        if idx < 3:
            assert cue.off_script is False
            assert cue.tracking_state == "tracking"
        else:
            assert cue.off_script is True
            assert cue.tracking_state == "off_script"
        assert cue.current_index == 0
        assert en_matcher.token_cursor == 0

    ja_matcher = ForgivingTeleprompterMatcher(JA_DECK, language="ja")
    for idx, filler in enumerate(
        (
            "えーと、あのですね、と思います",
            "あのー、ええと、ですね",
            "のてにはをがとでも",
            "していますしているという",
        )
    ):
        cue = ja_matcher.process_transcript(filler)
        if idx < 3:
            assert cue.off_script is False
            assert cue.tracking_state == "tracking"
        else:
            assert cue.off_script is True
            assert cue.tracking_state == "off_script"
        assert cue.current_index == 0
        assert ja_matcher.token_cursor == 0


def test_single_false_collision_relocks_then_discards() -> None:
    matcher = ForgivingTeleprompterMatcher(EN_DECK, language="en")
    assert matcher.current_index == 0

    # Single match far ahead (#9) only proposes re-lock and holds cursor at #0.
    propose = matcher.process_transcript(
        "Finally we share pricing projections and invite executive questions"
    )
    assert propose.off_script is True
    assert propose.tracking_state == "relocking"
    assert propose.current_index == 0
    assert matcher.current_index == 0
    assert matcher._pending_candidate is not None

    # Next off-script chunk discards the unconfirmed proposal and stays calm until 4 misses.
    miss = matcher.process_transcript("sorry my coffee spilled near the podium")
    assert miss.off_script is False
    assert miss.tracking_state == "tracking"
    assert miss.current_index == 0
    assert matcher._pending_candidate is None


def test_extended_adlib_then_two_chunk_recovery_en_and_ja() -> None:
    # English: 5 off-script ad-libs -> off_script holding, then 2 sequential chunks resume tracking.
    en_matcher = ForgivingTeleprompterMatcher(EN_DECK, language="en")
    adlibs = [
        "before we continue let me tell a quick story from last week",
        "someone at the conference asked about our coffee budget",
        "we laughed about deploying code on Friday afternoon",
        "anyway that detour helps frame why reliability matters so much",
        "alright enough joking around let us return to the slides",
    ]
    for idx, line in enumerate(adlibs):
        cue = en_matcher.process_transcript(line)
        if idx < 3:
            assert cue.off_script is False
            assert cue.tracking_state == "tracking"
        else:
            assert cue.off_script is True
            assert cue.tracking_state == "off_script"
        assert cue.current_index == 0

    assert len(en_matcher._recent_tokens) == 0

    p1 = en_matcher.process_transcript(
        "Observability dashboards now surface tail latency spikes before user impact"
    )
    assert p1.off_script is True
    assert p1.tracking_state == "relocking"
    assert p1.current_index == 0

    p2 = en_matcher.process_transcript(
        "Security audits validated strict loopback isolation for all local microservices"
    )
    assert p2.off_script is False
    assert p2.tracking_state == "tracking"
    assert p2.current_index == 6
    assert p2.jumped_from == 0

    # Japanese: 5 off-script chunks -> off_script, then 2 sequential chunks resume tracking.
    ja_matcher = ForgivingTeleprompterMatcher(JA_DECK, language="ja")
    ja_adlibs = [
        "ここで少し雑談を挟ませてください",
        "先週の出張中に面白い出来事がありました",
        "会場の照明が眩しくてスライドが見えにくいですね",
        "休憩時間に美味しい抹茶ラテをいただきました",
        "それでは本題のスライドに戻りましょう",
    ]
    for idx, line in enumerate(ja_adlibs):
        cue = ja_matcher.process_transcript(line)
        if idx < 3:
            assert cue.off_script is False
            assert cue.tracking_state == "tracking"
        else:
            assert cue.off_script is True
            assert cue.tracking_state == "off_script"
        assert cue.current_index == 0

    jp1 = ja_matcher.process_transcript(
        "監視ダッシュボードは障害発生前に遅延スパイクを即座に検知します"
    )
    assert jp1.off_script is True
    assert jp1.tracking_state == "relocking"
    assert jp1.current_index == 0

    jp2 = ja_matcher.process_transcript(
        "セキュリティ監査では全ローカルサービスのループバック隔離が確認されました"
    )
    assert jp2.off_script is False
    assert jp2.tracking_state == "tracking"
    assert jp2.current_index == 6
    assert jp2.jumped_from == 0


def test_large_forward_section_skip_two_chunk_confirm() -> None:
    matcher = ForgivingTeleprompterMatcher(EN_DECK, language="en")
    c1 = matcher.process_transcript(
        "Next quarter focuses on automated regression testing for voice pipelines"
    )
    assert c1.off_script is True
    assert c1.tracking_state == "relocking"
    assert c1.current_index == 0

    c2 = matcher.process_transcript(
        "Finally we share pricing projections and invite executive questions"
    )
    assert c2.off_script is False
    assert c2.tracking_state == "tracking"
    assert c2.current_index == 9
    assert c2.jumped_from == 0


def test_backward_self_recovery_requires_two_sequential_chunks() -> None:
    matcher = ForgivingTeleprompterMatcher(EN_DECK, language="en", current_index=9)
    assert matcher.current_index == 9

    c1 = matcher.process_transcript(
        "Our engineering team migrated legacy queues into partitioned worker pools"
    )
    assert c1.off_script is True
    assert c1.tracking_state == "relocking"
    assert c1.current_index == 9

    c2 = matcher.process_transcript(
        "Database failover drills completed inside forty five seconds without packet loss"
    )
    assert c2.off_script is False
    assert c2.tracking_state == "tracking"
    assert c2.current_index == 3
    assert c2.jumped_from == 9


def test_interim_chunks_never_mutate_state() -> None:
    matcher = ForgivingTeleprompterMatcher(EN_DECK, language="en")
    # Put matcher into relocking with a pending candidate first
    propose = matcher.process_transcript(
        "Next quarter focuses on automated regression testing for voice pipelines"
    )
    assert propose.tracking_state == "relocking"
    assert matcher._pending_candidate is not None

    idx_before = matcher.current_index
    cur_before = matcher.token_cursor
    pending_before = matcher._pending_candidate
    recent_before = list(matcher._recent_tokens)
    misses_before = matcher._consecutive_misses
    state_before = matcher.tracking_state

    # Sending matching local text or confirming jump text as interim must mutate NOTHING
    for interim_text in (
        "Good morning everyone and welcome to our quarterly architecture briefing",
        "Finally we share pricing projections and invite executive questions",
        "completely off script interim hypothesis",
    ):
        cue = matcher.process_transcript(interim_text, is_final=False)
        assert cue.current_index == idx_before
        assert cue.tracking_state == state_before
        assert cue.off_script == (state_before != "tracking")
        assert cue.jumped_from is None
        assert cue.matched_text == ""
        assert cue.confidence == 0.0
        assert matcher.current_index == idx_before
        assert matcher.token_cursor == cur_before
        assert matcher._pending_candidate == pending_before
        assert list(matcher._recent_tokens) == recent_before
        assert matcher._consecutive_misses == misses_before
        assert matcher.tracking_state == state_before


def test_strict_lock_advances_plus_one_only() -> None:
    matcher = ForgivingTeleprompterMatcher(
        EN_DECK, language="en", tracking_mode="strict_lock"
    )
    # Normal +1 advance works cleanly
    c1 = matcher.process_transcript(
        "Today we review cloud latency benchmarks across three regional clusters"
    )
    assert c1.off_script is False
    assert c1.current_index == 1

    # Skip +2 is strictly blocked (holds calmly in tracking below 4 misses)
    skip2 = matcher.process_transcript(
        "Database failover drills completed inside forty five seconds without packet loss"
    )
    assert skip2.off_script is False
    assert skip2.tracking_state == "tracking"
    assert matcher.current_index == 1

    # Large forward skip (+8) and repeat confirm are both blocked
    for idx in range(2):
        far = matcher.process_transcript(
            "Finally we share pricing projections and invite executive questions"
        )
        assert matcher.current_index == 1
        assert far.off_script is False
        assert far.tracking_state == "tracking"
    # 4th consecutive blocked skip transitions cleanly to off_script
    far4 = matcher.process_transcript(
        "Finally we share pricing projections and invite executive questions"
    )
    assert far4.off_script is True
    assert far4.tracking_state == "off_script"
    assert matcher.current_index == 1

    # Backward recovery is strictly blocked even on 2 sequential chunks behind cursor
    matcher.jump(4)
    b1 = matcher.process_transcript(
        "Good morning everyone and welcome to our quarterly architecture briefing"
    )
    b2 = matcher.process_transcript(
        "Today we review cloud latency benchmarks across three regional clusters"
    )
    assert b1.off_script is False
    assert b1.tracking_state == "tracking"
    assert b2.off_script is False
    assert b2.tracking_state == "tracking"
    assert matcher.current_index == 4

    # Switching live from presentation to strict_lock clears pending candidate
    matcher.set_tracking_mode("presentation")
    p = matcher.process_transcript(
        "Next quarter focuses on automated regression testing for voice pipelines"
    )
    assert p.tracking_state == "relocking"
    assert matcher._pending_candidate is not None
    assert matcher.set_tracking_mode("strict_lock") == "strict_lock"
    assert matcher._pending_candidate is None
    assert matcher.tracking_state == "off_script"


def test_ws_teleprompter_mode_toggle_jump_epoch_and_stale_local_discard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))
    monkeypatch.setenv("VOICENOTE_LIVE_STT_ENGINE", "whisper-tiny")

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()
    engine = TeleprompterEngine(router)
    monkeypatch.setattr(engine, "acquire_live_stt", lambda *a, **k: True)
    monkeypatch.setattr(engine, "release_live_stt", lambda *a, **k: True)

    decode_started = threading.Event()
    allow_decode_finish = threading.Event()

    async def slow_local_chunk(*_args: object, **_kwargs: object) -> str:
        decode_started.set()
        await asyncio.to_thread(allow_decode_finish.wait, 2.0)
        # Would jump from 0 -> 1 if not discarded after jump_epoch change
        return "Today we review cloud latency benchmarks across three regional clusters"

    monkeypatch.setattr(engine, "transcribe_local_chunk", slow_local_chunk)

    app = create_app(router=router, wiki_service=wiki_svc, teleprompter_engine=engine)
    wav = _make_wav_16k()

    with TestClient(app) as client:
        with client.websocket_connect("/ws/teleprompter") as ws:
            ws.send_json(
                {
                    "type": "init",
                    "sentences": EN_DECK,
                    "language": "en",
                    "current_index": 0,
                    "tracking_mode": "presentation",
                }
            )
            init_cue = ws.receive_json()
            assert init_cue["type"] == "cue"
            assert init_cue["jump_epoch"] == 0
            assert init_cue["tracking_mode"] == "presentation"
            assert init_cue["tracking_state"] == "tracking"
            init_status = ws.receive_json()
            assert init_status["type"] == "status"

            # Toggle tracking_mode live to strict_lock
            ws.send_json({"type": "set_tracking_mode", "mode": "strict_lock"})
            mode_ack = ws.receive_json()
            assert mode_ack["type"] == "cue"
            assert mode_ack["tracking_mode"] == "strict_lock"

            # Send binary WAV whose decode will block until after manual jump
            ws.send_bytes(wav)
            assert decode_started.wait(timeout=2.0)

            # Manual jump while local chunk is in flight -> increments jump_epoch to 5
            ws.send_json({"type": "jump", "index": 4, "epoch": 5})
            jumped = ws.receive_json()
            assert jumped["type"] == "cue"
            assert jumped["current_index"] == 4
            assert jumped["jump_epoch"] == 5
            assert jumped["tracking_state"] == "tracking"
            assert jumped["jumped_from"] is None
            assert jumped["tracking_mode"] == "strict_lock"

            # Release stale in-flight decode; it MUST be discarded silently
            allow_decode_finish.set()
            ws.send_json({"type": "flush"})
            flushed = ws.receive_json()
            assert flushed == {"type": "flushed"}

            # Next transcript confirms matcher stayed at index 4 (not clobbered back to 1)
            ws.send_json(
                {
                    "type": "transcript",
                    "text": "Memory consumption dropped sharply after tuning garbage collection thresholds",
                    "is_final": True,
                }
            )
            after_cue = ws.receive_json()
            assert after_cue["type"] == "cue"
            assert after_cue["jump_epoch"] == 5
            assert after_cue["current_index"] == 5

            ws.send_json({"type": "stop"})


def test_sentence_advances_only_when_sentence_finishes_en_and_ja() -> None:
    # English: ~80% completion stays on current sentence; finishing the final words advances
    en_s0 = "Before launching any major release we carefully audit memory usage across local models."
    en_s1 = "Next we review real audio latency benchmarks."
    en_m = ForgivingTeleprompterMatcher([en_s0, en_s1], language="en")
    mid_en = en_m.process_transcript("Before launching any major release we carefully audit memory")
    assert mid_en.off_script is False
    assert mid_en.current_index == 0
    near_end_en = en_m.process_transcript("usage across")
    assert near_end_en.off_script is False
    assert near_end_en.current_index == 0
    end_en = en_m.process_transcript("local models")
    assert end_en.off_script is False
    assert end_en.current_index == 1

    # Japanese: speaking ~75-85% stays on current sentence; finishing the final phrase advances
    ja_s0 = "本日の発表会では音声認識システムの精度と速度を詳しく確認します。"
    ja_s1 = "次に実際のデモ画面をご覧ください。"
    ja_m = ForgivingTeleprompterMatcher([ja_s0, ja_s1], language="ja")
    mid_ja = ja_m.process_transcript("本日の発表会では音声認識システムの")
    assert mid_ja.off_script is False
    assert mid_ja.current_index == 0
    near_end_ja = ja_m.process_transcript("精度と速度を詳しく")
    assert near_end_ja.off_script is False
    assert near_end_ja.current_index == 0
    end_ja = ja_m.process_transcript("詳しく確認します")
    assert end_ja.off_script is False
    assert end_ja.current_index == 1
