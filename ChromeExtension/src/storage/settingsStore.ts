import type { ExtensionSettings } from '../types/extension';

const SETTINGS_STORAGE_KEY = 'vnt_settings_v1';

export const DEFAULT_SETTINGS: ExtensionSettings = {
  uiLanguage: 'en',
  speakingLanguage: 'en',
  aiTier: 'local_free',
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash',
  geminiCustomModel: '',
  openaiApiKey: '',
  openaiModel: 'gpt-4o-mini',
  openaiCustomModel: '',
  sttEngine: 'auto',
  teleprompterTheme: 'navy',
  teleprompterFontSize: 24,
  teleprompterTrackingMode: 'presentation',
  teleprompterMirror: false,
  localWikiEnabled: false,
  localWikiFolderPath: '',
  localWikiMcpScriptPath: '',
  autoScrollSpeed: 1,
};

let memorySettings: ExtensionSettings = { ...DEFAULT_SETTINGS };

function hasChromeStorage(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome.storage && chrome.storage.local && chrome.storage.local.get)
  );
}

/**
 * Redacts API keys for safe display in logs, badges, or error diagnostics.
 */
export function redactSecret(secret: string): string {
  const s = (secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export async function loadSettings(): Promise<ExtensionSettings> {
  if (!hasChromeStorage()) {
    return { ...memorySettings };
  }
  try {
    const result = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    const saved = result?.[SETTINGS_STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
    if (!saved || typeof saved !== 'object') {
      return { ...DEFAULT_SETTINGS };
    }
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(
  patch: Partial<ExtensionSettings>,
): Promise<ExtensionSettings> {
  const current = await loadSettings();
  const next: ExtensionSettings = { ...current, ...patch };
  if (!hasChromeStorage()) {
    memorySettings = { ...next };
    return { ...next };
  }
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
  return { ...next };
}

export async function resetSettings(): Promise<ExtensionSettings> {
  memorySettings = { ...DEFAULT_SETTINGS };
  if (hasChromeStorage()) {
    await chrome.storage.local.remove(SETTINGS_STORAGE_KEY);
  }
  return { ...DEFAULT_SETTINGS };
}
