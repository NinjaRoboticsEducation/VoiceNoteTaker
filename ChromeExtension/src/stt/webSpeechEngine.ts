import type { Language } from '../types/extension';
import { normalizeChineseScript } from './sensevoiceCleaner';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike extends Event {
  error: string;
  message?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isWebSpeechSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

const WEB_SPEECH_LANG_MAP: Record<Language, string> = {
  en: 'en-US',
  ja: 'ja-JP',
  'zh-Hant': 'zh-TW',
  'zh-Hans': 'zh-CN',
};

export interface WebSpeechSessionOptions {
  language: Language;
  onTranscript: (text: string, isFinal: boolean) => void;
  onError?: (errorCode: string) => void;
  onStatusChange?: (status: 'listening' | 'stopped' | 'error') => void;
}

export interface WebSpeechSessionHandle {
  start: () => void;
  stop: () => void;
  setLanguage: (language: Language) => void;
}

/**
 * Zero-download browser Web Speech API fallback so presenters can speak immediately
 * before downloading the ~228 MB offline SenseVoice-Small (INT8) WASM model.
 */
export function createWebSpeechSession(
  opts: WebSpeechSessionOptions,
): WebSpeechSessionHandle {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) {
    return {
      start: () => {
        opts.onStatusChange?.('error');
        opts.onError?.('web-speech-unsupported');
      },
      stop: () => {},
      setLanguage: () => {},
    };
  }

  let recognition: SpeechRecognitionLike | null = null;
  let running = false;
  let currentLang: Language = opts.language;

  const createInstance = (): SpeechRecognitionLike => {
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = WEB_SPEECH_LANG_MAP[currentLang] ?? 'en-US';

    rec.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const raw = res[0]?.transcript?.trim() ?? '';
        if (!raw) continue;
        const normalized = normalizeChineseScript(raw, currentLang);
        opts.onTranscript(normalized, Boolean(res.isFinal));
      }
    };

    rec.onerror = (event) => {
      const code = event.error || 'unknown';
      // Benign silence/abort events shouldn't kill continuous listening
      if (code === 'no-speech' || code === 'aborted') {
        return;
      }
      opts.onError?.(code);
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        running = false;
        opts.onStatusChange?.('error');
      }
    };

    rec.onend = () => {
      if (running) {
        try {
          rec.lang = WEB_SPEECH_LANG_MAP[currentLang] ?? 'en-US';
          rec.start();
        } catch {
          // Ignore rapid restart errors
        }
      } else {
        opts.onStatusChange?.('stopped');
      }
    };

    return rec;
  };

  return {
    start() {
      if (running) return;
      running = true;
      recognition = createInstance();
      try {
        recognition.start();
        opts.onStatusChange?.('listening');
      } catch {
        running = false;
        opts.onStatusChange?.('error');
        opts.onError?.('start-failed');
      }
    },
    stop() {
      if (!running) return;
      running = false;
      try {
        recognition?.stop();
      } catch {
        // ignore
      }
      recognition = null;
      opts.onStatusChange?.('stopped');
    },
    setLanguage(nextLang: Language) {
      currentLang = nextLang;
      if (running && recognition) {
        recognition.lang = WEB_SPEECH_LANG_MAP[nextLang] ?? 'en-US';
        try {
          recognition.stop();
        } catch {
          // onend auto-restarts with new lang
        }
      }
    },
  };
}
