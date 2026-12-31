import type { Citation, Language, SavedNote } from '../types/extension';
import { normalizeChineseScript } from '../stt/sensevoiceCleaner';

export const CITATION_BRACKET_RE = /\[([^\[\]]+?),\s*(\d{4}-\d{2}-\d{2})\]/g;
const JA_KANA_RE = /[\u3040-\u30ff]/;
const CJK_IDEOGRAPH_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function shortDate(dateStr: string): string {
  const s = (dateStr || '').trim();
  return s.length >= 10 ? s.slice(0, 10) : s || 'unknown';
}

/**
 * Detects the language/script of a user's Ask Notes prompt (en, ja, zh-Hant, zh-Hans).
 * Matches `wiki_agent.py:detect_query_language`.
 */
export function detectQueryLanguage(
  prompt: string,
  fallbackZh: Language = 'zh-Hant',
): Language {
  const text = (prompt || '').trim();
  if (!text) return 'en';
  if (JA_KANA_RE.test(text)) return 'ja';
  if (CJK_IDEOGRAPH_RE.test(text)) {
    const asHans = normalizeChineseScript(text, 'zh-Hans');
    const asHant = normalizeChineseScript(text, 'zh-Hant');
    let tradMarkers = 0;
    let simpMarkers = 0;
    const len = Math.min(text.length, asHans.length, asHant.length);
    for (let i = 0; i < len; i++) {
      if (text[i] !== asHans[i]) tradMarkers++;
      if (text[i] !== asHant[i]) simpMarkers++;
    }
    if (tradMarkers > simpMarkers) return 'zh-Hant';
    if (simpMarkers > tradMarkers) return 'zh-Hans';
    return fallbackZh === 'zh-Hant' || fallbackZh === 'zh-Hans' ? fallbackZh : 'zh-Hant';
  }
  return 'en';
}

export interface VerifiableNote {
  id: string;
  title: string;
  date: string;
}

/**
 * Exact TypeScript port of `VoiceNoteTaker/src/voicenotetaker/agents/wiki_agent.py:verify_citations()`.
 * Verifies inline `[Title, YYYY-MM-DD]` citations against real available notes and strips
 * any hallucinated citation whose title/date does not match an actual note.
 */
export function verifyCitations(
  answer: string,
  availableNotes: ReadonlyArray<VerifiableNote | SavedNote>,
): { text: string; citations: Citation[] } {
  const byLabel = new Map<string, VerifiableNote>();
  const byTitleLower = new Map<string, VerifiableNote>();

  for (const note of availableNotes) {
    const title = String(note.title || '');
    const dateShort = shortDate(String(note.date || ''));
    const label = `[${title}, ${dateShort}]`;
    byLabel.set(label.toLowerCase(), note);
    byTitleLower.set(title.trim().toLowerCase(), note);
  }

  const verified: Citation[] = [];
  const seenIds = new Set<string>();

  const cleaned = answer.replace(
    CITATION_BRACKET_RE,
    (_fullMatch, rawTitle: string, rawDate: string) => {
      const citedTitle = rawTitle.trim();
      const citedDate = rawDate.trim();
      const candidateKey = `[${citedTitle}, ${citedDate}]`.toLowerCase();
      const note = byLabel.get(candidateKey) ?? byTitleLower.get(citedTitle.toLowerCase());
      if (!note) {
        return '';
      }
      const realTitle = String(note.title);
      const realDate = shortDate(String(note.date));
      const realLabel = `[${realTitle}, ${realDate}]`;
      const nid = String(note.id);
      if (!seenIds.has(nid)) {
        seenIds.add(nid);
        verified.push({
          note_id: nid,
          title: realTitle,
          date: realDate,
          label: realLabel,
        });
      }
      return realLabel;
    },
  );

  return {
    text: cleaned.replace(/[ \t]{2,}/g, ' ').trim(),
    citations: verified,
  };
}
