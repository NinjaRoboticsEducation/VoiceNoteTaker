import { describe, expect, it } from 'vitest';
import {
  cleanSenseVoiceOutput,
  filterWhisperHallucinations,
  normalizeChineseScript,
} from '../stt/sensevoiceCleaner';

describe('sensevoiceCleaner', () => {
  it('strips SenseVoice rich transcription tags and collapses inter-CJK spaces', () => {
    expect(cleanSenseVoiceOutput('<|ja|><|NEUTRAL|><|withitn|>今日 は 音声 認識 を 紹介します。', 'ja')).toBe(
      '今日は音声認識を紹介します。',
    );
    expect(
      cleanSenseVoiceOutput('<|en|><|HAPPY|><|withitn|> Hello   world from VoiceNoteTaker. ', 'en'),
    ).toBe('Hello world from VoiceNoteTaker.');
  });

  it('normalizes Chinese scripts via opencc-js', () => {
    const simplified = '软件工程与语音识别系统';
    const hant = normalizeChineseScript(simplified, 'zh-Hant');
    expect(hant).toContain('軟件');
    expect(hant).toContain('語音');
    expect(hant).toContain('識別');

    const backToHans = normalizeChineseScript(hant, 'zh-Hans');
    expect(backToHans).toContain('软件');
    expect(backToHans).toContain('语音');

    expect(normalizeChineseScript('Hello world', 'en')).toBe('Hello world');
    expect(normalizeChineseScript('今日は晴れです', 'ja')).toBe('今日は晴れです');
  });

  it('filters silence boilerplate and repetition loops', () => {
    expect(filterWhisperHallucinations('')).toBe('');
    expect(filterWhisperHallucinations('... ! ?')).toBe('');
    expect(filterWhisperHallucinations('[BLANK_AUDIO]')).toBe('');
    expect(filterWhisperHallucinations('Thanks for watching!')).toBe('');
    expect(filterWhisperHallucinations('ご視聴ありがとうございました。')).toBe('');
    expect(filterWhisperHallucinations('謝謝觀看')).toBe('');
    expect(filterWhisperHallucinations('谢谢观看')).toBe('');

    expect(filterWhisperHallucinations('you can you can you can you')).toBe('');
    expect(
      filterWhisperHallucinations('Welcome everyone to the demo you can you can you can'),
    ).toBe('Welcome everyone to the demo');

    expect(filterWhisperHallucinations('啊啊啊啊啊啊')).toBe('');
    expect(filterWhisperHallucinations('今日はいい天気ですね。これはテストです。')).toBe(
      '今日はいい天気ですね。これはテストです。',
    );
  });
});
