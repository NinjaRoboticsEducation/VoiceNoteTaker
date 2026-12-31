import type {
  SegmentKind,
  TeleprompterCue,
  TeleprompterSegment,
  TrackingMode,
  TrackingState,
} from '../types/extension';
import { normalizeChineseScript } from '../stt/sensevoiceCleaner';

export const VALID_TRACKING_MODES: ReadonlySet<TrackingMode> = new Set([
  'presentation',
  'strict_lock',
]);

const YAML_FRONTMATTER_RE = /^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/;
const HR_LINE_RE = /^(?:---|\*\*\*|___)\s*$/;
const MD_HEADING_RE = /^#{1,6}\s+(.+)$/;
const BOLD_ONLY_RE = /^(?:\*\*([^*\r\n]+?)\*\*|__([^_\r\n]+?)__)$/;
const WHOLE_LINE_CUE_RE =
  /^(?:\[[^[\]\r\n]+\]|\([^()\r\n]+\)|【[^【】\r\n]+】|（[^（）\r\n]+）)$/;
const CUE_PREFIX_RE =
  /^(?:(?:cue|hint|tip|note|visual|slide|b-?roll|stage\s+direction|tone|delivery|pacing)\s*[:：]|(?:提示|備註|备注|演出|ヒント|メモ|スライド)\s*[:：])/i;
const STRUCTURAL_LABEL_RE =
  /^(?:(?:section|part|slide|chapter|act|scene)\s+[0-9]+(?:\.[0-9]+)?\s*[:：\-–—・]|第\s*[0-9０-９一二三四五六七八九十百]+\s*[章節节段幕回部編编]\s*[:：\-–—・]|(?:パート|スライド)\s*[0-9０-９一二三四五六七八九十]+\s*[:：\-–—・])/i;
const INLINE_CUE_RE =
  /\[[^[\]\r\n]{1,60}\]|【[^【】\r\n]{1,60}】|\([^()\r\n]{1,40}\)|（[^（）\r\n]{1,40}）/g;
const INLINE_BOLD_STAR_RE = /\*\*([^*\r\n]+?)\*\*/g;
const INLINE_BOLD_UNDER_RE = /__([^_\r\n]+?)__/g;
const LIST_PREFIX_RE = /^(?:[-*+]|\d+\.)\s+/;

const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]/;
const STREAM_TOKEN_RE =
  /[a-z0-9]+(?:'[a-z0-9]+)?|[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]/g;
const HAS_STREAM_TOKEN_RE =
  /[a-z0-9]+(?:'[a-z0-9]+)?|[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]/;
const SENTENCE_TERMINATOR_FOLLOWED_RE = /[.!?。！？].+\S/;

const EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'for', 'with',
  'as', 'at', 'by', 'from', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'can', 'could',
  'should', 'may', 'might', 'this', 'that', 'these', 'those', 'it', 'its',
  'we', 'our', 'you', 'your', 'i', 'my', 'they', 'their', 'he', 'she', 'so',
  'just', 'really', 'very', 'um', 'uh', 'er', 'ah', 'like', 'okay', 'ok',
  'yeah', 'well', 'right',
]);

const JA_PARTICLE_CHARS = new Set([
  'の', 'て', 'に', 'は', 'を', 'が', 'と', 'で', 'も', 'し', 'た', 'す',
  'る', 'ま', 'い', 'か', 'な', 'よ', 'ね', 'え', 'あ', 'う', 'お',
]);

// Longest-first so compound fillers strip cleanly before shorter substrings.
const JA_FILLER_SUBSTRINGS: readonly string[] = [
  'しています',
  'している',
  'と思います',
  'でした',
  'ません',
  'えーと',
  'ええと',
  'あのー',
  'ですね',
  'という',
  'あの',
  'ます',
  'です',
  'して',
  'した',
];

const ZH_PARTICLE_CHARS = new Set([
  '的', '了', '是', '在', '我', '有', '和', '就', '不', '人', '都', '一',
  '這', '这', '那', '個', '个', '們', '们', '也', '很', '呢', '吧', '啊',
  '嗯', '哦', '噢', '額', '额', '呃',
]);

const ALL_PARTICLE_CHARS = new Set([...JA_PARTICLE_CHARS, ...ZH_PARTICLE_CHARS]);
const STOPWORDS_AND_PARTICLES = new Set([...EN_STOPWORDS, ...ALL_PARTICLE_CHARS]);
const SHORT_FILLER_TOKENS = new Set([
  ...STOPWORDS_AND_PARTICLES,
  'yes',
  'eh',
  'hm',
  'hmm',
  'uhh',
  'umm',
]);
const SENT_END_RE = /([.!?。！？]+)(["”’')）」』】]*)/g;

/**
 * Pure TypeScript Ratcliff/Obershelp similarity ratio matching Python's difflib.SequenceMatcher.ratio().
 */
function sequenceRatio<T>(a: ArrayLike<T>, b: ArrayLike<T>): number {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return 1.0;
  if (n === 0 || m === 0) return 0.0;

  let matches = 0;
  const queue: Array<[number, number, number, number]> = [[0, n, 0, m]];

  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    let bestI = alo;
    let bestJ = blo;
    let bestSize = 0;

    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const newJ2len = new Map<number, number>();
      const elem = a[i];
      for (let j = blo; j < bhi; j++) {
        if (b[j] === elem) {
          const k = (j2len.get(j - 1) ?? 0) + 1;
          newJ2len.set(j, k);
          if (k > bestSize) {
            bestI = i - k + 1;
            bestJ = j - k + 1;
            bestSize = k;
          }
        }
      }
      j2len = newJ2len;
    }

    if (bestSize > 0) {
      matches += bestSize;
      if (alo < bestI && blo < bestJ) {
        queue.push([alo, bestI, blo, bestJ]);
      }
      if (bestI + bestSize < ahi && bestJ + bestSize < bhi) {
        queue.push([bestI + bestSize, ahi, bestJ + bestSize, bhi]);
      }
    }
  }

  return (2.0 * matches) / (n + m);
}

function stripWrappingBold(text: string): string {
  const trimmed = text.trim();
  const m = BOLD_ONLY_RE.exec(trimmed);
  if (m) {
    return (m[1] || m[2] || trimmed).trim();
  }
  return trimmed;
}

function stripInlineBold(text: string): string {
  return text.replace(INLINE_BOLD_STAR_RE, '$1').replace(INLINE_BOLD_UNDER_RE, '$1');
}

function stripInlineCues(text: string): string {
  return text
    .replace(INLINE_CUE_RE, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/\s+([,.!?;:。！？、；：])/g, '$1');
}

function isCjkChar(tok: string): boolean {
  return tok.length === 1 && CJK_CHAR_RE.test(tok);
}

function isStopwordOrParticle(tok: string): boolean {
  return STOPWORDS_AND_PARTICLES.has(tok);
}

function normalizeForMatch(text: string, language: string): string {
  let norm = (text || '').normalize('NFKC');
  if (language === 'zh-Hant' || language === 'zh-Hans') {
    norm = normalizeChineseScript(norm, language);
  }
  return norm.toLowerCase().trim();
}

function extractStreamTokens(text: string, language: string): string[] {
  const norm = normalizeForMatch(text, language);
  if (!norm) return [];
  const matches = norm.match(STREAM_TOKEN_RE);
  return matches ? matches : [];
}

function stripJaFillers(text: string): string {
  let cleaned = text;
  for (const filler of JA_FILLER_SUBSTRINGS) {
    if (cleaned.includes(filler)) {
      cleaned = cleaned.split(filler).join(' ');
    }
  }
  return cleaned;
}

function extractCjkBigrams(tokens: string[]): Set<string> {
  const bigrams = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    if (isCjkChar(a) && isCjkChar(b)) {
      bigrams.add(a + b);
    }
  }
  return bigrams;
}

function extractDistinctiveCjkBigrams(tokens: string[], stripJa = true): Set<string> {
  let cjkSeq = tokens.filter(isCjkChar).join('');
  if (!cjkSeq) return new Set();
  if (stripJa) {
    cjkSeq = stripJaFillers(cjkSeq);
  }
  const bigrams = new Set<string>();
  for (const seg of cjkSeq.split(/\s+/)) {
    for (let i = 0; i < seg.length - 1; i++) {
      const a = seg[i];
      const b = seg[i + 1];
      if (ALL_PARTICLE_CHARS.has(a) && ALL_PARTICLE_CHARS.has(b)) {
        continue;
      }
      bigrams.add(a + b);
    }
  }
  return bigrams;
}

function distinctiveCjkChars(tokens: string[], stripJa = true): string[] {
  let cjkSeq = tokens.filter(isCjkChar).join('');
  if (!cjkSeq) return [];
  if (stripJa) {
    cjkSeq = stripJaFillers(cjkSeq);
  }
  const out: string[] = [];
  for (const ch of cjkSeq) {
    if (ch !== ' ' && !ALL_PARTICLE_CHARS.has(ch)) {
      out.push(ch);
    }
  }
  return out;
}

function mergeOverlappingTokens(prevTokens: string[], newTokens: string[]): string[] {
  if (prevTokens.length === 0) return [...newTokens];
  if (newTokens.length === 0) return [...prevTokens];
  const maxOv = Math.min(prevTokens.length, newTokens.length);
  for (let k = maxOv; k > 0; k--) {
    let matched = true;
    for (let i = 0; i < k; i++) {
      if (prevTokens[prevTokens.length - k + i] !== newTokens[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return [...prevTokens, ...newTokens.slice(k)];
    }
  }
  return [...prevTokens, ...newTokens];
}

function round3(val: number): number {
  return Math.round(val * 1000) / 1000;
}

function splitSentencesPreservingText(proseLine: string): string[] {
  // Split prose on sentence-ending punctuation while keeping closing quotes/ellipses attached.
  const parts: string[] = [];
  let start = 0;
  const length = proseLine.length;
  SENT_END_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SENT_END_RE.exec(proseLine)) !== null) {
    const punct = match[1];
    const end = match.index + match[0].length;
    const isCjkEnd = /[。！？]/.test(punct);
    const hasWsOrEof = end >= length || /\s/.test(proseLine[end]);
    if (!isCjkEnd && !hasWsOrEof) {
      continue;
    }
    const chunk = proseLine.slice(start, end).trim();
    if (chunk) parts.push(chunk);
    start = end;
  }
  const tail = proseLine.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Classifies a Markdown/plain script into spoken, heading, and cue segments.
 * Headings and presentation cues are preserved for visual display with `speakable: false`.
 * Inline cues (e.g. `[pause]`) are stripped only from `matchText`.
 */
export function parseScriptSegments(text: string, _language = 'en'): TeleprompterSegment[] {
  if (!text || !text.trim()) return [];

  const body = text.replace(YAML_FRONTMATTER_RE, '').trim();
  if (!body) return [];

  const rawSegments: Array<[string, SegmentKind, boolean, string | null]> = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || HR_LINE_RE.test(line)) continue;

    // 1. Markdown headings (# .. ######)
    const mdHeading = MD_HEADING_RE.exec(line);
    if (mdHeading) {
      const headingText = stripInlineBold(stripWrappingBold(mdHeading[1].trim()));
      if (headingText) {
        rawSegments.push([headingText, 'heading', false, null]);
      }
      continue;
    }

    // 2. Markdown blockquote director notes (> ...)
    if (line.startsWith('>')) {
      const noteText = line.replace(/^>\s*/, '').trim();
      if (noteText) {
        rawSegments.push([noteText, 'cue', false, null]);
      }
      continue;
    }

    // 3. Whole-line bracket / parenthesis cues
    if (WHOLE_LINE_CUE_RE.test(line)) {
      rawSegments.push([line, 'cue', false, null]);
      continue;
    }

    // 4. Explicit cue-prefix lines
    if (CUE_PREFIX_RE.test(line)) {
      rawSegments.push([line, 'cue', false, null]);
      continue;
    }

    // 5. Standalone bold-only titles (**Title**, __Title__)
    const boldMatch = BOLD_ONLY_RE.exec(line);
    if (boldMatch) {
      const titleText = (boldMatch[1] || boldMatch[2] || '').trim();
      if (titleText) {
        rawSegments.push([titleText, 'heading', false, null]);
      }
      continue;
    }

    // 6. Short structural section labels (e.g. Section 1: Intro, 第1章：導入)
    const strippedBullet = line.replace(LIST_PREFIX_RE, '').trim();
    if (
      strippedBullet.length <= 60 &&
      STRUCTURAL_LABEL_RE.test(strippedBullet) &&
      !SENTENCE_TERMINATOR_FOLLOWED_RE.test(strippedBullet)
    ) {
      rawSegments.push([stripInlineBold(strippedBullet), 'heading', false, null]);
      continue;
    }

    // 7. Spoken prose lines
    const proseLine = stripInlineBold(strippedBullet);
    if (!proseLine) continue;
    const parts = splitSentencesPreservingText(proseLine);
    for (const sent of parts) {
      if (WHOLE_LINE_CUE_RE.test(sent) || CUE_PREFIX_RE.test(sent)) {
        rawSegments.push([sent, 'cue', false, null]);
        continue;
      }
      const strippedForMatch = stripInlineCues(sent);
      if (!strippedForMatch || !HAS_STREAM_TOKEN_RE.test(strippedForMatch.toLowerCase())) {
        rawSegments.push([sent, 'cue', false, null]);
        continue;
      }
      const matchText = strippedForMatch !== sent ? strippedForMatch : null;
      rawSegments.push([sent, 'spoken', true, matchText]);
    }
  }

  if (rawSegments.length === 0) return [];

  const hasSpeakable = rawSegments.some(([, , sp]) => sp);
  return rawSegments.map(([segText, kind, speakable, matchText], index) => ({
    index,
    text: segText,
    kind,
    speakable: hasSpeakable ? speakable : true,
    matchText,
  }));
}

export function splitScriptSentences(text: string, language = 'en'): string[] {
  return parseScriptSegments(text, language)
    .filter((seg) => seg.speakable)
    .map((seg) => seg.text);
}

interface SpanEval {
  score: number;
  matchedContentWords: number;
  queryContentWords: number;
  matchedCjkChars: number;
  matchedDistCjkChars: number;
  matchedCjkBigrams: number;
  matchedDistCjkBigrams: number;
  isCjk: boolean;
}

export interface ForgivingMatcherOptions {
  language?: string;
  currentIndex?: number;
  lookaheadWindow?: number;
  lookbehindWindow?: number;
  advanceTailRatio?: number;
  rollingBufferSize?: number;
  rollingWindowSeconds?: number;
  backwardCooldownSeconds?: number;
  trackingMode?: TrackingMode;
  speakableMask?: boolean[];
  matchTexts?: Array<string | null>;
  /** Optional monotonic clock in seconds (defaults to performance.now() / 1000). */
  nowSeconds?: () => number;
}

/**
 * Bidirectional sliding-window multilingual teleprompter matcher (EN, JA, zh-Hant, zh-Hans)
 * with full parity to desktop VoiceNoteTaker `teleprompter/matcher.py`, plus read-only interim hints.
 */
export class ForgivingTeleprompterMatcher {
  readonly sentences: string[];
  readonly language: string;
  readonly lookaheadWindow: number;
  readonly lookbehindWindow: number;
  readonly advanceTailRatio: number;

  trackingMode: TrackingMode;
  trackingState: TrackingState = 'tracking';
  currentIndex: number;
  jumpEpoch = 0;

  private readonly speakableMask: boolean[];
  private readonly speakableIndices: number[];
  private readonly posInSpeakable: Map<number, number>;

  private readonly streamTokens: string[] = [];
  private readonly streamSentIdx: number[] = [];
  private readonly sentRanges: Array<[number, number]> = [];
  private readonly sentTokens: string[][] = [];

  private readonly idf = new Map<string, number>();
  private readonly sentContentCount: number[] = [];
  private readonly sentCjkLen: number[] = [];
  private readonly sentDistCjkLen: number[] = [];
  private readonly sentDistBigramsLen: number[] = [];
  private readonly sentLastDistPos: Array<number | null> = [];
  private readonly stripJaFillersEnabled: boolean;

  private tokenCursorValue: number;
  private readonly rollingBufferSize: number;
  private readonly rollingWindowSeconds: number;
  private readonly backwardCooldownSeconds: number;
  private readonly nowSeconds: () => number;
  private recentEntries: Array<{ ts: number; tokens: string[] }> = [];
  private recentTokens: string[] = [];
  private consecutiveMisses = 0;
  private finalStep = 0;
  private lastAdvanceTs = 0;
  private lastAdvancedFromIdx: number | null = null;
  private nextHitStreak = 0;
  private lastNextHitStep = -10;
  private pendingCandidate: [number, number, number] | null = null;
  private pendingNearby: [number, number, number, Set<string>] | null = null;

  constructor(sentences: string[], options: ForgivingMatcherOptions = {}) {
    this.sentences = [...sentences];
    this.language = options.language ?? 'en';
    this.lookaheadWindow = Math.max(1, options.lookaheadWindow ?? 3);
    this.lookbehindWindow = Math.max(0, options.lookbehindWindow ?? 2);
    this.advanceTailRatio = Math.max(0.5, Math.min(1.0, options.advanceTailRatio ?? 0.88));
    this.trackingMode =
      options.trackingMode && VALID_TRACKING_MODES.has(options.trackingMode)
        ? options.trackingMode
        : 'presentation';

    let mask: boolean[];
    if (options.speakableMask && options.speakableMask.length === this.sentences.length) {
      mask = options.speakableMask.map(Boolean);
    } else {
      mask = this.sentences.map(() => true);
    }
    if (this.sentences.length > 0 && !mask.some(Boolean)) {
      mask = this.sentences.map(() => true);
    }
    this.speakableMask = mask;
    this.speakableIndices = [];
    this.posInSpeakable = new Map();
    for (let i = 0; i < mask.length; i++) {
      if (mask[i]) {
        this.posInSpeakable.set(i, this.speakableIndices.length);
        this.speakableIndices.push(i);
      }
    }

    const effectiveMatchTexts =
      options.matchTexts && options.matchTexts.length === this.sentences.length
        ? [...options.matchTexts]
        : this.sentences.map(() => null);

    const clampedStart = Math.max(
      0,
      Math.min(options.currentIndex ?? 0, Math.max(0, this.sentences.length - 1)),
    );
    this.currentIndex = this.snapToSpeakable(clampedStart);

    for (let idx = 0; idx < this.sentences.length; idx++) {
      if (!this.speakableMask[idx]) {
        const pos = this.streamTokens.length;
        this.sentRanges.push([pos, pos]);
        this.sentTokens.push([]);
        continue;
      }
      const sourceForTokens = effectiveMatchTexts[idx] ?? this.sentences[idx] ?? '';
      const tokens = extractStreamTokens(sourceForTokens, this.language);
      const start = this.streamTokens.length;
      for (const tok of tokens) {
        this.streamTokens.push(tok);
        this.streamSentIdx.push(idx);
      }
      const end = this.streamTokens.length;
      this.sentRanges.push([start, end]);
      this.sentTokens.push(tokens);
    }

    // Per-script IDF weights over speakable sentence frequencies
    const nSents = Math.max(1, this.speakableIndices.length);
    const df = new Map<string, number>();
    for (const idx of this.speakableIndices) {
      for (const tok of new Set(this.sentTokens[idx])) {
        df.set(tok, (df.get(tok) ?? 0) + 1);
      }
    }
    for (const [tok, freq] of df.entries()) {
      let weight = Math.log((nSents + 1.0) / (freq + 1.0)) + 1.0;
      if (isStopwordOrParticle(tok)) {
        weight *= 0.2;
      }
      this.idf.set(tok, Math.max(0.15, weight));
    }

    this.stripJaFillersEnabled =
      this.language === 'ja' ||
      this.streamTokens.some((t) => t >= '\u3040' && t <= '\u30ff');

    for (let idx = 0; idx < this.sentTokens.length; idx++) {
      const tokens = this.sentTokens[idx];
      this.sentContentCount.push(
        tokens.filter((t) => !isCjkChar(t) && !isStopwordOrParticle(t)).length,
      );
      this.sentCjkLen.push(tokens.filter(isCjkChar).length);
      this.sentDistCjkLen.push(
        distinctiveCjkChars(tokens, this.stripJaFillersEnabled).length,
      );
      this.sentDistBigramsLen.push(
        extractDistinctiveCjkBigrams(tokens, this.stripJaFillersEnabled).size,
      );
      const sStart = this.sentRanges[idx][0];
      let lastDist: number | null = null;
      for (let offset = 0; offset < tokens.length; offset++) {
        if (!isStopwordOrParticle(tokens[offset])) {
          lastDist = sStart + offset;
        }
      }
      this.sentLastDistPos.push(lastDist);
    }

    this.tokenCursorValue = this.sentRanges.length > 0 ? this.sentRanges[this.currentIndex][0] : 0;
    this.rollingBufferSize = Math.max(4, options.rollingBufferSize ?? 28);
    this.rollingWindowSeconds = Math.max(0.5, options.rollingWindowSeconds ?? 3.0);
    this.backwardCooldownSeconds = Math.max(0, options.backwardCooldownSeconds ?? 2.2);
    this.nowSeconds = options.nowSeconds ?? (() => performance.now() / 1000);
  }

  get nextIndex(): number {
    if (this.sentences.length === 0) return 0;
    return this.nextSpeakableAfter(this.currentIndex);
  }

  get tokenCursor(): number {
    return this.tokenCursorValue;
  }

  get isCurrentOffScript(): boolean {
    return this.trackingState !== 'tracking';
  }

  private snapToSpeakable(index: number): number {
    if (this.sentences.length === 0) return 0;
    if (this.speakableIndices.length === 0) {
      return Math.max(0, Math.min(index, this.sentences.length - 1));
    }
    for (const spIdx of this.speakableIndices) {
      if (spIdx >= index) return spIdx;
    }
    return this.speakableIndices[this.speakableIndices.length - 1];
  }

  private nextSpeakableAfter(index: number): number {
    if (this.speakableIndices.length === 0) {
      return Math.max(0, Math.min(index, Math.max(0, this.sentences.length - 1)));
    }
    const rank = this.posInSpeakable.get(index);
    if (rank !== undefined) {
      if (rank + 1 < this.speakableIndices.length) {
        return this.speakableIndices[rank + 1];
      }
      return index;
    }
    for (const spIdx of this.speakableIndices) {
      if (spIdx > index) return spIdx;
    }
    return this.speakableIndices[this.speakableIndices.length - 1];
  }

  private prevSpeakableBefore(index: number): number {
    if (this.speakableIndices.length === 0) {
      return Math.max(0, Math.min(index, Math.max(0, this.sentences.length - 1)));
    }
    const rank = this.posInSpeakable.get(index);
    if (rank !== undefined) {
      if (rank > 0) return this.speakableIndices[rank - 1];
      return index;
    }
    for (let i = this.speakableIndices.length - 1; i >= 0; i--) {
      if (this.speakableIndices[i] < index) return this.speakableIndices[i];
    }
    return this.speakableIndices[0];
  }

  private computeSentenceProgress(
    sentIdx: number,
    cursorPos: number,
  ): [number, number | null] {
    if (
      this.sentences.length === 0 ||
      sentIdx < 0 ||
      sentIdx >= this.sentRanges.length
    ) {
      return [0.0, null];
    }
    const [sStart, sEnd] = this.sentRanges[sentIdx];
    const sentLen = sEnd - sStart;
    if (sentLen <= 0) return [0.0, null];
    const clamped = Math.max(sStart, Math.min(sEnd, cursorPos));
    const progress = round3((clamped - sStart) / sentLen);
    const relIdx =
      clamped > sStart ? Math.max(0, Math.min(sentLen - 1, clamped - sStart - 1)) : 0;
    return [progress, relIdx];
  }

  private appendRecentTokens(tokens: string[], nowSec: number): void {
    const cutoff = nowSec - this.rollingWindowSeconds;
    while (this.recentEntries.length > 0 && this.recentEntries[0].ts < cutoff) {
      this.recentEntries.shift();
    }
    this.recentEntries.push({ ts: nowSec, tokens: [...tokens] });
    let merged: string[] = [];
    for (const entry of this.recentEntries) {
      merged = mergeOverlappingTokens(merged, entry.tokens);
    }
    this.recentTokens = merged.slice(-this.rollingBufferSize);
  }

  private clearRecentTokens(): void {
    this.recentEntries = [];
    this.recentTokens = [];
  }

  private resetNextHitStreak(): void {
    this.nextHitStreak = 0;
    this.lastNextHitStep = -10;
  }

  private recordForwardAdvance(
    oldIdx: number,
    newIdx: number,
    nowSec: number,
    chunkTokens: string[],
  ): void {
    if (newIdx <= oldIdx) return;
    this.lastAdvanceTs = nowSec;
    this.lastAdvancedFromIdx = oldIdx;
    this.resetNextHitStreak();
    const newTokSet =
      newIdx >= 0 && newIdx < this.sentTokens.length
        ? new Set(this.sentTokens[newIdx])
        : new Set<string>();
    this.clearRecentTokens();
    if (chunkTokens.length > 0 && newTokSet.size > 0) {
      const firstNewPos = chunkTokens.findIndex((tok) => newTokSet.has(tok));
      if (firstNewPos >= 0) {
        const kept = chunkTokens.slice(firstNewPos);
        if (kept.length > 0) {
          this.appendRecentTokens(kept, nowSec);
        }
      }
    }
  }

  private isInBackwardCooldown(nowSec: number): boolean {
    return (
      this.lastAdvancedFromIdx !== null &&
      nowSec - this.lastAdvanceTs < this.backwardCooldownSeconds
    );
  }

  private isShortFillerOnly(tokens: string[]): boolean {
    return tokens.length <= 2 && tokens.every((t) => SHORT_FILLER_TOKENS.has(t));
  }

  private matchedSpanTokens(
    queryTokens: string[],
    spanStart: number,
    spanEnd: number,
  ): Set<string> {
    const matched = new Set<string>();
    const qSet = new Set(queryTokens);
    const lo = Math.max(0, spanStart);
    const hi = Math.min(this.streamTokens.length, spanEnd);
    for (let pos = lo; pos < hi; pos++) {
      const st = this.streamTokens[pos];
      if (qSet.has(st)) {
        matched.add(st);
      } else if (st.length >= 4 && !isStopwordOrParticle(st)) {
        for (const qt of qSet) {
          if (qt.length >= 4 && this.tokensMatch(qt, st)) {
            matched.add(st);
            break;
          }
        }
      }
    }
    return matched;
  }

  private spanDistinctiveInfo(
    queryTokens: string[],
    sentIdx: number,
    spanStart?: number,
    spanEnd?: number,
  ): [Set<string>, Set<string>, number, number] {
    if (sentIdx < 0 || sentIdx >= this.sentRanges.length) {
      return [new Set(), new Set(), 1.0, 0.0];
    }
    const [sStart, sEnd] = this.sentRanges[sentIdx];
    const sentLen = sEnd - sStart;
    if (sentLen <= 0 || queryTokens.length === 0) {
      return [new Set(), new Set(), 1.0, 0.0];
    }
    const lo = spanStart === undefined ? sStart : Math.max(sStart, spanStart);
    const hi = spanEnd === undefined ? sEnd : Math.min(sEnd, spanEnd);
    if (hi <= lo) {
      return [new Set(), new Set(), 1.0, 0.0];
    }

    const stripJa =
      this.stripJaFillersEnabled ||
      queryTokens.some((t) => t >= '\u3040' && t <= '\u30ff');
    const nextDistCjkSet = stripJa
      ? new Set(distinctiveCjkChars(this.sentTokens[sentIdx], true))
      : new Set<string>();
    const qSet = new Set(queryTokens);
    const distEn = new Set<string>();
    const distCjk = new Set<string>();
    let firstPos: number | null = null;
    let lastPos: number | null = null;

    for (let pos = lo; pos < hi; pos++) {
      const st = this.streamTokens[pos];
      let matched = qSet.has(st);
      if (!matched && st.length >= 4 && !isStopwordOrParticle(st)) {
        for (const qt of qSet) {
          if (qt.length >= 4 && this.tokensMatch(qt, st)) {
            matched = true;
            break;
          }
        }
      }
      if (!matched) continue;
      if (isCjkChar(st)) {
        if (!ALL_PARTICLE_CHARS.has(st) && (!stripJa || nextDistCjkSet.has(st))) {
          distCjk.add(st);
          if (firstPos === null) firstPos = pos;
          lastPos = pos;
        }
      } else if (!isStopwordOrParticle(st)) {
        distEn.add(st);
        if (firstPos === null) firstPos = pos;
        lastPos = pos;
      }
    }

    if (firstPos === null || lastPos === null) {
      return [distEn, distCjk, 1.0, 0.0];
    }
    return [
      distEn,
      distCjk,
      (firstPos - sStart) / sentLen,
      (lastPos + 1 - sStart) / sentLen,
    ];
  }

  private hasEarlyNextGuard(
    nextIdx: number,
    distEn: Set<string>,
    distCjk: Set<string>,
    firstDistProg: number,
    isCjk: boolean,
    curSharedSet?: Set<string>,
  ): boolean {
    if (!this.isShortSentence(nextIdx) && firstDistProg > 0.55) {
      return false;
    }
    if (isCjk) {
      const nextDistLen = this.sentDistCjkLen[nextIdx];
      let req = nextDistLen <= 4 ? 2 : 4;
      req = nextDistLen > 0 ? Math.min(req, Math.max(1, nextDistLen)) : 4;
      if (distCjk.size < req) return false;
      if (curSharedSet) {
        let hasNovel = false;
        for (const ch of distCjk) {
          if (!curSharedSet.has(ch)) {
            hasNovel = true;
            break;
          }
        }
        if (!hasNovel) return false;
      }
      return true;
    }
    const nextContentLen = this.sentContentCount[nextIdx];
    let req = nextContentLen <= 2 ? 1 : 2;
    req = nextContentLen > 0 ? Math.min(req, Math.max(1, nextContentLen)) : 2;
    if (distEn.size < req) return false;
    if (curSharedSet) {
      let hasNovel = false;
      for (const tok of distEn) {
        if (!curSharedSet.has(tok)) {
          hasNovel = true;
          break;
        }
      }
      if (!hasNovel) return false;
    }
    return true;
  }

  private isTailEchoOfRecentSent(
    chunkTokens: string[],
    distEn: Set<string>,
    distCjk: Set<string>,
  ): boolean {
    const dist = new Set<string>([...distEn, ...distCjk]);
    if (dist.size === 0) return true;
    const tailTokens = new Set<string>();
    const recentIdxs = [
      this.currentIndex,
      this.prevSpeakableBefore(this.currentIndex),
    ];
    if (this.lastAdvancedFromIdx !== null) {
      recentIdxs.push(this.lastAdvancedFromIdx);
    }
    for (const idx of recentIdxs) {
      if (idx >= 0 && idx < this.sentTokens.length) {
        const toks = this.sentTokens[idx];
        for (let i = Math.max(0, toks.length - 8); i < toks.length; i++) {
          tailTokens.add(toks[i]);
        }
      }
    }
    let allInTail = true;
    for (const tok of dist) {
      if (!tailTokens.has(tok)) {
        allInTail = false;
        break;
      }
    }
    if (allInTail) return true;

    if (this.isCjkDominant(chunkTokens)) {
      const chunkStr = chunkTokens.filter(isCjkChar).join('');
      if (chunkStr.length >= 3) {
        for (const prevIdx of recentIdxs) {
          if (prevIdx >= 0 && prevIdx < this.sentTokens.length) {
            const prevTail = this.sentTokens[prevIdx].slice(-10).filter(isCjkChar).join('');
            if (prevTail.includes(chunkStr)) return true;
          }
        }
      }
    }
    return false;
  }

  private hasSingleFrameSkipEvidence(ev: SpanEval): boolean {
    if (ev.isCjk) {
      return ev.matchedDistCjkChars >= 6;
    }
    return ev.matchedContentWords >= 3;
  }

  private checkNextSentenceAdvance(
    chunkTokens: string[],
    combinedTokens: string[],
    currentProgress: number,
  ): [boolean, number, number] {
    const nextIdx = this.nextSpeakableAfter(this.currentIndex);
    if (nextIdx === this.currentIndex) {
      return [false, 0.0, this.tokenCursorValue];
    }
    const [nextStart, nextEnd] = this.sentRanges[nextIdx];
    if (nextEnd <= nextStart) {
      return [false, 0.0, this.tokenCursorValue];
    }
    const nextTokens = this.sentTokens[nextIdx];
    const [curStart, curEnd] = this.sentRanges[this.currentIndex];
    const curRemStart = Math.max(curStart, this.tokenCursorValue - 2);
    const [curRemEval] = this.findBestSpan(chunkTokens, curRemStart, curEnd, curRemStart);
    const curRemSet = new Set(this.streamTokens.slice(curRemStart, curEnd));
    const curFullSet = new Set(this.sentTokens[this.currentIndex]);

    const [nextEval, nsStart, nsEnd] = this.findBestSpan(
      chunkTokens,
      nextStart,
      nextEnd,
      nextStart,
    );
    const [bufEval, bsStart, bsEnd] = this.findBestSpan(
      combinedTokens,
      nextStart,
      nextEnd,
      nextStart,
    );
    const nextMatchedToks = this.matchedSpanTokens(chunkTokens, nextStart, nextEnd);
    const bufMatchedToks = this.matchedSpanTokens(combinedTokens, nextStart, nextEnd);

    const [chunkDistEn, chunkDistCjk, chunkFirstP] = this.spanDistinctiveInfo(
      chunkTokens,
      nextIdx,
      nsStart,
      nsEnd,
    );
    const [bufDistEn, bufDistCjk, bufFirstP] = this.spanDistinctiveInfo(
      combinedTokens,
      nextIdx,
      bsStart,
      bsEnd,
    );

    const isCjk = this.isCjkDominant(chunkTokens);
    const chunkCoverage = nextMatchedToks.size / Math.max(1, chunkTokens.length);
    const bestScore = Math.max(nextEval.score, bufEval.score);
    const bestEnd =
      nsEnd > nsStart
        ? this.trimSpanEnd(chunkTokens, nsStart, nsEnd)
        : bsEnd > bsStart
          ? this.trimSpanEnd(combinedTokens, bsStart, bsEnd)
          : nextStart;

    if (chunkCoverage < 0.4 && nextEval.score < 0.45) {
      return [false, bestScore, bestEnd];
    }

    const safeNextCursor = (firstP: number, rawEnd: number): number => {
      if (currentProgress >= 0.85 && !this.isShortSentence(nextIdx) && firstP > 0.55) {
        return nextStart;
      }
      return Math.max(nextStart, rawEnd);
    };

    if (isCjk) {
      const stripJa =
        this.stripJaFillersEnabled ||
        chunkTokens.some((t) => t >= '\u3040' && t <= '\u30ff');
      const nextDistSet = stripJa
        ? new Set(distinctiveCjkChars(nextTokens, true))
        : null;
      const chunkDistCjkAll = new Set<string>();
      for (const t of nextMatchedToks) {
        if (isCjkChar(t) && !ALL_PARTICLE_CHARS.has(t) && (!nextDistSet || nextDistSet.has(t))) {
          chunkDistCjkAll.add(t);
        }
      }
      const bufDistCjkAll = new Set<string>();
      for (const t of bufMatchedToks) {
        if (isCjkChar(t) && !ALL_PARTICLE_CHARS.has(t) && (!nextDistSet || nextDistSet.has(t))) {
          bufDistCjkAll.add(t);
        }
      }

      const earlyOkBuf =
        currentProgress >= 0.85 ||
        this.hasEarlyNextGuard(nextIdx, new Set(), bufDistCjk, bufFirstP, true, curFullSet);
      const earlyOkChunk =
        currentProgress >= 0.85 ||
        this.hasEarlyNextGuard(nextIdx, new Set(), chunkDistCjk, chunkFirstP, true, curFullSet);

      const hasNovelBufCjk = [...bufDistCjkAll].some((ch) => !curRemSet.has(ch));

      if (
        earlyOkBuf &&
        bufDistCjk.size >= 2 &&
        bufDistCjkAll.size >= 2 &&
        bufEval.score >= 0.45 &&
        (bufEval.score >= 0.58 || bufEval.matchedDistCjkBigrams >= 1) &&
        (currentProgress >= 0.7 || hasNovelBufCjk)
      ) {
        if (
          currentProgress >= 0.85 &&
          bufFirstP > 0.55 &&
          this.isTailEchoOfRecentSent(chunkTokens, new Set(), chunkDistCjk)
        ) {
          return [false, bestScore, bestEnd];
        }
        return [true, bestScore, safeNextCursor(bufFirstP, bestEnd)];
      }

      if (
        currentProgress >= 0.85 &&
        chunkDistCjkAll.size >= 1 &&
        nextMatchedToks.size >= 2 &&
        nextEval.score >= 0.45 &&
        nextEval.score >= curRemEval.score
      ) {
        if (
          chunkFirstP > 0.55 &&
          this.isTailEchoOfRecentSent(chunkTokens, new Set(), chunkDistCjk)
        ) {
          return [false, bestScore, bestEnd];
        }
        return [true, bestScore, safeNextCursor(chunkFirstP, bestEnd)];
      }

      if (earlyOkChunk && chunkDistCjkAll.size >= 1 && nextEval.score >= curRemEval.score) {
        if (this.finalStep - this.lastNextHitStep <= 2) {
          this.nextHitStreak += 1;
        } else {
          this.nextHitStreak = 1;
        }
        this.lastNextHitStep = this.finalStep;
        if (this.nextHitStreak >= 2) {
          return [true, bestScore, safeNextCursor(chunkFirstP, bestEnd)];
        }
      }
      return [false, bestScore, bestEnd];
    }

    // Latin / English token matching inside next_idx
    const chunkContentHits = new Set(
      [...nextMatchedToks].filter((t) => !isCjkChar(t) && !isStopwordOrParticle(t)),
    );
    const bufContentHits = new Set(
      [...bufMatchedToks].filter((t) => !isCjkChar(t) && !isStopwordOrParticle(t)),
    );
    const bufNovelFromCur = [...bufDistEn].filter((t) => !curFullSet.has(t));
    const chunkNovelFromCur = [...chunkDistEn].filter((t) => !curFullSet.has(t));
    const novelBufHits = [...bufContentHits].filter((t) => !curRemSet.has(t));
    const reqNovel = this.sentContentCount[nextIdx] <= 2 ? 1 : 2;

    const earlyOkBuf =
      currentProgress >= 0.85 ||
      (this.hasEarlyNextGuard(nextIdx, bufDistEn, new Set(), bufFirstP, false, curFullSet) &&
        (bufNovelFromCur.length >= reqNovel || chunkDistEn.size >= reqNovel));
    const earlyOkChunk =
      currentProgress >= 0.85 ||
      this.hasEarlyNextGuard(nextIdx, chunkDistEn, new Set(), chunkFirstP, false, curFullSet);

    if (
      earlyOkBuf &&
      bufContentHits.size >= 2 &&
      (currentProgress >= 0.7 || novelBufHits.length >= 1 || bufEval.score > curRemEval.score) &&
      (chunkContentHits.size >= 1 || nextEval.score >= 0.4)
    ) {
      if (
        currentProgress >= 0.85 &&
        bufFirstP > 0.55 &&
        this.isTailEchoOfRecentSent(chunkTokens, chunkDistEn, new Set())
      ) {
        return [false, bestScore, bestEnd];
      }
      return [
        true,
        Math.max(bestScore, bufContentHits.size >= 2 ? 0.75 : 0),
        safeNextCursor(bufFirstP, bestEnd),
      ];
    }

    if (
      earlyOkChunk &&
      nextEval.score >= 0.58 &&
      chunkContentHits.size >= 1 &&
      (currentProgress >= 0.7 || chunkNovelFromCur.length > 0 || nextEval.score > curRemEval.score)
    ) {
      if (
        currentProgress >= 0.85 &&
        chunkFirstP > 0.55 &&
        this.isTailEchoOfRecentSent(chunkTokens, chunkDistEn, new Set())
      ) {
        return [false, bestScore, bestEnd];
      }
      return [true, nextEval.score, safeNextCursor(chunkFirstP, bestEnd)];
    }

    const novelChunkContent = [...chunkContentHits].filter((t) => !curRemSet.has(t));
    if (
      currentProgress >= 0.85 &&
      (chunkContentHits.size >= 1 || nextMatchedToks.size >= 2) &&
      (nextEval.score >= 0.45 || nextMatchedToks.size >= 3) &&
      (novelChunkContent.length >= 1 || nextEval.score >= curRemEval.score)
    ) {
      if (
        chunkFirstP > 0.55 &&
        this.isTailEchoOfRecentSent(chunkTokens, chunkDistEn, new Set())
      ) {
        return [false, bestScore, bestEnd];
      }
      return [true, Math.max(nextEval.score, 0.72), safeNextCursor(chunkFirstP, bestEnd)];
    }

    if (
      earlyOkChunk &&
      chunkContentHits.size >= 1 &&
      (currentProgress >= 0.7 || chunkNovelFromCur.length > 0 || nextEval.score > curRemEval.score)
    ) {
      if (this.finalStep - this.lastNextHitStep <= 2) {
        this.nextHitStreak += 1;
      } else {
        this.nextHitStreak = 1;
      }
      this.lastNextHitStep = this.finalStep;
      if (this.nextHitStreak >= 2) {
        return [true, Math.max(bestScore, 0.72), safeNextCursor(chunkFirstP, bestEnd)];
      }
    }

    return [false, bestScore, bestEnd];
  }

  setTrackingMode(mode: string): TrackingMode {
    const norm = (mode || '').trim().toLowerCase() as TrackingMode;
    if (!VALID_TRACKING_MODES.has(norm)) {
      throw new Error(
        `Invalid tracking_mode '${mode}'. Expected one of: presentation, strict_lock.`,
      );
    }
    this.trackingMode = norm;
    this.pendingCandidate = null;
    this.pendingNearby = null;
    if (this.trackingState === 'relocking') {
      this.trackingState = 'off_script';
    }
    return this.trackingMode;
  }

  contextHint(): string {
    if (this.sentences.length === 0 || this.speakableIndices.length === 0) return '';
    const curRank = this.posInSpeakable.get(this.currentIndex) ?? 0;
    const hintIndices = this.speakableIndices.slice(curRank, curRank + 3);
    return hintIndices.map((i) => this.sentences[i]).join(' ');
  }

  jump(index: number, options?: { epoch?: number }): TeleprompterCue {
    if (options?.epoch !== undefined) {
      this.jumpEpoch = Math.max(this.jumpEpoch + 1, Math.trunc(options.epoch));
    } else {
      this.jumpEpoch += 1;
    }
    this.clearRecentTokens();
    this.consecutiveMisses = 0;
    this.pendingCandidate = null;
    this.pendingNearby = null;
    this.lastAdvanceTs = 0;
    this.lastAdvancedFromIdx = null;
    this.resetNextHitStreak();
    this.trackingState = 'tracking';

    if (this.sentences.length === 0) {
      this.currentIndex = 0;
      this.tokenCursorValue = 0;
      return {
        current_index: 0,
        next_index: 0,
        matched_text: '',
        confidence: 1.0,
        off_script: false,
        tracking_state: 'tracking',
        jumped_from: null,
        jump_epoch: this.jumpEpoch,
        intra_sentence_progress: 0.0,
        matched_token_index: null,
      };
    }

    const clamped = Math.max(0, Math.min(index, this.sentences.length - 1));
    this.currentIndex = this.snapToSpeakable(clamped);
    this.tokenCursorValue = this.sentRanges[this.currentIndex][0];
    return {
      current_index: this.currentIndex,
      next_index: this.nextIndex,
      matched_text: this.sentences[this.currentIndex],
      confidence: 1.0,
      off_script: false,
      tracking_state: 'tracking',
      jumped_from: null,
      jump_epoch: this.jumpEpoch,
      intra_sentence_progress: 0.0,
      matched_token_index: 0,
    };
  }

  private isShortSentence(sentIdx: number): boolean {
    if (sentIdx < 0 || sentIdx >= this.sentences.length) return false;
    if (
      this.sentCjkLen[sentIdx] >= this.sentContentCount[sentIdx] * 2 &&
      this.sentCjkLen[sentIdx] > 0
    ) {
      return this.sentCjkLen[sentIdx] <= 8;
    }
    return this.sentContentCount[sentIdx] <= 4;
  }

  private tokenWeight(tok: string): number {
    const idfVal = this.idf.get(tok);
    if (idfVal !== undefined) return idfVal;
    if (isStopwordOrParticle(tok)) return 0.2;
    return 1.0;
  }

  private tokensMatch(a: string, b: string): boolean {
    if (a === b) return true;
    if (isStopwordOrParticle(a) || isStopwordOrParticle(b)) return false;
    if (a.length >= 4 && b.length >= 4 && Math.abs(a.length - b.length) <= 2) {
      return sequenceRatio(a, b) >= 0.72;
    }
    return false;
  }

  private isCjkDominant(tokens: string[]): boolean {
    if (tokens.length === 0) return false;
    const cjkCount = tokens.filter(isCjkChar).length;
    return cjkCount >= tokens.length * 0.6;
  }

  private evaluateSpan(queryTokens: string[], spanTokens: string[]): SpanEval {
    const isCjk = this.isCjkDominant(queryTokens);
    if (queryTokens.length === 0 || spanTokens.length === 0) {
      return {
        score: 0,
        matchedContentWords: 0,
        queryContentWords: 0,
        matchedCjkChars: 0,
        matchedDistCjkChars: 0,
        matchedCjkBigrams: 0,
        matchedDistCjkBigrams: 0,
        isCjk,
      };
    }

    const stripJa =
      this.stripJaFillersEnabled ||
      queryTokens.some((t) => t >= '\u3040' && t <= '\u30ff');

    let matchedRawBigrams = 0;
    let matchedDistBigrams = 0;
    let qRawBigrams = new Set<string>();
    let qDistBigrams = new Set<string>();

    if (isCjk) {
      const qDistChars = distinctiveCjkChars(queryTokens, stripJa);
      if (qDistChars.length === 0) {
        return {
          score: 0,
          matchedContentWords: 0,
          queryContentWords: 0,
          matchedCjkChars: 0,
          matchedDistCjkChars: 0,
          matchedCjkBigrams: 0,
          matchedDistCjkBigrams: 0,
          isCjk: true,
        };
      }
      qRawBigrams = extractCjkBigrams(queryTokens);
      const sRawBigrams = extractCjkBigrams(spanTokens);
      qDistBigrams = extractDistinctiveCjkBigrams(queryTokens, stripJa);
      const sDistBigrams = extractDistinctiveCjkBigrams(spanTokens, stripJa);
      for (const bg of qRawBigrams) {
        if (sRawBigrams.has(bg)) matchedRawBigrams++;
      }
      for (const bg of qDistBigrams) {
        if (sDistBigrams.has(bg)) matchedDistBigrams++;
      }
    } else {
      const hasContent = queryTokens.some(
        (t) => !isCjkChar(t) && !isStopwordOrParticle(t),
      );
      if (!hasContent) {
        return {
          score: 0,
          matchedContentWords: 0,
          queryContentWords: 0,
          matchedCjkChars: 0,
          matchedDistCjkChars: 0,
          matchedCjkBigrams: 0,
          matchedDistCjkBigrams: 0,
          isCjk: false,
        };
      }
    }

    const usedSpan = new Set<number>();
    let totalQW = 0;
    let matchedQW = 0;
    const matchedContentSet = new Set<string>();
    let matchedCjkChars = 0;
    let matchedDistCjkChars = 0;

    for (const qt of queryTokens) {
      const qw = this.tokenWeight(qt);
      totalQW += qw;

      let exactIdx = -1;
      for (let i = 0; i < spanTokens.length; i++) {
        if (!usedSpan.has(i) && spanTokens[i] === qt) {
          exactIdx = i;
          break;
        }
      }
      if (exactIdx >= 0) {
        usedSpan.add(exactIdx);
        matchedQW += qw;
        if (isCjkChar(qt)) {
          matchedCjkChars++;
          if (!ALL_PARTICLE_CHARS.has(qt)) matchedDistCjkChars++;
        } else if (!isStopwordOrParticle(qt)) {
          matchedContentSet.add(qt);
        }
        continue;
      }

      let fuzzyIdx = -1;
      for (let i = 0; i < spanTokens.length; i++) {
        if (!usedSpan.has(i) && this.tokensMatch(qt, spanTokens[i])) {
          fuzzyIdx = i;
          break;
        }
      }
      if (fuzzyIdx >= 0) {
        usedSpan.add(fuzzyIdx);
        matchedQW += qw * 0.85;
        if (isCjkChar(qt)) {
          matchedCjkChars++;
          if (!ALL_PARTICLE_CHARS.has(qt)) matchedDistCjkChars++;
        } else if (!isStopwordOrParticle(qt)) {
          matchedContentSet.add(qt);
        }
      }
    }

    if (matchedQW <= 0 || totalQW <= 0) {
      return {
        score: 0,
        matchedContentWords: 0,
        queryContentWords: 0,
        matchedCjkChars: 0,
        matchedDistCjkChars: 0,
        matchedCjkBigrams: 0,
        matchedDistCjkBigrams: 0,
        isCjk,
      };
    }

    const idfRecall = matchedQW / totalQW;

    if (isCjk) {
      const bigramRecall =
        qDistBigrams.size > 0
          ? matchedDistBigrams / qDistBigrams.size
          : qRawBigrams.size > 0
            ? matchedRawBigrams / qRawBigrams.size
            : 0;
      const qStr = queryTokens.join('');
      const sStr = spanTokens.join('');
      const charRatio = qStr && sStr ? sequenceRatio(qStr, sStr) : 0;
      let score = Math.min(1.0, idfRecall * 0.45 + bigramRecall * 0.35 + charRatio * 0.2);
      if (matchedRawBigrams === 0) {
        score = Math.min(score, 0.25);
      }
      const spanDistSet = new Set(distinctiveCjkChars(spanTokens, stripJa));
      const qDistList = distinctiveCjkChars(queryTokens, stripJa);
      const distOverlap = qDistList.filter((ch) => spanDistSet.has(ch)).length;
      matchedDistCjkChars = Math.min(matchedDistCjkChars, distOverlap);
      if (matchedDistBigrams === 0 && qDistList.length >= 2) {
        score = Math.min(score, 0.3);
      }
      return {
        score: round3(score),
        matchedContentWords: matchedContentSet.size,
        queryContentWords: 0,
        matchedCjkChars,
        matchedDistCjkChars,
        matchedCjkBigrams: matchedRawBigrams,
        matchedDistCjkBigrams: matchedDistBigrams,
        isCjk: true,
      };
    }

    const tokSeqRatio = sequenceRatio(queryTokens, spanTokens);
    const score = Math.min(1.0, idfRecall * 0.68 + tokSeqRatio * 0.32);
    const qContentUnique = new Set(
      queryTokens.filter((t) => !isCjkChar(t) && !isStopwordOrParticle(t)),
    );
    return {
      score: round3(score),
      matchedContentWords: matchedContentSet.size,
      queryContentWords: qContentUnique.size,
      matchedCjkChars,
      matchedDistCjkChars,
      matchedCjkBigrams: 0,
      matchedDistCjkBigrams: 0,
      isCjk: false,
    };
  }

  private hasContentEvidence(
    ev: SpanEval,
    sentIdx: number,
    options: { forJump: boolean; allowShortAdjacent?: boolean },
  ): boolean {
    if (sentIdx < 0 || sentIdx >= this.sentences.length) return false;
    const isShort = this.isShortSentence(sentIdx);
    const curRank = this.posInSpeakable.get(this.currentIndex);
    const sentRank = this.posInSpeakable.get(sentIdx);
    const rankDist =
      curRank !== undefined && sentRank !== undefined
        ? Math.abs(sentRank - curRank)
        : Math.abs(sentIdx - this.currentIndex);

    if (options.allowShortAdjacent && isShort && rankDist <= 1) {
      if (ev.isCjk) {
        return (
          ev.matchedCjkChars >= 2 &&
          ev.matchedDistCjkChars >= 1 &&
          ev.score >= 0.65
        );
      }
      return ev.matchedContentWords >= 1 && ev.score >= 0.65;
    }

    if (ev.isCjk) {
      const sentCjk = this.sentCjkLen[sentIdx];
      const sentDist = this.sentDistCjkLen[sentIdx];
      const sentDistBg = this.sentDistBigramsLen[sentIdx];
      if (sentDist === 0) return false;
      if (options.forJump) {
        const charOk =
          ev.matchedCjkChars >= Math.min(5, sentCjk) &&
          ev.matchedDistCjkChars >= Math.min(3, sentDist);
        const bgOk =
          ev.matchedDistCjkBigrams >= Math.min(2, Math.max(1, sentDistBg)) &&
          ev.matchedDistCjkChars >= Math.min(3, sentDist);
        if (sentCjk < 5) {
          return (
            ev.matchedDistCjkChars >= sentDist &&
            ev.matchedCjkBigrams >= (sentCjk >= 2 ? 1 : 0)
          );
        }
        return charOk || bgOk;
      }
      const minChars = Math.min(4, sentCjk);
      const minDistBg = sentDistBg >= 1 ? 1 : 0;
      return (
        ev.matchedCjkChars >= minChars &&
        ev.matchedDistCjkChars >= Math.min(3, sentDist) &&
        ev.matchedDistCjkBigrams >= minDistBg
      );
    }

    const sentContent = this.sentContentCount[sentIdx];
    if (sentContent === 0) return false;
    if (options.forJump) {
      if (sentContent >= 3) {
        return (
          ev.matchedContentWords >= 3 ||
          (ev.matchedContentWords >= 2 &&
            ev.queryContentWords === 2 &&
            ev.score >= 0.78)
        );
      }
      return ev.matchedContentWords >= Math.max(1, sentContent);
    }
    return ev.matchedContentWords >= Math.min(2, sentContent);
  }

  private findBestSpan(
    queryTokens: string[],
    startPos: number,
    endPos: number,
    proximityRef?: number,
  ): [SpanEval, number, number] {
    const emptyEval: SpanEval = {
      score: 0,
      matchedContentWords: 0,
      queryContentWords: 0,
      matchedCjkChars: 0,
      matchedDistCjkChars: 0,
      matchedCjkBigrams: 0,
      matchedDistCjkBigrams: 0,
      isCjk: this.isCjkDominant(queryTokens),
    };
    if (queryTokens.length === 0 || startPos >= endPos) {
      return [emptyEval, startPos, startPos];
    }

    const qLen = queryTokens.length;
    const querySet = new Set(queryTokens);
    const stream = this.streamTokens;
    const maxLen = Math.min(endPos - startPos, Math.max(qLen + 2, Math.trunc(qLen * 1.35)));
    const minLen = Math.max(1, Math.min(qLen, endPos - startPos));
    const ref = proximityRef ?? this.tokenCursorValue;

    const anchorStarts = new Set<number>();
    for (let pos = startPos; pos < endPos; pos++) {
      const tok = stream[pos];
      if (querySet.has(tok)) {
        anchorStarts.add(pos);
        if (pos > startPos) anchorStarts.add(pos - 1);
      } else if (tok.length >= 4) {
        for (const qt of querySet) {
          if (
            qt.length >= 4 &&
            qt[0] === tok[0] &&
            Math.abs(qt.length - tok.length) <= 2
          ) {
            anchorStarts.add(pos);
            break;
          }
        }
      }
    }

    if (anchorStarts.size === 0) {
      return [emptyEval, startPos, startPos];
    }

    let bestEval = emptyEval;
    let bestRank = -1.0;
    let bestStart = startPos;
    let bestEnd = startPos;

    const lenSet =
      qLen >= 4
        ? new Set([Math.max(2, qLen - 1), qLen, Math.min(maxLen, qLen + 1), maxLen])
        : new Set([minLen, qLen, maxLen]);
    const candidateLengths = [...lenSet].sort((a, b) => a - b);
    const sortedAnchors = [...anchorStarts].sort((a, b) => a - b);

    for (const s of sortedAnchors) {
      for (const spanLen of candidateLengths) {
        const e = s + spanLen;
        if (e > endPos) continue;
        const ev = this.evaluateSpan(queryTokens, stream.slice(s, e));
        if (ev.score <= 0) continue;
        const distFromRef = Math.abs(s - ref);
        const rank = ev.score - Math.min(0.06, distFromRef * 0.0012);
        if (rank > bestRank || (Math.abs(rank - bestRank) < 1e-6 && e > bestEnd)) {
          bestRank = rank;
          bestEval = ev;
          bestStart = s;
          bestEnd = e;
        }
      }
    }

    return [bestEval, bestStart, bestEnd];
  }

  private trimLeadingJunkForRange(
    queryTokens: string[],
    startPos: number,
    endPos: number,
  ): string[] | null {
    if (queryTokens.length <= 6 || startPos >= endPos) return null;
    const rangeContent = new Set<string>();
    for (let i = startPos; i < endPos; i++) {
      const tok = this.streamTokens[i];
      if (!isStopwordOrParticle(tok)) rangeContent.add(tok);
    }
    if (rangeContent.size === 0) return null;
    const firstHit = queryTokens.findIndex((qt) => rangeContent.has(qt));
    if (firstHit <= 0) return null;
    const suffix = queryTokens.slice(firstHit);
    return suffix.length >= 4 ? suffix : null;
  }

  private matchRangeWithCrossSentence(
    chunkTokens: string[],
    startPos: number,
    endPos: number,
    options: { allowLeadingTrim?: boolean; proximityRef?: number } = {},
  ): [SpanEval, number, number, string[]] {
    const allowLeadingTrim = options.allowLeadingTrim ?? true;
    let [bestEval, mStart, mEnd] = this.findBestSpan(
      chunkTokens,
      startPos,
      endPos,
      options.proximityRef,
    );
    let matchTokens = chunkTokens;

    if (allowLeadingTrim && bestEval.score < 0.72) {
      const trimmedQ = this.trimLeadingJunkForRange(chunkTokens, startPos, endPos);
      if (trimmedQ) {
        const [tEval, tStart, tEnd] = this.findBestSpan(
          trimmedQ,
          startPos,
          endPos,
          options.proximityRef,
        );
        if (tEval.score > bestEval.score + 0.05) {
          bestEval = tEval;
          mStart = tStart;
          mEnd = tEnd;
          matchTokens = trimmedQ;
        }
      }
    }

    return [bestEval, mStart, mEnd, matchTokens];
  }

  private trimSpanEnd(queryTokens: string[], start: number, end: number): number {
    const qSet = new Set(queryTokens);
    let lastMatched = end;
    for (let pos = end - 1; pos >= start; pos--) {
      const tok = this.streamTokens[pos];
      if (qSet.has(tok)) {
        lastMatched = pos + 1;
        break;
      }
      if (
        tok.length >= 4 &&
        !isStopwordOrParticle(tok) &&
        queryTokens.some((qt) => qt.length >= 4 && this.tokensMatch(qt, tok))
      ) {
        lastMatched = pos + 1;
        break;
      }
    }
    return Math.max(start + 1, lastMatched);
  }

  private localThreshold(ev: SpanEval, matchTokens: string[], hitSent: number): number {
    if (hitSent > this.currentIndex) return 0.5;
    if (ev.isCjk) return 0.48;
    if (matchTokens.length <= 2) return 0.62;
    return 0.48;
  }

  private makeCue(params: {
    matchedText: string;
    confidence: number;
    offScript: boolean;
    jumpedFrom?: number | null;
    cursorPos?: number;
  }): TeleprompterCue {
    const pos = params.cursorPos ?? this.tokenCursorValue;
    const [progress, relTok] = this.computeSentenceProgress(this.currentIndex, pos);
    return {
      current_index: this.currentIndex,
      next_index: this.nextIndex,
      matched_text: params.matchedText,
      confidence: params.confidence,
      off_script: params.offScript,
      tracking_state: this.trackingState,
      jumped_from: params.jumpedFrom ?? null,
      jump_epoch: this.jumpEpoch,
      intra_sentence_progress: progress,
      matched_token_index: relTok,
    };
  }

  private shouldAdvanceFromCurrent(effectiveCursor: number): boolean {
    if (this.nextSpeakableAfter(this.currentIndex) === this.currentIndex) {
      return false;
    }
    const [sStart, sEnd] = this.sentRanges[this.currentIndex];
    const sentLen = Math.max(1, sEnd - sStart);
    const progress = (effectiveCursor - sStart) / sentLen;
    if (progress >= this.advanceTailRatio && sEnd - effectiveCursor <= 2) {
      return true;
    }
    const lastDist = this.sentLastDistPos[this.currentIndex];
    if (lastDist !== null && effectiveCursor > lastDist && progress >= 0.72) {
      return true;
    }
    return false;
  }

  private hasNextBoundaryEntry(chunkTokens: string[]): boolean {
    const nextIdx = this.nextSpeakableAfter(this.currentIndex);
    if (nextIdx === this.currentIndex) return false;
    const nextTokens = this.sentTokens[nextIdx];
    if (nextTokens.length === 0) return false;
    const opening = nextTokens.slice(0, Math.min(6, nextTokens.length));
    if (this.isCjkDominant(chunkTokens)) {
      const opSet = new Set(opening);
      let hits = 0;
      let distHits = 0;
      for (const t of chunkTokens) {
        if (opSet.has(t)) {
          hits++;
          if (!ALL_PARTICLE_CHARS.has(t)) distHits++;
        }
      }
      return hits >= 3 && distHits >= 2;
    }
    const opContent = new Set(opening.filter((t) => !isStopwordOrParticle(t)));
    const matched = new Set(chunkTokens.filter((t) => opContent.has(t)));
    return matched.size >= 2;
  }

  /**
   * Processes a spoken utterance with bidirectional nearby tracking and hysteresis.
   * Interim hypotheses (`isFinal = false`) are strictly read-only and never mutate cursor state,
   * while still returning a helpful preview `intra_sentence_progress` / `matched_token_index`.
   */
  processTranscript(spokenText: string, isFinal = true): TeleprompterCue {
    if (this.sentences.length === 0 || this.streamTokens.length === 0) {
      return {
        current_index: 0,
        next_index: 0,
        matched_text: '',
        confidence: 0,
        off_script: true,
        tracking_state: this.trackingState,
        jumped_from: null,
        jump_epoch: this.jumpEpoch,
        intra_sentence_progress: 0,
        matched_token_index: null,
      };
    }

    const chunkTokens = extractStreamTokens(spokenText, this.language);

    if (!isFinal) {
      // Strictly read-only interim progress hint inside current speakable sentence
      if (chunkTokens.length >= 2) {
        const [sStart, sEnd] = this.sentRanges[this.currentIndex];
        const [ev, mStart, mEnd] = this.findBestSpan(chunkTokens, sStart, sEnd);
        if (mEnd > mStart && ev.score >= 0.45) {
          const previewCursor = Math.max(this.tokenCursorValue, Math.min(sEnd, mEnd));
          return this.makeCue({
            matchedText: '',
            confidence: ev.score,
            offScript: this.trackingState !== 'tracking',
            cursorPos: previewCursor,
          });
        }
      }
      return this.makeCue({
        matchedText: '',
        confidence: 0,
        offScript: this.trackingState !== 'tracking',
      });
    }

    if (chunkTokens.length < 2 || this.isShortFillerOnly(chunkTokens)) {
      return this.makeCue({
        matchedText: '',
        confidence: 0,
        offScript: this.trackingState === 'off_script',
      });
    }

    const nowSec = this.nowSeconds();
    this.finalStep += 1;

    // Build cumulative deduplicated rolling buffer (~3.0s) before local evaluation
    const cutoff = nowSec - this.rollingWindowSeconds;
    while (this.recentEntries.length > 0 && this.recentEntries[0].ts < cutoff) {
      this.recentEntries.shift();
    }
    const combinedTokens = mergeOverlappingTokens(this.recentTokens, chunkTokens).slice(
      -this.rollingBufferSize,
    );

    // 1. Forward local window: current speakable sentence and next speakable (+1)
    const [curStart] = this.sentRanges[this.currentIndex];
    const [curProgress] = this.computeSentenceProgress(this.currentIndex, this.tokenCursorValue);
    const prevSp = this.prevSpeakableBefore(this.currentIndex);
    const localStart =
      prevSp !== this.currentIndex && this.tokenCursorValue < curStart
        ? Math.max(this.sentRanges[prevSp][0], this.tokenCursorValue - 6)
        : curStart;
    const nextIdx = this.nextSpeakableAfter(this.currentIndex);
    const localEnd = this.sentRanges[nextIdx][1];

    let [bestEval, mStart, mEnd, matchTokens] = this.matchRangeWithCrossSentence(
      chunkTokens,
      localStart,
      localEnd,
      { allowLeadingTrim: true },
    );

    // Rolling speech buffer continuation (only when current chunk overlaps the local span)
    if (this.recentTokens.length > 0 && bestEval.score >= 0.25) {
      const bufStart = Math.max(localStart, this.tokenCursorValue - this.recentTokens.length);
      const [bufEval, bStart, bEnd] = this.findBestSpan(combinedTokens, bufStart, localEnd);
      if (bEnd > this.tokenCursorValue && bufEval.score > bestEval.score + 0.03) {
        const chunkHitsInSpan = this.matchedSpanTokens(chunkTokens, bStart, bEnd);
        if (chunkHitsInSpan.size > 0) {
          bestEval = bufEval;
          mStart = bStart;
          mEnd = this.trimSpanEnd(chunkTokens, bStart, bEnd);
          matchTokens = chunkTokens;
        }
      }
    }

    let localMatched = false;
    if (mEnd > mStart && bestEval.score > 0) {
      const trimmedEnd = this.trimSpanEnd(matchTokens, mStart, mEnd);
      const hitSent =
        this.streamSentIdx[Math.max(0, Math.min(this.streamSentIdx.length - 1, trimmedEnd - 1))];
      const threshold = this.localThreshold(bestEval, matchTokens, hitSent);
      const evSent = Math.min(Math.max(hitSent, 0), this.sentences.length - 1);
      if (
        bestEval.score >= threshold &&
        this.hasContentEvidence(bestEval, evSent, {
          forJump: false,
          allowShortAdjacent: true,
        })
      ) {
        if (matchTokens !== chunkTokens && bestEval.isCjk) {
          const directEv = this.evaluateSpan(
            chunkTokens,
            this.streamTokens.slice(mStart, mEnd),
          );
          localMatched = directEv.score >= 0.3;
        } else {
          localMatched = true;
        }
      }
    }

    if (localMatched) {
      const trimmedEnd = this.trimSpanEnd(matchTokens, mStart, mEnd);
      const hitSent =
        this.streamSentIdx[Math.max(0, Math.min(this.streamSentIdx.length - 1, trimmedEnd - 1))];

      // Unified EN/JA guard when Step 1 lands in next_idx directly
      if (hitSent > this.currentIndex) {
        const candNext = this.nextSpeakableAfter(this.currentIndex);
        const [distEn, distCjk, firstP] = this.spanDistinctiveInfo(
          matchTokens,
          candNext,
          mStart,
          trimmedEnd,
        );
        const isCjkChunk = this.isCjkDominant(matchTokens);
        const curFullSet = new Set(this.sentTokens[this.currentIndex]);
        let blockedEarly = false;
        if (curProgress < 0.85) {
          if (!this.hasEarlyNextGuard(candNext, distEn, distCjk, firstP, isCjkChunk, curFullSet)) {
            blockedEarly = true;
          }
        } else if (
          !this.isShortSentence(candNext) &&
          firstP > 0.55 &&
          this.isTailEchoOfRecentSent(matchTokens, distEn, distCjk)
        ) {
          blockedEarly = true;
        }

        if (blockedEarly) {
          const curEnd = this.sentRanges[this.currentIndex][1];
          const [cEv, cS, cE, cToks] = this.matchRangeWithCrossSentence(
            chunkTokens,
            localStart,
            curEnd,
            { allowLeadingTrim: true },
          );
          const tailOk =
            curProgress >= 0.65 &&
            cE > cS &&
            cEv.score >= 0.55 &&
            ((cEv.isCjk && cEv.matchedCjkChars >= 2 && cEv.matchedCjkBigrams >= 1) ||
              (!cEv.isCjk && (cEv.matchedContentWords >= 1 || cEv.score >= 0.72)));
          if (
            cE > cS &&
            ((cEv.score >= this.localThreshold(cEv, cToks, this.currentIndex) &&
              this.hasContentEvidence(cEv, this.currentIndex, {
                forJump: false,
                allowShortAdjacent: true,
              })) ||
              tailOk)
          ) {
            bestEval = cEv;
            mStart = cS;
            mEnd = cE;
            matchTokens = cToks;
          } else {
            localMatched = false;
          }
        }
      }
    }

    // Allow short tail completion chunks (when cursor >= 0.65) to finish current sentence cleanly
    if (!localMatched && curProgress >= 0.65) {
      const curEnd = this.sentRanges[this.currentIndex][1];
      const tailStart = Math.max(curStart, this.tokenCursorValue - 2);
      const [tEv, tS, tE, tToks] = this.matchRangeWithCrossSentence(
        chunkTokens,
        tailStart,
        curEnd,
        { allowLeadingTrim: false, proximityRef: this.tokenCursorValue },
      );
      if (
        tE > tS &&
        tEv.score >= 0.55 &&
        ((tEv.isCjk && tEv.matchedCjkChars >= 2 && tEv.matchedCjkBigrams >= 1) ||
          (!tEv.isCjk && (tEv.matchedContentWords >= 1 || tEv.score >= 0.72)))
      ) {
        bestEval = tEv;
        mStart = tS;
        mEnd = tE;
        matchTokens = tToks;
        localMatched = true;
      }
    }

    if (localMatched) {
      const trimmedEnd = this.trimSpanEnd(matchTokens, mStart, mEnd);
      let effectiveCursor = Math.max(this.tokenCursorValue, trimmedEnd);
      const oldIdx = this.currentIndex;
      this.tokenCursorValue = effectiveCursor;
      this.consecutiveMisses = 0;
      this.pendingCandidate = null;
      this.pendingNearby = null;
      this.trackingState = 'tracking';

      const hitSent =
        this.streamSentIdx[
          Math.max(0, Math.min(this.streamSentIdx.length - 1, effectiveCursor - 1))
        ];
      let advancedFromFinishingCur = false;
      if (hitSent > this.currentIndex) {
        const candNext = this.nextSpeakableAfter(this.currentIndex);
        this.currentIndex = candNext;
        const [, , firstP] = this.spanDistinctiveInfo(matchTokens, candNext, mStart, trimmedEnd);
        if (curProgress >= 0.85 && !this.isShortSentence(candNext) && firstP > 0.55) {
          this.tokenCursorValue = this.sentRanges[candNext][0];
          effectiveCursor = this.tokenCursorValue;
        }
      } else if (
        hitSent === this.currentIndex &&
        (this.shouldAdvanceFromCurrent(effectiveCursor) ||
          this.hasNextBoundaryEntry(chunkTokens))
      ) {
        const candNext = this.nextSpeakableAfter(this.currentIndex);
        if (candNext !== this.currentIndex) {
          this.currentIndex = candNext;
          advancedFromFinishingCur = true;
        }
      }

      if (advancedFromFinishingCur) {
        const nextStart = this.sentRanges[this.currentIndex][0];
        const [de, dc, firstP, lastP] = this.spanDistinctiveInfo(chunkTokens, this.currentIndex);
        if ((de.size > 0 || dc.size > 0) && firstP <= 0.55) {
          const sentLen = Math.max(1, this.sentRanges[this.currentIndex][1] - nextStart);
          this.tokenCursorValue = Math.max(nextStart, nextStart + Math.round(lastP * sentLen));
        } else {
          this.tokenCursorValue = nextStart;
        }
        effectiveCursor = this.tokenCursorValue;
      }

      if (this.currentIndex > oldIdx) {
        this.recordForwardAdvance(oldIdx, this.currentIndex, nowSec, chunkTokens);
      } else {
        this.appendRecentTokens(chunkTokens, nowSec);
      }

      return this.makeCue({
        matchedText: this.sentences[this.currentIndex],
        confidence: bestEval.score,
        offScript: false,
        cursorPos: effectiveCursor,
      });
    }

    // 1b. Rolling-buffer / next-sentence advance check (eliminates prog=0.71..1.00 boundary stalls)
    if (nextIdx !== this.currentIndex) {
      const [advOk, advConf, advCursor] = this.checkNextSentenceAdvance(
        chunkTokens,
        combinedTokens,
        curProgress,
      );
      if (advOk) {
        const oldIdx = this.currentIndex;
        this.currentIndex = nextIdx;
        const nextStart = this.sentRanges[nextIdx][0];
        this.tokenCursorValue = Math.max(nextStart, advCursor);
        this.consecutiveMisses = 0;
        this.pendingCandidate = null;
        this.pendingNearby = null;
        this.trackingState = 'tracking';
        this.recordForwardAdvance(oldIdx, this.currentIndex, nowSec, chunkTokens);
        return this.makeCue({
          matchedText: this.sentences[this.currentIndex],
          confidence: advConf,
          offScript: false,
          cursorPos: this.tokenCursorValue,
        });
      }
    }

    // Keep recent tokens rolling across short/fragmented misses (cleared at 4 consecutive misses)
    this.appendRecentTokens(chunkTokens, nowSec);

    // 2. Strict Lock mode never auto-skips or auto-rewinds
    if (this.trackingMode === 'strict_lock') {
      this.consecutiveMisses += 1;
      if (this.consecutiveMisses >= 4) {
        this.clearRecentTokens();
        this.trackingState = 'off_script';
      } else if (this.trackingState !== 'off_script') {
        this.trackingState = 'tracking';
      }
      this.pendingCandidate = null;
      this.pendingNearby = null;
      return this.makeCue({
        matchedText: '',
        confidence: bestEval.score,
        offScript: this.trackingState === 'off_script',
      });
    }

    const inBackwardCooldown = this.isInBackwardCooldown(nowSec);

    // 3. Presentation mode — Step A: Check pending far-jump 2-chunk confirmation FIRST
    if (this.pendingCandidate !== null) {
      const [candIdx, candEndTok, proposedAt] = this.pendingCandidate;
      if (
        this.finalStep - proposedAt <= 2 &&
        candIdx >= 0 &&
        candIdx < this.sentences.length &&
        this.speakableMask[candIdx] &&
        !(candIdx < this.currentIndex && inBackwardCooldown)
      ) {
        const confirmStart = this.sentRanges[candIdx][0];
        const confirmEndIdx = this.nextSpeakableAfter(candIdx);
        const confirmEnd = this.sentRanges[confirmEndIdx][1];
        const [cEval, cStart, cEnd, cTokens] = this.matchRangeWithCrossSentence(
          chunkTokens,
          confirmStart,
          confirmEnd,
          { allowLeadingTrim: true, proximityRef: candEndTok },
        );
        if (cEnd > cStart) {
          const cTrimmedEnd = this.trimSpanEnd(cTokens, cStart, cEnd);
          const cHitSent =
            this.streamSentIdx[
              Math.max(0, Math.min(this.streamSentIdx.length - 1, cTrimmedEnd - 1))
            ];
          if (
            cEval.score >= 0.48 &&
            cTrimmedEnd >= candEndTok - 4 &&
            this.hasContentEvidence(cEval, cHitSent, { forJump: false })
          ) {
            const oldIdx = this.currentIndex;
            let confirmedSentIdx = this.snapToSpeakable(Math.max(candIdx, cHitSent));
            if (confirmedSentIdx === candIdx && candIdx >= oldIdx) {
              const [csStart, csEnd] = this.sentRanges[candIdx];
              const progress = (cTrimmedEnd - csStart) / Math.max(1, csEnd - csStart);
              const nextAfterCand = this.nextSpeakableAfter(candIdx);
              if (
                progress >= this.advanceTailRatio &&
                csEnd - cTrimmedEnd <= 1 &&
                nextAfterCand !== candIdx
              ) {
                confirmedSentIdx = nextAfterCand;
              }
            }
            this.currentIndex = confirmedSentIdx;
            this.tokenCursorValue = Math.max(candEndTok, cTrimmedEnd);
            this.consecutiveMisses = 0;
            this.pendingCandidate = null;
            this.pendingNearby = null;
            this.resetNextHitStreak();
            this.trackingState = 'tracking';
            if (this.currentIndex > oldIdx) {
              this.recordForwardAdvance(oldIdx, this.currentIndex, nowSec, chunkTokens);
            } else {
              this.clearRecentTokens();
              this.appendRecentTokens(chunkTokens, nowSec);
            }
            const oldRank = this.posInSpeakable.get(oldIdx) ?? 0;
            const newRank = this.posInSpeakable.get(this.currentIndex) ?? 0;
            const jumpedFrom =
              Math.abs(newRank - oldRank) >= 2 || this.currentIndex < oldIdx
                ? oldIdx
                : null;
            return this.makeCue({
              matchedText: this.sentences[this.currentIndex],
              confidence: cEval.score,
              offScript: false,
              jumpedFrom,
            });
          }
        }
      } else {
        this.pendingCandidate = null;
      }
    }

    // 4. Presentation mode — Step B: Unified Bidirectional Nearby Window in speakable-rank coordinates
    const curRank = this.posInSpeakable.get(this.currentIndex) ?? 0;
    const winRankMin = Math.max(0, curRank - this.lookbehindWindow);
    const winRankMax = Math.min(
      this.speakableIndices.length - 1,
      curRank + this.lookaheadWindow,
    );
    const winSpeakable = this.speakableIndices.slice(winRankMin, winRankMax + 1);
    const winMinSent = winSpeakable[0];
    const winMaxSent = winSpeakable[winSpeakable.length - 1];
    const nearbyTargets = winSpeakable.filter(
      (idx) => idx !== this.currentIndex && idx !== nextIdx,
    );

    let bestNearbyEval: SpanEval | null = null;
    let bestNearbyIdx = -1;
    let bestNearbyEnd = 0;
    let bestNearbyStrong = false;
    let bestNearbyRank = -1.0;
    let bestNearbyTokens = new Set<string>();

    if (nearbyTargets.length > 0) {
      const nStart = this.sentRanges[winMinSent][0];
      const nEnd = this.sentRanges[winMaxSent][1];
      for (const idx of nearbyTargets) {
        if (idx < this.currentIndex && inBackwardCooldown) continue;
        const rStart = this.sentRanges[idx][0];
        const rEnd =
          idx < this.currentIndex
            ? this.sentRanges[idx][1]
            : this.sentRanges[Math.min(winMaxSent, this.nextSpeakableAfter(idx))][1];
        const [nbEval, nmStart, nmEnd, nbTokens] = this.matchRangeWithCrossSentence(
          chunkTokens,
          Math.max(nStart, rStart),
          Math.min(nEnd, rEnd),
          { allowLeadingTrim: true, proximityRef: rStart },
        );
        if (nmEnd <= nmStart || nbEval.score < 0.52) continue;
        const trimmedNbEnd = this.trimSpanEnd(nbTokens, nmStart, nmEnd);
        const spanSentEnd =
          this.streamSentIdx[
            Math.max(0, Math.min(this.streamSentIdx.length - 1, trimmedNbEnd - 1))
          ];
        if (!nearbyTargets.includes(spanSentEnd)) continue;
        const targetSent = spanSentEnd;
        if (targetSent < this.currentIndex && inBackwardCooldown) continue;
        const isBackward = targetSent < this.currentIndex;
        const evStrong =
          !isBackward &&
          nbEval.score >= 0.72 &&
          this.hasContentEvidence(nbEval, targetSent, {
            forJump: true,
            allowShortAdjacent: true,
          }) &&
          this.hasSingleFrameSkipEvidence(nbEval);
        const evAgree =
          nbEval.score >= 0.52 &&
          this.hasContentEvidence(nbEval, targetSent, {
            forJump: false,
            allowShortAdjacent: true,
          });
        if (!evStrong && !evAgree) continue;
        const targetRank = this.posInSpeakable.get(targetSent) ?? curRank;
        const dist = Math.abs(targetRank - curRank);
        const rank = nbEval.score - dist * 0.015;
        if (rank > bestNearbyRank) {
          bestNearbyRank = rank;
          bestNearbyEval = nbEval;
          bestNearbyIdx = targetSent;
          bestNearbyEnd = trimmedNbEnd;
          bestNearbyStrong = evStrong;
          bestNearbyTokens = this.matchedSpanTokens(nbTokens, nmStart, trimmedNbEnd);
        }
      }
    }

    if (bestNearbyIdx >= 0 && bestNearbyEval !== null) {
      const isBackward = bestNearbyIdx < this.currentIndex;
      let shouldCommitNearby = false;
      if (isBackward) {
        let hasNewToken = false;
        if (this.pendingNearby !== null) {
          for (const t of bestNearbyTokens) {
            if (!this.pendingNearby[3].has(t)) {
              hasNewToken = true;
              break;
            }
          }
        }
        shouldCommitNearby =
          !inBackwardCooldown &&
          this.pendingNearby !== null &&
          this.pendingNearby[0] === bestNearbyIdx &&
          this.finalStep - this.pendingNearby[2] <= 2 &&
          (bestNearbyEnd > this.pendingNearby[1] || hasNewToken);
      } else {
        const agreedTwoFrames =
          this.pendingNearby !== null &&
          this.pendingNearby[0] === bestNearbyIdx &&
          this.finalStep - this.pendingNearby[2] <= 2;
        shouldCommitNearby = bestNearbyStrong || agreedTwoFrames;
      }

      if (shouldCommitNearby) {
        const oldIdx = this.currentIndex;
        this.currentIndex = bestNearbyIdx;
        this.tokenCursorValue = bestNearbyEnd;
        this.consecutiveMisses = 0;
        this.pendingCandidate = null;
        this.pendingNearby = null;
        this.resetNextHitStreak();
        this.trackingState = 'tracking';
        if (this.currentIndex > oldIdx) {
          this.recordForwardAdvance(oldIdx, this.currentIndex, nowSec, chunkTokens);
        } else {
          this.clearRecentTokens();
          this.appendRecentTokens(chunkTokens, nowSec);
        }
        const jumpedFrom = this.currentIndex !== oldIdx ? oldIdx : null;
        return this.makeCue({
          matchedText: this.sentences[this.currentIndex],
          confidence: bestNearbyEval.score,
          offScript: false,
          jumpedFrom,
        });
      }
      this.pendingNearby = [bestNearbyIdx, bestNearbyEnd, this.finalStep, bestNearbyTokens];
      this.trackingState = 'relocking';
      return this.makeCue({
        matchedText: '',
        confidence: bestNearbyEval.score,
        offScript: true,
      });
    }

    this.pendingNearby = null;

    // 5. Presentation mode — Step C: Full-script background scan over speakable sentences (|delta| >= 4)
    const excluded = new Set(winSpeakable);
    let bestCandRank = -1.0;
    let bestCandIdx = -1;
    let bestCandScore = 0;
    let bestCandEnd = 0;

    for (const idx of this.speakableIndices) {
      if (excluded.has(idx)) continue;
      if (idx < this.currentIndex && inBackwardCooldown) continue;
      const rStart = this.sentRanges[idx][0];
      const nextSp = this.nextSpeakableAfter(idx);
      const rEnd = this.sentRanges[nextSp][1];
      const [candEval, cmStart, cmEnd, candTokens] = this.matchRangeWithCrossSentence(
        chunkTokens,
        rStart,
        rEnd,
        { allowLeadingTrim: false, proximityRef: rStart },
      );
      if (cmEnd <= cmStart || candEval.score < 0.62) continue;
      const cTrimmedEnd = this.trimSpanEnd(candTokens, cmStart, cmEnd);
      const endSent =
        this.streamSentIdx[
          Math.max(0, Math.min(this.streamSentIdx.length - 1, cTrimmedEnd - 1))
        ];
      const targetIdx =
        !excluded.has(endSent) && this.speakableMask[endSent] ? endSent : idx;
      if (targetIdx < this.currentIndex && inBackwardCooldown) continue;
      if (!this.hasContentEvidence(candEval, targetIdx, { forJump: true })) continue;
      const targetRank = this.posInSpeakable.get(targetIdx) ?? curRank;
      const dist = Math.abs(targetRank - curRank);
      const rank = candEval.score - Math.min(0.05, dist * 0.002);
      if (rank > bestCandRank) {
        bestCandRank = rank;
        bestCandIdx = targetIdx;
        bestCandScore = candEval.score;
        bestCandEnd = cTrimmedEnd;
      }
    }

    this.consecutiveMisses += 1;
    if (this.consecutiveMisses >= 4) this.clearRecentTokens();

    if (bestCandIdx >= 0) {
      this.pendingCandidate = [bestCandIdx, bestCandEnd, this.finalStep];
      this.trackingState = 'relocking';
      return this.makeCue({
        matchedText: '',
        confidence: bestCandScore,
        offScript: true,
      });
    }

    this.pendingCandidate = null;
    if (this.consecutiveMisses >= 4) {
      this.trackingState = 'off_script';
      return this.makeCue({
        matchedText: '',
        confidence: bestEval.score,
        offScript: true,
      });
    }

    // Stay calm in tracking state until sustained unmatched speech (>= 4 consecutive misses)
    if (this.trackingState !== 'off_script') {
      this.trackingState = 'tracking';
    }
    return this.makeCue({
      matchedText: '',
      confidence: bestEval.score,
      offScript: this.trackingState === 'off_script',
    });
  }
}
