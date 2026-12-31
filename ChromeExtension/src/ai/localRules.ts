import type { Language, SavedNote, ScriptTemplate } from '../types/extension';
import { normalizeChineseScript } from '../stt/sensevoiceCleaner';

const EN_FILLERS_RE =
  /\b(?:um+|uh+|er+|ah+|eh+|hm+|you know|i mean|sort of|kind of|actually,?\s+like|like,)\b/gi;
const JA_FILLERS_RE = /(?:えー+と|ええと|あのー+|まあ、?|なんか、?|そのー+|えっと)/g;
const ZH_FILLERS_RE = /(?:那個|那个|然後|然后|就是說|就是说|嗯+|呃+|啊+|額+)/g;

const INLINE_BOLD_STAR_RE = /\*\*([^*\r\n]+?)\*\*/g;
const INLINE_BOLD_UNDER_RE = /__([^_\r\n]+?)__/g;
const PROSE_BULLET_PREFIX_RE = /^[-*+]\s+/;
const DEDICATED_CUE_PREFIX_RE =
  /^(?:(?:cue|hint|tip|note|visual|slide|b-?roll|stage\s+direction|tone|delivery|pacing)\s*[:：]|(?:提示|備註|备注|演出|ヒント|メモ|スライド)\s*[:：])/i;
const WHOLE_LINE_BRACKET_RE =
  /^(?:\[[^[\]\r\n]+\]|\([^()\r\n]+\)|【[^【】\r\n]+】|（[^（）\r\n]+）)$/;
const HR_LINE_RE = /^(?:---|\*\*\*|___)\s*$/;

function isPreservedAnnotationLine(stripped: string): boolean {
  if (!stripped) return true;
  if (stripped.startsWith('#') || stripped.startsWith('>')) return true;
  if (HR_LINE_RE.test(stripped)) return true;
  if (WHOLE_LINE_BRACKET_RE.test(stripped)) return true;
  if (DEDICATED_CUE_PREFIX_RE.test(stripped)) return true;
  return false;
}

/**
 * Mirrors `polishing_workflow.py:_clean_spoken_script_formatting()`.
 * Gently strips stray inline bold and bare prose bullets without touching headings/cues.
 */
export function cleanSpokenScriptFormatting(text: string): string {
  if (!text) return text;
  return text
    .split(/\r?\n/)
    .map((rawLine) => {
      const stripped = rawLine.trim();
      if (isPreservedAnnotationLine(stripped)) return rawLine;
      if (/^(?:\*\*[^*\r\n]+?\*\*|__[^_\r\n]+?__)$/.test(stripped)) return rawLine;
      return stripped
        .replace(PROSE_BULLET_PREFIX_RE, '')
        .replace(INLINE_BOLD_STAR_RE, '$1')
        .replace(INLINE_BOLD_UNDER_RE, '$1');
    })
    .join('\n');
}

/**
 * 0 MB deterministic Stage 1 Cleanup fallback for EN, JA, zh-Hant, zh-Hans.
 * Removes common fillers, repeated stutters, and fixes spacing while preserving 100% of facts.
 */
export function runLocalRuleCleanup(rawTranscript: string, language: Language): string {
  const input = (rawTranscript || '').trim();
  if (!input) return '';

  let text = input;
  if (language === 'en') {
    text = text.replace(EN_FILLERS_RE, ' ');
    // Collapse immediate duplicate words ("we we should" -> "we should")
    text = text.replace(/\b([a-zA-Z]+)\s+\1\b/gi, '$1');
    text = text.replace(/\s+([,.!?;:])/g, '$1');
    text = text.replace(/[ \t]{2,}/g, ' ').trim();
    text = text.replace(/([.!?])\s+([a-z])/g, (_m, p, ch: string) => `${p} ${ch.toUpperCase()}`);
    if (text.length > 0) {
      text = text[0].toUpperCase() + text.slice(1);
    }
    if (text && !/[.!?]$/.test(text)) {
      text += '.';
    }
  } else if (language === 'ja') {
    text = text.replace(JA_FILLERS_RE, '');
    text = text.replace(/[ \t]{2,}/g, ' ').replace(/、{2,}/g, '、');
    if (text && !/[。！？]$/.test(text)) {
      text += '。';
    }
  } else {
    text = text.replace(ZH_FILLERS_RE, '');
    text = text.replace(/[ \t]{2,}/g, ' ').replace(/[，、]{2,}/g, '，');
    text = normalizeChineseScript(text, language);
    if (text && !/[。！？]$/.test(text)) {
      text += '。';
    }
  }

  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitSentences(text: string): string[] {
  const parts = text
    .split(/(?<=[.!?。！？])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : text.trim() ? [text.trim()] : [];
}

/**
 * 0 MB deterministic Stage 2 Structuring fallback distributing sentences evenly
 * across the chosen template's section headings (or custom outline lines).
 */
export function runLocalRuleStructure(
  cleanedDraft: string,
  template: ScriptTemplate,
  language: Language,
  customOutline = '',
): string {
  const body = (cleanedDraft || '').trim();
  if (!body) return '';

  const customSections = customOutline
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*+#\d.]+\s*/, '').trim())
    .filter(Boolean);

  const sections =
    template.id === 'custom' && customSections.length > 0
      ? customSections
      : template.sections.length > 0
        ? template.sections
        : ['Opening Hook', 'Main Story & Key Points', 'Closing Takeaway'];

  const sentences = splitSentences(runLocalRuleCleanup(body, language));
  if (sentences.length === 0) return '';

  const buckets: string[][] = sections.map(() => []);
  sentences.forEach((sent, idx) => {
    const bucketIdx = Math.min(
      sections.length - 1,
      Math.floor((idx * sections.length) / sentences.length),
    );
    buckets[bucketIdx].push(sent);
  });

  const joiner = language === 'en' ? ' ' : '';
  const blocks: string[] = [];
  sections.forEach((sectionTitle, idx) => {
    const lines = buckets[idx];
    if (lines.length === 0) return;
    blocks.push(`## ${sectionTitle}\n\n${lines.join(joiner)}`);
  });

  return cleanSpokenScriptFormatting(blocks.join('\n\n'));
}

/**
 * Deterministic extractive Q&A / fallback summary when no cloud or Nano AI is active.
 */
export function runLocalRuleAsk(
  prompt: string,
  notes: ReadonlyArray<SavedNote>,
): string {
  if (notes.length === 0) {
    return 'No saved notes available yet. Record and save a script first.';
  }
  const tokens = prompt
    .toLowerCase()
    .split(/[\s,.;:!?()]+/)
    .filter((t) => t.length >= 2);

  const scored = notes.map((note) => {
    const hay = `${note.title} ${note.summary} ${note.tags.join(' ')} ${note.finalScript}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 1;
    }
    return { note, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored.filter((item) => item.score > 0).slice(0, 3);
  const chosen = top.length > 0 ? top : scored.slice(0, 2);

  const lines = chosen.map(({ note }) => {
    const dateShort = note.date.slice(0, 10);
    const snippet = (note.summary || note.finalScript.slice(0, 180)).trim();
    return `- ${snippet} [${note.title}, ${dateShort}]`;
  });

  return (
    'Local keyword summary from your saved notes (add a Gemini/OpenAI key or enable Chrome Built-in AI for richer synthesis):\n\n' +
    lines.join('\n')
  );
}

/**
 * Deterministic offline wiki reference synthesis matching desktop `wiki/service.py`.
 */
export function runLocalRuleWikiSynthesis(
  note: Pick<SavedNote, 'title' | 'summary' | 'finalScript'>,
  sourceId: string,
): string {
  const overview = (note.summary || note.title).trim();
  const excerpt = note.finalScript.trim();
  return (
    `## Overview\n\n` +
    `${overview} [^${sourceId}]\n\n` +
    `## Script Content\n\n` +
    `${excerpt} [^${sourceId}]`
  );
}
