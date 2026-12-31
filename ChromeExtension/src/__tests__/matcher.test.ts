import { describe, expect, it } from 'vitest';
import {
  ForgivingTeleprompterMatcher,
  parseScriptSegments,
  splitScriptSentences,
} from '../teleprompter/matcher';

const LONG_SCRIPT = [
  'Good morning everyone and welcome to our quarterly engineering architecture briefing.',
  "Let's begin.",
  'Today we examine latency benchmarks across three regional production clusters.',
  'Our distributed workers migrated legacy queues into partitioned pools without downtime.',
  'Memory footprint dropped significantly after tuning garbage collection and caching thresholds.',
  'Observability dashboards surface tail spikes proactively before customer impact occurs.',
  'Security audits confirmed strict loopback isolation across every local microservice.',
  'Next quarter prioritizes automated regression suites for multilingual voice workflows.',
  'Finally we share roadmap projections and invite your technical questions.',
];

describe('ForgivingTeleprompterMatcher', () => {
  it('tracks long passage progress and advances across sentence boundary', () => {
    const matcher = new ForgivingTeleprompterMatcher(LONG_SCRIPT, { language: 'en' });
    const c1 = matcher.processTranscript('Good morning everyone and welcome to our quarterly');
    expect(c1.off_script).toBe(false);
    expect(c1.current_index).toBe(0);
    expect(c1.intra_sentence_progress).toBeGreaterThan(0.3);
    expect(c1.intra_sentence_progress).toBeLessThan(0.85);
    expect(c1.matched_token_index).not.toBeNull();

    const c2 = matcher.processTranscript("engineering briefing let's begin");
    expect(c2.off_script).toBe(false);
    expect(c2.current_index).toBe(1);
  });

  it('supports short transitions in EN, JA, zh-Hant, and zh-Hans', () => {
    const enM = new ForgivingTeleprompterMatcher(LONG_SCRIPT, { language: 'en', currentIndex: 0 });
    const cue = enM.processTranscript("let's begin");
    expect(cue.off_script).toBe(false);
    expect(cue.current_index).toBe(1);

    const jaScript = [
      '今日は音声認識の改善について詳しく説明します。',
      '次に進みます。',
      '実際の測定結果をご確認ください。',
    ];
    const jaM = new ForgivingTeleprompterMatcher(jaScript, { language: 'ja', currentIndex: 0 });
    const j1 = jaM.processTranscript('次に進みます');
    expect(j1.off_script).toBe(false);
    expect(j1.current_index).toBe(1);

    const zhHantScript = [
      '今天我們介紹本地離線語音辨識系統的架構。',
      '接下來看效能數據。',
      '即使在一般筆電上也能保持非常低的延遲。',
    ];
    const zhHantM = new ForgivingTeleprompterMatcher(zhHantScript, {
      language: 'zh-Hant',
      currentIndex: 0,
    });
    // Cross-script input (Simplified spoken vs Traditional script) still matches via OpenCC
    const zht1 = zhHantM.processTranscript('接下来看效能数据');
    expect(zht1.off_script).toBe(false);
    expect(zht1.current_index).toBe(1);

    const zhHansScript = [
      '今天我们介绍本地离线语音识别系统的架构。',
      '接下来看性能数据。',
      '即使在普通笔记本上也能保持非常低的延迟。',
    ];
    const zhHansM = new ForgivingTeleprompterMatcher(zhHansScript, {
      language: 'zh-Hans',
      currentIndex: 0,
    });
    const zhs1 = zhHansM.processTranscript('接下來看性能數據');
    expect(zhs1.off_script).toBe(false);
    expect(zhs1.current_index).toBe(1);
  });

  it('catches up +2 and +3 in presentation mode', () => {
    const matcher = new ForgivingTeleprompterMatcher(LONG_SCRIPT, {
      language: 'en',
      currentIndex: 2,
    });
    const cPlus2 = matcher.processTranscript(
      'Memory footprint dropped significantly after tuning garbage collection',
    );
    expect(cPlus2.off_script).toBe(false);
    expect(cPlus2.current_index).toBe(4);
    expect(cPlus2.jumped_from).toBe(2);

    const cPlus3 = matcher.processTranscript(
      'Next quarter prioritizes automated regression suites for multilingual voice workflows',
    );
    expect(cPlus3.off_script).toBe(false);
    expect(cPlus3.current_index).toBe(7);
    expect(cPlus3.jumped_from).toBe(4);
  });

  it('rewinds bidirectionally only with 2-frame confirmation (anti-ping-pong)', () => {
    let clock = 10.0;
    const matcher = new ForgivingTeleprompterMatcher(LONG_SCRIPT, {
      language: 'en',
      currentIndex: 5,
      nowSeconds: () => clock,
    });
    // Single frame on -1 enters relocking and does NOT yank backward on one echo frame
    const r1 = matcher.processTranscript('Memory footprint dropped significantly');
    expect(r1.tracking_state).toBe('relocking');
    expect(matcher.currentIndex).toBe(5);

    // Second frame advancing further in -1 commits the rewind cleanly
    clock += 0.7;
    const r2 = matcher.processTranscript('after tuning garbage collection and caching thresholds');
    expect(r2.off_script).toBe(false);
    expect(r2.current_index).toBe(4);
    expect(r2.jumped_from).toBe(5);

    // Two-frame confirmation for -2 rewind
    clock += 0.7;
    const f1 = matcher.processTranscript('Today we examine latency benchmarks');
    expect(f1.tracking_state).toBe('relocking');
    expect(matcher.currentIndex).toBe(4);

    clock += 0.7;
    const f2 = matcher.processTranscript('benchmarks across three regional production clusters');
    expect(f2.off_script).toBe(false);
    expect(f2.current_index).toBe(2);
    expect(f2.jumped_from).toBe(4);
  });

  it('blocks overlap-echo backward ping-pongs during 2.2s post-advance cooldown', () => {
    let clock = 10.0;
    const matcher = new ForgivingTeleprompterMatcher(LONG_SCRIPT, {
      language: 'en',
      currentIndex: 2,
      nowSeconds: () => clock,
    });
    // Advance cleanly from 2 -> 3
    const a1 = matcher.processTranscript(
      'Today we examine latency benchmarks across three regional production clusters',
    );
    expect(a1.current_index).toBe(3);

    // Immediate overlapping echo frames from sentence 2 within 2.2s cooldown must NOT pull cursor back
    clock += 0.6;
    const e1 = matcher.processTranscript('across three regional production clusters');
    expect(e1.current_index).toBe(3);
    clock += 0.6;
    const e2 = matcher.processTranscript('examine latency benchmarks across three regional');
    expect(e2.current_index).toBe(3);
  });

  it('holds calmly until 4 consecutive misses and requires 2-chunk confirmation for far jumps', () => {
    let clock = 10.0;
    const matcher = new ForgivingTeleprompterMatcher(LONG_SCRIPT, {
      language: 'en',
      currentIndex: 3,
      nowSeconds: () => clock,
    });
    const mumbles = [
      'random coffee spill near the laptop charger',
      'banana pancakes sizzling on sunday morning',
      'purple submarine crossing arctic waters quietly',
      'ancient violin melody echoing inside cathedral',
    ];
    mumbles.forEach((mumble, idx) => {
      clock += 0.7;
      const cue = matcher.processTranscript(mumble);
      expect(cue.current_index).toBe(3);
      if (idx < 3) {
        // Calm state machine: no off_script flicker on misses 1..3
        expect(cue.off_script).toBe(false);
      } else {
        // Sustained unmatched speech (>= 4 misses) enters off_script
        expect(cue.off_script).toBe(true);
        expect(cue.tracking_state).toBe('off_script');
      }
    });

    clock += 0.7;
    const p1 = matcher.processTranscript(
      'Next quarter prioritizes automated regression suites for multilingual voice workflows',
    );
    expect(p1.tracking_state).toBe('relocking');
    expect(matcher.currentIndex).toBe(3);

    clock += 0.7;
    const p2 = matcher.processTranscript(
      'Finally we share roadmap projections and invite your technical questions',
    );
    expect(p2.off_script).toBe(false);
    expect(p2.tracking_state).toBe('tracking');
    expect(p2.current_index).toBe(8);
    expect(p2.jumped_from).toBe(3);
  });

  it('never auto-skips or rewinds in strict_lock mode', () => {
    const matcher = new ForgivingTeleprompterMatcher(LONG_SCRIPT, {
      language: 'en',
      currentIndex: 2,
      trackingMode: 'strict_lock',
    });
    const skipAttempt = matcher.processTranscript(
      'Memory footprint dropped significantly after tuning garbage collection',
    );
    // Strict lock stays on sentence 2 and does not flicker off_script on a single miss
    expect(skipAttempt.current_index).toBe(2);
    expect(matcher.currentIndex).toBe(2);

    const nextLine = matcher.processTranscript(
      'Our distributed workers migrated legacy queues into partitioned pools without downtime',
    );
    expect(nextLine.off_script).toBe(false);
    expect(nextLine.current_index).toBeGreaterThanOrEqual(3);
  });

  it('preserves closing quotes and ellipses on their owning sentence', () => {
    const segs = parseScriptSegments(
      'She asked "Are you ready?" Then we began... 「次へ進みます。」最後にまとめます。',
      'en',
    );
    const texts = segs.map((s) => s.text);
    expect(texts).toEqual([
      'She asked "Are you ready?"',
      'Then we began...',
      '「次へ進みます。」',
      '最後にまとめます。',
    ]);
  });

  it('blocks premature +1 jump on tail-only phrase of next sentence when current progress is low', () => {
    const script = [
      'First we introduce our distributed telemetry architecture for local devices.',
      'Second we review quarterly budget metrics and explain regional servers scaling.',
    ];
    const matcher = new ForgivingTeleprompterMatcher(script, { language: 'en', currentIndex: 0 });
    // Speaking only a late-half phrase of sentence 1 while still at prog=0 of sentence 0 must not jump early
    const cue = matcher.processTranscript('regional servers scaling');
    expect(cue.current_index).toBe(0);
  });

  it('keeps interim hypotheses read-only while exposing preview progress', () => {
    const matcher = new ForgivingTeleprompterMatcher(LONG_SCRIPT, { language: 'en' });
    const interim = matcher.processTranscript('Good morning everyone and welcome', false);
    expect(interim.current_index).toBe(0);
    expect(interim.intra_sentence_progress).toBeGreaterThan(0);
    expect(matcher.tokenCursor).toBe(0);
    expect(matcher.currentIndex).toBe(0);
  });

  it('parses multilingual Markdown headings, cues, inline cues, and fallback safely', () => {
    const mdScript = [
      '---',
      'title: Demo Script',
      'language: en',
      '---',
      '# Presentation Title',
      '## Opening Hook',
      '[Pause and smile]',
      '(Show opening slide)',
      '> Tip: Slow down on the first sentence.',
      'Slide: Architecture Overview',
      '---',
      '**Main Story**',
      'Section 1: Core Idea',
      'Welcome everyone. [pause] Today we explore local voice workflows.',
      '第1章：導入',
      '【ここで画面を見せる】',
      '（間を置く）',
      '提示：停頓兩秒看鏡頭',
      'パート1：概要',
      '今日はローカル音声認識を紹介します。',
    ].join('\n');

    const segs = parseScriptSegments(mdScript, 'en');
    const byText = new Map(segs.map((s) => [s.text, s]));

    expect(segs.some((s) => s.text.includes('title: Demo Script'))).toBe(false);
    expect(segs.some((s) => s.text === '---')).toBe(false);

    for (const h of [
      'Presentation Title',
      'Opening Hook',
      'Main Story',
      'Section 1: Core Idea',
      '第1章：導入',
      'パート1：概要',
    ]) {
      expect(byText.get(h)?.kind).toBe('heading');
      expect(byText.get(h)?.speakable).toBe(false);
    }

    for (const c of [
      '[Pause and smile]',
      '(Show opening slide)',
      'Tip: Slow down on the first sentence.',
      'Slide: Architecture Overview',
      '【ここで画面を見せる】',
      '（間を置く）',
      '提示：停頓兩秒看鏡頭',
    ]) {
      expect(byText.get(c)?.kind).toBe('cue');
      expect(byText.get(c)?.speakable).toBe(false);
    }

    expect(byText.get('[pause] Today we explore local voice workflows.')?.matchText).toBe(
      'Today we explore local voice workflows.',
    );
    expect(splitScriptSentences(mdScript, 'en')).toHaveLength(3);

    const outlineOnly = '# Title\n## Section A\n## Section B\n';
    const fallbackSegs = parseScriptSegments(outlineOnly, 'en');
    expect(fallbackSegs).toHaveLength(3);
    expect(fallbackSegs.every((s) => s.speakable)).toBe(true);
  });

  it('skips headings/cues during matching, jump, and re-lock', () => {
    const mixedMd = [
      '# Quarterly Briefing',
      '## Opening Hook',
      '[Pause and smile]',
      'Good morning everyone and welcome to our quarterly engineering briefing.',
      'Today we examine latency benchmarks across three regional production clusters.',
      'Our distributed workers migrated legacy queues into partitioned pools smoothly.',
      '## Section Two: Performance',
      '> Hint: Speak slowly here.',
      '[Show latency chart]',
      'Memory footprint dropped significantly after tuning garbage collection thresholds.',
      'Observability dashboards surface tail spikes proactively before customer impact occurs.',
      'Security audits confirmed strict loopback isolation across every local microservice.',
      '## Closing Takeaway',
      '[Pause for questions]',
      'Finally we share roadmap projections and invite your technical questions.',
    ].join('\n');

    const segs = parseScriptSegments(mixedMd, 'en');
    const spokenIndices = segs.filter((s) => s.speakable).map((s) => s.index);

    const matcher = new ForgivingTeleprompterMatcher(
      segs.map((s) => s.text),
      {
        language: 'en',
        speakableMask: segs.map((s) => s.speakable),
        matchTexts: segs.map((s) => s.matchText),
      },
    );

    expect(matcher.currentIndex).toBe(spokenIndices[0]);
    expect(matcher.nextIndex).toBe(spokenIndices[1]);
    expect(matcher.contextHint()).not.toContain('Opening Hook');

    const c1 = matcher.processTranscript('quarterly engineering briefing');
    expect(c1.current_index).toBe(spokenIndices[1]);
    const c2 = matcher.processTranscript(
      'latency benchmarks across three regional production clusters',
    );
    expect(c2.current_index).toBe(spokenIndices[2]);
    expect(matcher.nextIndex).toBe(spokenIndices[3]);

    const c3 = matcher.processTranscript(
      'migrated legacy queues into partitioned pools smoothly',
    );
    expect(c3.off_script).toBe(false);
    expect(c3.current_index).toBe(spokenIndices[3]);

    // Manual jump onto heading snaps to next spoken line and increments jump_epoch
    const headingIdx = segs.find((s) => s.text === 'Section Two: Performance')!.index;
    const prevEpoch = matcher.jumpEpoch;
    const jc = matcher.jump(headingIdx);
    expect(jc.current_index).toBe(spokenIndices[3]);
    expect(jc.jump_epoch).toBe(prevEpoch + 1);

    // Speaking heading text never locks onto non-speakable segment (and stays calm on a single miss)
    matcher.jump(spokenIndices[0]);
    const headingRead = matcher.processTranscript('Section Two Performance Show latency chart');
    expect(headingRead.matched_text).toBe('');
    expect(headingRead.current_index).toBe(spokenIndices[0]);
  });
});
