import { Converter } from 'opencc-js';

let s2twConverter: ((text: string) => string) | null = null;
let t2sConverter: ((text: string) => string) | null = null;

function getS2tw(): (text: string) => string {
  if (!s2twConverter) {
    s2twConverter = Converter({ from: 'cn', to: 'tw' });
  }
  return s2twConverter;
}

function getT2s(): (text: string) => string {
  if (!t2sConverter) {
    t2sConverter = Converter({ from: 'tw', to: 'cn' });
  }
  return t2sConverter;
}

/**
 * Deterministic Traditional (Taiwan standard s2tw) vs. Simplified (t2s) Chinese
 * script normalization via `opencc-js`. Leaves `en`, `ja`, and `auto` untouched.
 */
export function normalizeChineseScript(text: string, language: string): string {
  if (!text) return text;
  if (language === 'zh-Hant') {
    return getS2tw()(text);
  }
  if (language === 'zh-Hans') {
    return getT2s()(text);
  }
  return text;
}

const INLINE_TAG_RE =
  /(\[(?:blank[_\s-]*audio|silence|music|applause|laughter|noise|inaudible|sigh|cough|snort|chuckle|gasp|whispering|singing|speaking\s+foreign\s+language|foreign\s+language|end)\]|\((?:blank[_\s-]*audio|silence|music|applause|laughter|noise|inaudible|sigh|cough|whispering|singing|foreign\s+language)\)|（(?:音楽|拍手|笑い|無音|沈黙|音樂|掌聲|笑聲|靜音|沉默|音乐|笑声|静音)）|【(?:音楽|拍手|笑い|無音|音樂|字幕|音乐)】|♪+)/gi;

const BOILERPLATE_EXACT = new Set<string>([
  'thank you',
  'thank you very much',
  'thank you so much',
  'thanks',
  'thanks for watching',
  'thank you for watching',
  'thank you for watching this video',
  'thanks for listening',
  'thank you for listening',
  'please subscribe',
  'please like and subscribe',
  'like and subscribe',
  'see you next time',
  'see you in the next video',
  'bye',
  'bye bye',
  'subtitles',
  'subtitle',
  'subtitles by',
  'captions by',
  'you',
  'ご視聴ありがとうございました',
  'ご視聴ありがとうございます',
  'ご覧いただきありがとうございました',
  '最後までご視聴ありがとうございました',
  'チャンネル登録よろしくお願いします',
  'チャンネル登録お願いします',
  '字幕',
  '字幕作成',
  '提供',
  'ありがとうございました',
  'おやすみなさい',
  '謝謝觀看',
  '謝謝收看',
  '感謝觀看',
  '感謝收看',
  '謝謝大家觀看',
  '謝謝聆聽',
  '請訂閱',
  '歡迎訂閱',
  '字幕組',
  '字幕制作',
  '字幕製作',
  '谢谢观看',
  '谢谢收看',
  '感谢观看',
  '感谢收看',
  '谢谢大家观看',
  '谢谢聆听',
  '请订阅',
  '欢迎订阅',
  '字幕组',
  '中文字幕',
]);

const BOILERPLATE_PREFIX_RE =
  /^(?:subtitles?\s+by\b|captions?\s+by\b|transcribed\s+by\b|amara\.org\b|字幕[由提供制作製作組组：:]|中文字幕[由提供制作製作：:]|ご視聴ありがとう)/i;

const HAS_CONTENT_RE = /[a-zA-Z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;
const LATIN_WORD_SPAN_RE = /[a-zA-Z0-9]+(?:'[a-zA-Z0-9]+)?/g;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;
const EDGE_PUNCT_RE =
  /^[\s.,!?;:\-–—…"'“”‘’()[\]{}（）【】、。！？，；：「」『』♪]+|[\s.,!?;:\-–—…"'“”‘’()[\]{}（）【】、。！？，；：「」『』♪]+$/g;

const SENSEVOICE_TAG_RE = /<\|[^|]+\|>/g;
const INTER_CJK_SPACE_RE =
  /(?<=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])/g;

function stripEdgePunct(text: string): string {
  return text.replace(EDGE_PUNCT_RE, '').trim();
}

function detectWordRepetitionLoop(text: string): {
  found: boolean;
  startCharIndex: number | null;
  reachesEnd: boolean;
} {
  const matches: Array<{ word: string; start: number }> = [];
  const re = new RegExp(LATIN_WORD_SPAN_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    matches.push({ word: m[0].toLowerCase(), start: m.index });
  }
  const nTokens = matches.length;
  if (nTokens < 3) {
    return { found: false, startCharIndex: null, reachesEnd: false };
  }

  for (let n = 1; n <= 4; n++) {
    if (nTokens < 3 * n) continue;
    const maxStart = nTokens - 3 * n;
    for (let i = 0; i <= maxStart; i++) {
      const pattern = matches.slice(i, i + n).map((x) => x.word);
      let count = 1;
      let pos = i + n;
      while (pos + n <= nTokens) {
        let same = true;
        for (let j = 0; j < n; j++) {
          if (matches[pos + j].word !== pattern[j]) {
            same = false;
            break;
          }
        }
        if (!same) break;
        count++;
        pos += n;
      }
      if (count >= 3) {
        const rem = nTokens - pos;
        let truncatedTail = false;
        if (rem > 0 && rem < n) {
          truncatedTail = true;
          for (let j = 0; j < rem; j++) {
            if (matches[pos + j].word !== pattern[j]) {
              truncatedTail = false;
              break;
            }
          }
        }
        const loopEndTok = truncatedTail ? nTokens : pos;
        const reachesEnd = loopEndTok >= nTokens;
        const loopLen = loopEndTok - i;
        if (reachesEnd || loopLen >= 4 || n >= 2 || i === 0) {
          return { found: true, startCharIndex: matches[i].start, reachesEnd };
        }
      }
    }
  }
  return { found: false, startCharIndex: null, reachesEnd: false };
}

function detectCjkRepetitionLoop(text: string): { found: boolean; result: string } {
  const cjkPositions: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (CJK_CHAR_RE.test(text[i])) {
      cjkPositions.push(i);
    }
  }
  const total = cjkPositions.length;
  if (total < 3) {
    return { found: false, result: text };
  }

  const chars = cjkPositions.map((idx) => text[idx]).join('');
  for (let n = 1; n <= 6; n++) {
    if (total < 3 * n) continue;
    for (let i = 0; i <= total - 3 * n; i++) {
      const pattern = chars.slice(i, i + n);
      let count = 1;
      let pos = i + n;
      while (pos + n <= total && chars.slice(pos, pos + n) === pattern) {
        count++;
        pos += n;
      }
      if (count >= 3) {
        const rem = total - pos;
        const truncatedTail = rem > 0 && rem < n && chars.slice(pos) === pattern.slice(0, rem);
        const loopEnd = truncatedTail ? total : pos;
        const loopLen = loopEnd - i;
        if (i === 0 || loopLen >= total * 0.55) {
          return { found: true, result: '' };
        }
        if (loopEnd === total) {
          const trimmed = text
            .slice(0, cjkPositions[i])
            .replace(/[\s,;:、，；：\-–—]+$/, '');
          return { found: true, result: trimmed.trim() };
        }
        if (loopLen >= 6) {
          return { found: true, result: '' };
        }
      }
    }
  }
  return { found: false, result: text };
}

/**
 * Removes empty/punctuation-only text, EN/JA/ZH silence boilerplate, and n-gram repetition loops.
 * Direct port of `VoiceNoteTaker/src/voicenotetaker/audio/live.py:filter_whisper_hallucinations()`.
 */
export function filterWhisperHallucinations(text: string): string {
  if (!text) return '';

  let cleaned = text.replace(INLINE_TAG_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (!HAS_CONTENT_RE.test(cleaned)) return '';

  const core = stripEdgePunct(cleaned).toLowerCase();
  if (!core || BOILERPLATE_EXACT.has(core) || BOILERPLATE_PREFIX_RE.test(core)) {
    return '';
  }

  const wordLoop = detectWordRepetitionLoop(cleaned);
  if (wordLoop.found && wordLoop.startCharIndex !== null) {
    if (wordLoop.startCharIndex === 0) return '';
    if (!wordLoop.reachesEnd) return '';
    const prefix = cleaned
      .slice(0, wordLoop.startCharIndex)
      .replace(/[\s,;:\-–—、，；：]+$/, '');
    const prefixWords = prefix.match(LATIN_WORD_SPAN_RE) ?? [];
    const totalWords = cleaned.match(LATIN_WORD_SPAN_RE) ?? [];
    if (prefixWords.length < 3 || prefixWords.length < totalWords.length * 0.4) {
      return '';
    }
    cleaned = prefix.trim();
    if (!cleaned || !HAS_CONTENT_RE.test(cleaned)) return '';
    const prefixCore = stripEdgePunct(cleaned).toLowerCase();
    if (BOILERPLATE_EXACT.has(prefixCore) || BOILERPLATE_PREFIX_RE.test(prefixCore)) {
      return '';
    }
  }

  const cjkLoop = detectCjkRepetitionLoop(cleaned);
  if (cjkLoop.found) {
    cleaned = cjkLoop.result.trim();
    if (!cleaned || !HAS_CONTENT_RE.test(cleaned)) return '';
    const cjkCore = stripEdgePunct(cleaned).toLowerCase();
    if (BOILERPLATE_EXACT.has(cjkCore) || BOILERPLATE_PREFIX_RE.test(cjkCore)) {
      return '';
    }
  }

  return cleaned;
}

/**
 * Cleans SenseVoice rich-transcription output for live display and teleprompter matching.
 * Direct port of `VoiceNoteTaker/src/voicenotetaker/audio/live.py:clean_sensevoice_output()`.
 */
export function cleanSenseVoiceOutput(text: string, language = 'auto'): string {
  if (!text) return '';
  let cleaned = text.replace(SENSEVOICE_TAG_RE, '');
  cleaned = cleaned.replace(INTER_CJK_SPACE_RE, '');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const normalized = normalizeChineseScript(cleaned, language);
  return filterWhisperHallucinations(normalized);
}
