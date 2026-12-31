import type { BuiltinAiAvailability, ChromeBuiltinAiStatus, Language } from '../types/extension';

interface DownloadProgressEvent {
  loaded?: number;
  total?: number;
}

interface LanguageModelMonitor {
  addEventListener: (type: 'downloadprogress', listener: (ev: DownloadProgressEvent) => void) => void;
}

export interface LanguageModelSession {
  prompt: (input: string) => Promise<string>;
  promptStreaming?: (input: string) => AsyncIterable<string>;
  destroy?: () => void;
}

interface LanguageModelGlobal {
  availability: (opts?: Record<string, unknown>) => Promise<string>;
  create: (opts?: {
    systemPrompt?: string;
    expectedInputs?: Array<{ type: string; languages?: string[] }>;
    expectedOutputs?: Array<{ type: string; languages?: string[] }>;
    monitor?: (monitor: LanguageModelMonitor) => void;
    signal?: AbortSignal;
  }) => Promise<LanguageModelSession>;
}

interface RewriterOrSummarizerGlobal {
  availability: (opts?: Record<string, unknown>) => Promise<string>;
}

function getGlobalApi<T>(name: string): T | null {
  if (typeof globalThis === 'undefined') return null;
  const g = globalThis as unknown as Record<string, unknown>;
  return (g[name] as T | undefined) ?? null;
}

function normalizeAvailability(raw: string | undefined): BuiltinAiAvailability {
  if (raw === 'available' || raw === 'readily') return 'available';
  if (raw === 'downloadable' || raw === 'after-download') return 'downloadable';
  if (raw === 'downloading') return 'downloading';
  if (raw === 'unavailable' || raw === 'no') return 'unavailable';
  return 'unsupported';
}

/**
 * Checks availability of Chrome Built-in AI (`LanguageModel`, `Rewriter`, `Summarizer`).
 * Never calls `create()` automatically on page load (Catch #3 user-gesture compliance).
 */
export async function checkChromeBuiltinAiStatus(): Promise<ChromeBuiltinAiStatus> {
  const lm = getGlobalApi<LanguageModelGlobal>('LanguageModel');
  const rw = getGlobalApi<RewriterOrSummarizerGlobal>('Rewriter');
  const sm = getGlobalApi<RewriterOrSummarizerGlobal>('Summarizer');

  if (!lm && !rw && !sm) {
    return {
      supported: false,
      languageModelAvailability: 'unsupported',
      rewriterAvailability: 'unsupported',
      summarizerAvailability: 'unsupported',
      detail: 'Chrome Built-in AI (Gemini Nano) is not available in this browser.',
    };
  }

  let lmAvail: BuiltinAiAvailability = 'unsupported';
  let rwAvail: BuiltinAiAvailability = 'unsupported';
  let smAvail: BuiltinAiAvailability = 'unsupported';

  if (lm && typeof lm.availability === 'function') {
    try {
      lmAvail = normalizeAvailability(await lm.availability());
    } catch {
      lmAvail = 'unavailable';
    }
  }
  if (rw && typeof rw.availability === 'function') {
    try {
      rwAvail = normalizeAvailability(await rw.availability());
    } catch {
      rwAvail = 'unavailable';
    }
  }
  if (sm && typeof sm.availability === 'function') {
    try {
      smAvail = normalizeAvailability(await sm.availability());
    } catch {
      smAvail = 'unavailable';
    }
  }

  return {
    supported: lmAvail !== 'unsupported' || rwAvail !== 'unsupported' || smAvail !== 'unsupported',
    languageModelAvailability: lmAvail,
    rewriterAvailability: rwAvail,
    summarizerAvailability: smAvail,
  };
}

/**
 * Maps VoiceNoteTaker language codes to Gemini Nano supported locales.
 * Returns null for `zh-Hant`/`zh-Hans` so callers transparently use localRules.
 */
export function getChromeBuiltinAiLanguage(language: Language): string | null {
  if (language === 'en') return 'en';
  if (language === 'ja') return 'ja';
  return null;
}

export interface EnsureSessionOptions {
  systemPrompt?: string;
  language?: Language;
  onDownloadProgress?: (pct: number) => void;
  signal?: AbortSignal;
}

/**
 * Must ONLY be called inside a user gesture (button click) when status is `'downloadable'`.
 */
export async function ensureLanguageModelSession(
  opts: EnsureSessionOptions = {},
): Promise<LanguageModelSession> {
  const lm = getGlobalApi<LanguageModelGlobal>('LanguageModel');
  if (!lm || typeof lm.create !== 'function') {
    throw new Error('Chrome Built-in AI (LanguageModel) is not supported in this browser.');
  }

  const nanoLang = opts.language ? getChromeBuiltinAiLanguage(opts.language) : 'en';
  const createOpts: Parameters<LanguageModelGlobal['create']>[0] = {
    systemPrompt: opts.systemPrompt,
    signal: opts.signal,
    monitor: (monitor) => {
      if (opts.onDownloadProgress) {
        monitor.addEventListener('downloadprogress', (ev) => {
          const loaded = typeof ev.loaded === 'number' ? ev.loaded : 0;
          const total = typeof ev.total === 'number' && ev.total > 0 ? ev.total : 1;
          const pct = Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
          opts.onDownloadProgress?.(pct);
        });
      }
    },
  };

  if (nanoLang) {
    createOpts.expectedOutputs = [{ type: 'text', languages: [nanoLang] }];
  }

  return lm.create(createOpts);
}

/**
 * Attempts to run a prompt via Chrome Built-in AI ONLY if already `'available'`
 * (never triggers a surprise download outside a user gesture).
 */
export async function runChromeNanoIfReady(
  systemPrompt: string,
  userPrompt: string,
  language: Language,
  onToken?: (token: string) => void,
): Promise<string | null> {
  const nanoLang = getChromeBuiltinAiLanguage(language);
  if (!nanoLang) return null;

  const lm = getGlobalApi<LanguageModelGlobal>('LanguageModel');
  if (!lm || typeof lm.availability !== 'function') return null;

  let avail: BuiltinAiAvailability = 'unavailable';
  try {
    avail = normalizeAvailability(await lm.availability());
  } catch {
    return null;
  }
  if (avail !== 'available') return null;

  const session = await ensureLanguageModelSession({
    systemPrompt,
    language,
  });

  try {
    if (session.promptStreaming && onToken) {
      let full = '';
      for await (const chunk of session.promptStreaming(userPrompt)) {
        const piece = String(chunk || '');
        if (!piece) continue;
        // Handle cumulative vs delta chunks across Chrome versions
        if (piece.startsWith(full)) {
          const delta = piece.slice(full.length);
          full = piece;
          if (delta) onToken(delta);
        } else {
          full += piece;
          onToken(piece);
        }
      }
      return full.trim() || null;
    }
    const output = (await session.prompt(userPrompt)).trim();
    if (output && onToken) onToken(output);
    return output || null;
  } finally {
    session.destroy?.();
  }
}
