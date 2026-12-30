"""Comprehensive deterministic tests for bidirectional sliding-window teleprompter matcher."""

from __future__ import annotations

from voicenotetaker.teleprompter.matcher import ForgivingTeleprompterMatcher

LONG_SCRIPT = [
    "Good morning everyone and welcome to our quarterly engineering architecture briefing.",
    "Let's begin.",
    "Today we examine latency benchmarks across three regional production clusters.",
    "Our distributed workers migrated legacy queues into partitioned pools without downtime.",
    "Memory footprint dropped significantly after tuning garbage collection and caching thresholds.",
    "Observability dashboards surface tail spikes proactively before customer impact occurs.",
    "Security audits confirmed strict loopback isolation across every local microservice.",
    "Next quarter prioritizes automated regression suites for multilingual voice workflows.",
    "Finally we share roadmap projections and invite your technical questions.",
]


def test_long_passage_progress_and_boundary_entry_advance() -> None:
    matcher = ForgivingTeleprompterMatcher(LONG_SCRIPT, language="en")
    c1 = matcher.process_transcript("Good morning everyone and welcome to our quarterly")
    assert c1.off_script is False
    assert c1.current_index == 0
    assert 0.3 < c1.intra_sentence_progress < 0.85
    assert c1.matched_token_index is not None

    # Crossing into opening tokens of next sentence advances even if last word of s0 dropped
    c2 = matcher.process_transcript("engineering briefing let's begin")
    assert c2.off_script is False
    assert c2.current_index == 1


def test_short_transitions_en_and_ja() -> None:
    en_m = ForgivingTeleprompterMatcher(LONG_SCRIPT, language="en", current_index=0)
    cue = en_m.process_transcript("let's begin")
    assert cue.off_script is False
    assert cue.current_index == 1

    ja_script = [
        "今日は音声認識の改善について詳しく説明します。",
        "次に進みます。",
        "実際の測定結果をご確認ください。",
    ]
    ja_m = ForgivingTeleprompterMatcher(ja_script, language="ja", current_index=0)
    c1 = ja_m.process_transcript("次に進みます")
    assert c1.off_script is False
    assert c1.current_index == 1


def test_catchup_plus_two_plus_three_and_cross_sentence_span() -> None:
    matcher = ForgivingTeleprompterMatcher(LONG_SCRIPT, language="en", current_index=2)
    # Catch up +2 on strong phrase
    c_plus2 = matcher.process_transcript(
        "Memory footprint dropped significantly after tuning garbage collection"
    )
    assert c_plus2.off_script is False
    assert c_plus2.current_index == 4
    assert c_plus2.jumped_from == 2

    # Catch up +3 across a sentence boundary
    c_plus3 = matcher.process_transcript(
        "Next quarter prioritizes automated regression suites for multilingual voice workflows"
    )
    assert c_plus3.off_script is False
    assert c_plus3.current_index == 7
    assert c_plus3.jumped_from == 4


def test_bidirectional_rewind_minus_one_and_minus_two() -> None:
    matcher = ForgivingTeleprompterMatcher(LONG_SCRIPT, language="en", current_index=5)
    # Strong phrase repeat of sentence 4 (-1) commits immediately
    r1 = matcher.process_transcript(
        "Memory footprint dropped significantly after tuning garbage collection"
    )
    assert r1.off_script is False
    assert r1.current_index == 4
    assert r1.jumped_from == 5

    # Moderate two-frame overlapping repeat of sentence 2 (-2) commits on frame 2
    f1 = matcher.process_transcript("latency benchmarks extra")
    assert f1.off_script is True
    assert matcher.current_index == 4
    f2 = matcher.process_transcript("examine latency noise")
    assert f2.off_script is False
    assert f2.current_index == 2
    assert f2.jumped_from == 4


def test_noisy_mumbles_hold_and_offscript_recovers() -> None:
    matcher = ForgivingTeleprompterMatcher(LONG_SCRIPT, language="en", current_index=3)
    for mumble in (
        "uh um yeah like okay",
        "the and to of for with",
        "random coffee spill near the laptop charger",
        "eh ah hm well actually",
    ):
        cue = matcher.process_transcript(mumble)
        assert cue.off_script is True
        assert cue.current_index == 3

    # Far jump recovery (|delta| >= 4) still requires 2-step Propose -> Confirm
    p1 = matcher.process_transcript(
        "Next quarter prioritizes automated regression suites for multilingual voice workflows"
    )
    assert p1.tracking_state == "relocking"
    assert matcher.current_index == 3

    p2 = matcher.process_transcript(
        "Finally we share roadmap projections and invite your technical questions"
    )
    assert p2.off_script is False
    assert p2.tracking_state == "tracking"
    assert p2.current_index == 8
    assert p2.jumped_from == 3
