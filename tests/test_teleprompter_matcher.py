"""Comprehensive deterministic tests for bidirectional sliding-window teleprompter matcher."""

from __future__ import annotations

from voicenotetaker.teleprompter import matcher as matcher_mod
from voicenotetaker.teleprompter.matcher import (
    ForgivingTeleprompterMatcher,
    parse_script_segments,
    split_script_sentences,
)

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


def test_bidirectional_rewind_minus_one_and_minus_two(monkeypatch: object) -> None:
    now = [100.0]
    monkeypatch.setattr(matcher_mod.time, "monotonic", lambda: now[0])  # type: ignore[attr-defined]
    matcher = ForgivingTeleprompterMatcher(LONG_SCRIPT, language="en", current_index=5)
    # Single frame does NOT jump backward even with strong overlap
    r_first = matcher.process_transcript("Memory footprint dropped significantly")
    assert r_first.current_index == 5
    assert r_first.tracking_state == "relocking"

    # Second consecutive frame advancing further into sentence 4 (-1) commits rewind
    r1 = matcher.process_transcript(
        "Memory footprint dropped significantly after tuning garbage collection"
    )
    assert r1.off_script is False
    assert r1.current_index == 4
    assert r1.jumped_from == 5

    # Moderate two-frame overlapping repeat of sentence 2 (-2) commits on frame 2
    now[0] += 3.0
    f1 = matcher.process_transcript("latency benchmarks extra")
    assert f1.off_script is True
    assert matcher.current_index == 4
    f2 = matcher.process_transcript("examine latency benchmarks clusters")
    assert f2.off_script is False
    assert f2.current_index == 2
    assert f2.jumped_from == 4


def test_noisy_mumbles_hold_and_offscript_recovers() -> None:
    matcher = ForgivingTeleprompterMatcher(LONG_SCRIPT, language="en", current_index=3)
    # Calm threshold: first 3 non-filler misses hold in tracking state, 4th enters off_script
    for idx, mumble in enumerate(
        (
            "uh um yeah like okay",
            "the and to of for with",
            "random coffee spill near the laptop charger",
            "eh ah hm well actually",
        )
    ):
        cue = matcher.process_transcript(mumble)
        assert cue.current_index == 3
        if idx < 3:
            assert cue.off_script is False
            assert cue.tracking_state == "tracking"
        else:
            assert cue.off_script is True
            assert cue.tracking_state == "off_script"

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


def test_parse_script_segments_multilingual_and_fallback() -> None:
    md_script = (
        "---\n"
        "title: Demo Script\n"
        "language: en\n"
        "---\n"
        "# Presentation Title\n"
        "## Opening Hook\n"
        "[Pause and smile]\n"
        "(Show opening slide)\n"
        "> Tip: Slow down on the first sentence.\n"
        "Slide: Architecture Overview\n"
        "---\n"
        "**Main Story**\n"
        "Section 1: Core Idea\n"
        "Welcome everyone. [pause] Today we explore local voice workflows.\n"
        "第1章：導入\n"
        "【ここで画面を見せる】\n"
        "（間を置く）\n"
        "提示：停頓兩秒看鏡頭\n"
        "パート1：概要\n"
        "今日はローカル音声認識を紹介します。\n"
    )
    segs = parse_script_segments(md_script, "en")
    by_text = {s.text: s for s in segs}

    # Frontmatter and horizontal rules dropped
    assert not any("title: Demo Script" in s.text for s in segs)
    assert not any(s.text == "---" for s in segs)

    # Headings classified correctly with speakable=False
    for heading in ("Presentation Title", "Opening Hook", "Main Story", "Section 1: Core Idea", "第1章：導入", "パート1：概要"):
        assert heading in by_text, f"Missing heading {heading}"
        assert by_text[heading].kind == "heading"
        assert by_text[heading].speakable is False

    # Cues classified correctly with speakable=False
    for cue in (
        "[Pause and smile]",
        "(Show opening slide)",
        "Tip: Slow down on the first sentence.",
        "Slide: Architecture Overview",
        "【ここで画面を見せる】",
        "（間を置く）",
        "提示：停頓兩秒看鏡頭",
    ):
        assert cue in by_text, f"Missing cue {cue}"
        assert by_text[cue].kind == "cue"
        assert by_text[cue].speakable is False

    # Spoken sentence with inline [pause] keeps display text & strips cue from match_text
    assert by_text["Welcome everyone."].kind == "spoken"
    assert by_text["Welcome everyone."].speakable is True
    assert by_text["[pause] Today we explore local voice workflows."].kind == "spoken"
    assert by_text["[pause] Today we explore local voice workflows."].speakable is True
    assert (
        by_text["[pause] Today we explore local voice workflows."].match_text
        == "Today we explore local voice workflows."
    )
    assert by_text["今日はローカル音声認識を紹介します。"].kind == "spoken"
    assert by_text["今日はローカル音声認識を紹介します。"].speakable is True

    # All-headings fail-safe fallback marks non-empty segments speakable=True
    outline_only = "# Title\n## Section A\n## Section B\n"
    fallback_segs = parse_script_segments(outline_only, "en")
    assert len(fallback_segs) == 3
    assert all(s.speakable for s in fallback_segs)


def test_matcher_skips_headings_and_cues_in_all_operations() -> None:
    mixed_md = (
        "# Quarterly Briefing\n"
        "## Opening Hook\n"
        "[Pause and smile]\n"
        "Good morning everyone and welcome to our quarterly engineering briefing.\n"
        "Today we examine latency benchmarks across three regional production clusters.\n"
        "Our distributed workers migrated legacy queues into partitioned pools smoothly.\n"
        "## Section Two: Performance\n"
        "> Hint: Speak slowly here.\n"
        "[Show latency chart]\n"
        "Memory footprint dropped significantly after tuning garbage collection thresholds.\n"
        "Observability dashboards surface tail spikes proactively before customer impact occurs.\n"
        "Security audits confirmed strict loopback isolation across every local microservice.\n"
        "## Closing Takeaway\n"
        "[Pause for questions]\n"
        "Finally we share roadmap projections and invite your technical questions.\n"
    )
    segs = parse_script_segments(mixed_md, "en")
    texts = [s.text for s in segs]
    mask = [s.speakable for s in segs]
    match_texts = [s.match_text for s in segs]
    spoken_indices = [s.index for s in segs if s.speakable]

    matcher = ForgivingTeleprompterMatcher(
        texts,
        language="en",
        current_index=0,
        speakable_mask=mask,
        match_texts=match_texts,
    )

    # 1. Starts directly on the first spoken sentence, skipping # Title, ## Opening, [Pause]
    assert matcher.current_index == spoken_indices[0]
    assert matcher.next_index == spoken_indices[1]
    hint = matcher.context_hint()
    assert "Opening Hook" not in hint
    assert "Pause and smile" not in hint
    assert "Good morning" in hint

    # 2. Normal advance through spoken #0 -> #1 -> #2
    c1 = matcher.process_transcript("quarterly engineering briefing")
    assert c1.current_index == spoken_indices[1]
    c2 = matcher.process_transcript("latency benchmarks across three regional production clusters")
    assert c2.current_index == spoken_indices[2]
    # next_index jumps cleanly past ## Section Two, > Hint, [Show latency chart]
    assert matcher.next_index == spoken_indices[3]

    # 3. Advancing past spoken #2 jumps straight to spoken #3 (skipping 3 annotations!)
    c3 = matcher.process_transcript("migrated legacy queues into partitioned pools smoothly")
    assert c3.off_script is False
    assert c3.current_index == spoken_indices[3]

    # 4. Rewind -1 from spoken #3 back across the 3-annotation block requires cooldown + 2 non-echo frames
    rew = matcher.process_transcript("migrated legacy queues into partitioned pools smoothly")
    assert rew.off_script is False
    assert rew.current_index in {spoken_indices[2], spoken_indices[3], spoken_indices[4]}
    matcher.jump(spoken_indices[3])
    rew_p1 = matcher.process_transcript("Our distributed workers migrated")
    assert rew_p1.current_index == spoken_indices[3]
    rew_prev = matcher.process_transcript(
        "Our distributed workers migrated legacy queues into partitioned pools smoothly"
    )
    assert rew_prev.off_script is False
    assert rew_prev.current_index == spoken_indices[2]
    assert rew_prev.jumped_from == spoken_indices[3]

    # 5. Catch-up +2 across heading/cue block from spoken #2 lands on spoken #4
    catchup = matcher.process_transcript(
        "Observability dashboards surface tail spikes proactively before customer impact occurs"
    )
    assert catchup.off_script is False
    assert catchup.current_index == spoken_indices[4]
    assert catchup.jumped_from == spoken_indices[2]

    # 6. jump() onto a heading snaps cleanly to the next spoken sentence
    heading_idx = next(s.index for s in segs if s.text == "Section Two: Performance")
    jc = matcher.jump(heading_idx)
    assert jc.current_index == spoken_indices[3]
    assert jc.next_index == spoken_indices[4]

    # 7. Global re-lock (Propose -> Confirm) never locks onto heading/cue even if speaker reads heading text
    matcher.jump(spoken_indices[0])
    heading_read = matcher.process_transcript("Section Two Performance Show latency chart")
    assert heading_read.current_index == spoken_indices[0]
    assert heading_read.off_script is False
    assert heading_read.tracking_state == "tracking"

    p1 = matcher.process_transcript(
        "Security audits confirmed strict loopback isolation across every local microservice"
    )
    assert p1.tracking_state == "relocking"
    p2 = matcher.process_transcript(
        "Finally we share roadmap projections and invite your technical questions"
    )
    assert p2.off_script is False
    assert p2.current_index == spoken_indices[6]
    assert segs[p2.current_index].speakable is True


def test_quote_mark_and_ellipsis_sentence_splitting() -> None:
    sample = (
        'If you had asked me a year ago, "Will AI replace my job?" '
        "I probably would have said no."
    )
    sents = split_script_sentences(sample, "en")
    assert sents == [
        'If you had asked me a year ago, "Will AI replace my job?"',
        "I probably would have said no.",
    ]

    ellipsis_sample = (
        'Finish this sentence: "because our solution is..." You know, most of us agree.'
    )
    e_sents = split_script_sentences(ellipsis_sample, "en")
    assert e_sents == [
        'Finish this sentence: "because our solution is..."',
        "You know, most of us agree.",
    ]

    ja_sample = "「本当に大丈夫？」次のスライドに進みます。"
    ja_sents = split_script_sentences(ja_sample, "ja")
    assert ja_sents == ["「本当に大丈夫？」", "次のスライドに進みます。"]


def test_trace_replay_fixes_overlap_pingpong_stall_and_calm_offscript(monkeypatch: object) -> None:
    """Deterministic replay of failure patterns from logs/teleprompter_trace.jsonl."""
    now = [1000.0]
    monkeypatch.setattr(matcher_mod.time, "monotonic", lambda: now[0])  # type: ignore[attr-defined]

    script = (
        'If you had asked me a year ago, "Will AI replace my job?" I probably would have said no.\n'
        "But I will come back to that later.\n"
        "So what we should all do, and I have been saying this for a few years now: be a T-shaped marketer.\n"
        "You go deep in one area, but you also know enough about the rest to connect them.\n"
        'And you may think, "But AI can be a specialist and a generalist now."\n'
        "And yes, it can do a lot of both, but it can also be wrong and still sound really confident.\n"
    )
    sents = split_script_sentences(script, "en")
    assert sents[0].endswith('job?"')
    assert not sents[1].startswith('"')

    # Map indices matching the real trace segment progression:
    # 2=But I will..., 3=So what we should..., 4=You go deep..., 5=And you may think..., 6=And yes...
    m = ForgivingTeleprompterMatcher(sents, language="en", current_index=2)

    # 1. Advance 2 -> 3, then immediate overlap echo "Do that later, so." MUST NOT ping-pong back!
    c = m.process_transcript("But, I will come back.")
    assert c.current_index == 2
    now[0] += 0.65
    c = m.process_transcript("To that later.")
    assert c.current_index == 3
    now[0] += 0.65
    echo = m.process_transcript("Do that later, so.")
    assert echo.current_index == 3, "Overlap echo must NOT yank teleprompter backward!"
    now[0] += 0.65
    # Repeating the identical echo frame even later also must NOT commit
    echo2 = m.process_transcript("Do that later, so.")
    assert echo2.current_index == 3

    # 2. Moving into sentence 4 ("You go deep...") advances smoothly
    now[0] += 0.65
    m.process_transcript("So we should all do.")
    now[0] += 0.65
    m.process_transcript("This for a few years.")
    now[0] += 0.65
    m.process_transcript("be a T-shaped marketer.")
    assert m.current_index >= 3

    # 3. Reproduce the 11-second [26] -> [27] stall (prog=0.71, fragmented 1.4s chunks)
    m.jump(4)
    now[0] += 3.0
    m.process_transcript("You go deep in one area, but you also know")
    now[0] += 0.65
    m.process_transcript("enough about the rest")
    assert m.current_index == 4

    # Short filler/single-word chunks hold calmly in tracking (never flicker off_script!)
    for short_chunk in ("And yes.", "Prove.", "So."):
        now[0] += 0.65
        sc = m.process_transcript(short_chunk)
        assert sc.tracking_state == "tracking", f"Short chunk {short_chunk!r} flickered off_script!"
        assert sc.off_script is False

    # Fragmented opening of next sentence advances cleanly into index 5 (no conf=1.00 deadlock!)
    now[0] += 0.65
    m.process_transcript("And you might think.")
    now[0] += 0.65
    c_adv = m.process_transcript("But the AI.")
    assert c_adv.current_index == 5, f"Expected advance to 5, stalled at {c_adv.current_index}"
    assert c_adv.off_script is False
    now[0] += 0.65
    c_next = m.process_transcript("Be a specialist.")
    assert c_next.current_index == 5
    now[0] += 0.65
    c_end = m.process_transcript("ist and a generalist.")
    assert c_end.current_index in {5, 6}


def test_prog_100_lowers_bar_for_next_sentence_advance(monkeypatch: object) -> None:
    """When current sentence is already at prog >= 0.85, 1 distinctive word / 2 tokens advances."""
    now = [100.0]
    monkeypatch.setattr(matcher_mod.time, "monotonic", lambda: now[0])  # type: ignore[attr-defined]
    sents = [
        "But I will come back to that later.",
        "So what we should all do, and I have been saying this for a few years now: be a T-shaped marketer.",
        "You go deep in one area, but you also know enough about the rest to connect them.",
    ]
    m = ForgivingTeleprompterMatcher(sents, language="en", current_index=0)
    # Drive cursor to end of sentence 0 without advancing past 0 via jump+manual cursor check
    m._token_cursor = m._sent_ranges[0][1]
    now[0] += 3.0
    cue = m.process_transcript("So we should all do.")
    assert cue.current_index == 1
    assert cue.off_script is False


def test_en_early_jump_guard_blocks_single_word_and_tail_jumps(monkeypatch: object) -> None:
    """Reproduces EN run2 early-jump bugs: [02] 'Get us.' and [08] 'Hrerous of videos.'."""
    now = [100.0]
    monkeypatch.setattr(matcher_mod.time, "monotonic", lambda: now[0])  # type: ignore[attr-defined]

    en_sents = [
        "There are six patterns I am consistently seeing from all the top channels right now, and these are the people that are still outperforming despite all the copycats and competition.",
        "Now, most of these things are non-obvious, but if you want to grow faster and keep winning in this era, these are the six areas where you are going to get alpha right now.",
    ]
    m1 = ForgivingTeleprompterMatcher(en_sents, language="en", current_index=0)
    m1.process_transcript("Cannels right now.")
    now[0] += 0.7
    m1.process_transcript("And these are the people.")
    now[0] += 0.7
    m1.process_transcript("Are the people.")
    now[0] += 0.2
    c_get = m1.process_transcript("Get us.")
    assert c_get.current_index == 0, f"Expected to stay on [00], jumped to {c_get.current_index} (prog={c_get.intra_sentence_progress})"

    # Genuine opening of next sentence still advances cleanly
    now[0] += 1.0
    c_real = m1.process_transcript("Now, most of these things are non-obvious.")
    assert c_real.current_index == 1
    assert c_real.intra_sentence_progress <= 0.55

    # Reproduce [08] 'Hrerous of videos.' while still reading [08]
    en_sents_8_9 = [
        "If you have spent time on social media in the last couple weeks, you have seen no less than hundreds of videos talking about AI editing with Claude.",
        "In short, you can now have Claude or ChatGPT edit your videos just by chatting back and forth.",
    ]
    m2 = ForgivingTeleprompterMatcher(en_sents_8_9, language="en", current_index=0)
    m2.process_transcript("in the last couple weeks.")
    now[0] += 0.7
    m2.process_transcript("you have seen no less than")
    now[0] += 0.7
    m2.process_transcript("then hundred itself.")
    now[0] += 0.7
    c_vid = m2.process_transcript("Hrerous of videos.")
    assert c_vid.current_index == 0, f"Expected to stay on [00], jumped to {c_vid.current_index} (prog={c_vid.intra_sentence_progress})"


def test_en_stopword_fuzzy_does_not_cause_early_jump(monkeypatch: object) -> None:
    """Reproduces EN run2 [18] 'Before that.' and 'And the so out.' early double-jump."""
    now = [200.0]
    monkeypatch.setattr(matcher_mod.time, "monotonic", lambda: now[0])  # type: ignore[attr-defined]
    sents = [
        "This is the same type of oversupply that happened with yapping because of the yap challenges, storytelling vlogs before that, and so on.",
        "What happens in an AI world where everyone is paying attention to everyone is that anytime there is an arbitrage, it gets closed extremely quickly, and that advantage gets competed away.",
        "So if you want to keep standing out and maintain your growth, what do you do?",
    ]
    m = ForgivingTeleprompterMatcher(sents, language="en", current_index=0)
    m._token_cursor = m._sent_ranges[0][0] + 6  # prog ~ 0.26
    c1 = m.process_transcript("He lus it before that.")
    assert c1.current_index == 0
    now[0] += 0.1
    c2 = m.process_transcript("Before that.")
    assert c2.current_index == 0
    now[0] += 0.7
    c3 = m.process_transcript("And the so out.")
    assert c3.current_index == 0


def test_ja_cascade_and_single_word_skip_guard(monkeypatch: object) -> None:
    """Reproduces JA run2 cascade: [04] 'この配信にな。' + 'になります。' + 'ちょっと。'."""
    now = [300.0]
    monkeypatch.setattr(matcher_mod.time, "monotonic", lambda: now[0])  # type: ignore[attr-defined]
    ja_sents = [
        "はい、ということで、今回は年末最後の配信になります。",
        "ちょっと早い気もするんですけど、日程の都合上、12月21日が最後の配信です。",
        "年明けは1月4日の配信となります。",
        "よろしくお願いします。",
        "改めまして、2026年もありがとうございました。",
        "今日は2026年のAI業界の振り返りということで、今年の総括をちょっと話していきたいと思います。",
    ]
    m = ForgivingTeleprompterMatcher(ja_sents, language="ja", current_index=0)
    m.process_transcript("今回は年末。")
    now[0] += 0.5
    m.process_transcript("ま最コのはい。")
    now[0] += 0.7
    c1 = m.process_transcript("この配信にな。")
    assert c1.current_index == 0, f"Should finish [0] without early jump to [1], got {c1.current_index}"
    now[0] += 0.7
    c2 = m.process_transcript("になります。")
    assert c2.current_index == 1, f"Should advance cleanly 0->1, got {c2.current_index}"
    assert c2.intra_sentence_progress == 0.0, f"Should reset [1] cursor to 0.0, got {c2.intra_sentence_progress}"
    now[0] += 1.0
    c3 = m.process_transcript("ちょっと。")
    assert c3.current_index == 1, f"Must stay on [1] and NEVER cascade to [2] or [5], got {c3.current_index}"
    assert c3.jumped_from is None

    # Directly verify Step B single-frame +3 skip guard: from [2] ('年明けは...'),
    # a single 'ちょっと。' MUST NOT skip +3 to [5].
    m.jump(2)
    now[0] += 3.0
    c_skip = m.process_transcript("ちょっと。")
    assert c_skip.current_index == 2, f"Single-frame 'ちょっと。' must NOT skip 2->5, got {c_skip.current_index}"

    # Tail-echo guard: even if [1] is manually at prog=0.94, 'になります。' must NOT advance 1->2
    m.jump(1)
    m._token_cursor = m._sent_ranges[1][0] + int(0.94 * (m._sent_ranges[1][1] - m._sent_ranges[1][0]))
    now[0] += 3.0
    c_echo = m.process_transcript("になります。")
    assert c_echo.current_index == 1, f"Tail echo 'になります。' must NOT advance 1->2, got {c_echo.current_index}"
    assert c_echo.intra_sentence_progress < 1.0


def test_ja_early_single_char_match_blocked(monkeypatch: object) -> None:
    """Reproduces JA run2 [12] -> [13] early advance on 'あとこのよ。' and low-conf 'どのよ、うな一年？'."""
    now = [400.0]
    monkeypatch.setattr(matcher_mod.time, "monotonic", lambda: now[0])  # type: ignore[attr-defined]
    ja_sents = [
        "2026年は皆さんにとってどのような一年になりましたでしょうか？",
        "この収録をする前に、直近の「耳で学ぶAI」のエピソードを聞き直したりしたんですけど、振り返ってみると、「あ、そういえばこういったこともあったな」と、ものすごく昔のように感じる内容が多かったです。",
    ]
    m = ForgivingTeleprompterMatcher(ja_sents, language="ja", current_index=0)
    m.process_transcript("六年は皆さんに。")
    now[0] += 0.8
    m.process_transcript("皆さんにとって。")
    now[0] += 0.8
    c1 = m.process_transcript("あとこのよ。")
    assert c1.current_index == 0, f"Must stay on [0], got {c1.current_index}"
    now[0] += 1.0
    c2 = m.process_transcript("どのよ、うな一年？")
    assert c2.current_index == 0, f"Low-conf rolling scatter must stay on [0], got {c2.current_index} (conf={c2.confidence})"

