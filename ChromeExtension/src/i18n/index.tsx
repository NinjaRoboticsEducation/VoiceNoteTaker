import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import en from './en.json';
import ja from './ja.json';
import zhHans from './zh-Hans.json';
import zhHant from './zh-Hant.json';

export type UILocale = 'en' | 'ja' | 'zh-Hant' | 'zh-Hans';

export const SUPPORTED_LOCALES: { code: UILocale; label: string; shortLabel: string }[] = [
  { code: 'en', label: 'English', shortLabel: 'EN' },
  { code: 'ja', label: '日本語', shortLabel: '日本語' },
  { code: 'zh-Hant', label: '繁體中文', shortLabel: '繁中' },
  { code: 'zh-Hans', label: '简体中文', shortLabel: '簡中' },
];

type Dictionary = typeof en;

const DICTS: Record<UILocale, Dictionary> = {
  en,
  ja,
  'zh-Hant': zhHant,
  'zh-Hans': zhHans,
};

const STORAGE_KEY = 'voicenotetaker.ui_language';

function isValidLocale(val: unknown): val is UILocale {
  return val === 'en' || val === 'ja' || val === 'zh-Hant' || val === 'zh-Hans';
}

function getChromeStorageLocal(): chrome.storage.LocalStorageArea | null {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      return chrome.storage.local;
    }
  } catch {
    // Ignore outside extension context
  }
  return null;
}

function getInitialLocale(): UILocale {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isValidLocale(saved)) return saved;
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return 'en';
}

function resolveKey(dict: Dictionary, path: string): string {
  const parts = path.split('.');
  let current: unknown = dict;
  for (const part of parts) {
    if (current && typeof current === 'object' && part in current) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return path;
    }
  }
  return typeof current === 'string' ? current : path;
}

interface I18nContextValue {
  locale: UILocale;
  setLocale: (locale: UILocale) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<UILocale>(getInitialLocale);

  // Hydrate persisted UI locale from chrome.storage.local when running as MV3 extension
  useEffect(() => {
    const store = getChromeStorageLocal();
    if (!store) return;
    let active = true;
    store.get([STORAGE_KEY], (result) => {
      if (!active) return;
      const saved = result?.[STORAGE_KEY];
      if (isValidLocale(saved)) {
        setLocaleState(saved);
        try {
          window.localStorage.setItem(STORAGE_KEY, saved);
        } catch {
          // ignore
        }
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const setLocale = useCallback((next: UILocale) => {
    setLocaleState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore
    }
    const store = getChromeStorageLocal();
    if (store) {
      try {
        void store.set({ [STORAGE_KEY]: next });
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const t = useCallback(
    (key: string, vars?: Record<string, string | number>): string => {
      let text = resolveKey(DICTS[locale], key);
      if (text === key && locale !== 'en') {
        text = resolveKey(DICTS.en, key);
      }
      if (!vars) return text;
      return Object.entries(vars).reduce((acc, [varKey, val]) => {
        return acc.replaceAll(`{${varKey}}`, String(val));
      }, text);
    },
    [locale],
  );

  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return ctx;
}
