import { describe, expect, it } from 'vitest';
import { detectQueryLanguage, verifyCitations } from '../ai/citationVerifier';

describe('citationVerifier', () => {
  const notes = [
    { id: '2026-12-30-q4-review', title: 'Q4 Review', date: '2026-12-30T10:00:00Z' },
    { id: '2026-12-28-launch-plan', title: 'Launch Plan', date: '2026-12-28T09:00:00Z' },
  ];

  it('keeps verified citations and strips hallucinated ones', () => {
    const answer =
      'Revenue grew 20% [Q4 Review, 2026-12-30]. ' +
      'We fabricated nothing [Fake Note, 2026-01-01]. ' +
      'Launch is next Monday [launch plan, 2026-12-28] and repeated [Q4 Review, 2026-12-30].';

    const result = verifyCitations(answer, notes);
    expect(result.text).toContain('[Q4 Review, 2026-12-30]');
    expect(result.text).toContain('[Launch Plan, 2026-12-28]');
    expect(result.text).not.toContain('Fake Note');
    expect(result.citations).toHaveLength(2);
    expect(result.citations.map((c) => c.note_id)).toEqual([
      '2026-12-30-q4-review',
      '2026-12-28-launch-plan',
    ]);
  });

  it('detects query language across EN, JA, zh-Hant, and zh-Hans', () => {
    expect(detectQueryLanguage('What did we decide about latency?')).toBe('en');
    expect(detectQueryLanguage('音声認識の性能はどうですか？')).toBe('ja');
    expect(detectQueryLanguage('我們關於架構的結論是什麼？')).toBe('zh-Hant');
    expect(detectQueryLanguage('我们关于架构的结论是什么？')).toBe('zh-Hans');
  });
});
