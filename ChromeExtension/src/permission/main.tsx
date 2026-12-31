import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CheckCircle2, Mic, ShieldCheck, XCircle } from 'lucide-react';
import { I18nProvider, SUPPORTED_LOCALES, useI18n, type UILocale } from '../i18n';
import '../styles/index.css';

type PermState = 'idle' | 'requesting' | 'granted' | 'denied';

const PermissionHelperApp: React.FC = () => {
  const { locale, setLocale, t } = useI18n();
  const [state, setState] = useState<PermState>('idle');
  const [errorDetail, setErrorDetail] = useState<string | null>(null);

  const handleEnableMicrophone = async () => {
    setState('requesting');
    setErrorDetail(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Release tracks immediately after permission is granted
      stream.getTracks().forEach((track) => track.stop());
      setState('granted');
      // Auto-close helper tab gently after user sees confirmation
      window.setTimeout(() => {
        try {
          window.close();
        } catch {
          // User can close manually if browser blocks close()
        }
      }, 1500);
    } catch (err) {
      setState('denied');
      setErrorDetail(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#1a2332] p-6 text-[#1a2332]">
      <div className="w-full max-w-md overflow-hidden rounded-[12px] border border-white/15 bg-[#f1faee] shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 bg-[#243247] px-5 py-3.5 text-[#f1faee]">
          <div className="flex items-center gap-2.5">
            <img
              src="./assets/voicenotetaker-logo.png"
              alt="VoiceNoteTaker"
              className="h-7 w-7 rounded-[6px] object-contain"
            />
            <span className="font-heading text-sm font-bold">{t('app.name')}</span>
          </div>
          <select
            aria-label={t('header.uiLanguage')}
            value={locale}
            onChange={(e) => setLocale(e.target.value as UILocale)}
            className="rounded-[5px] border border-white/15 bg-[#1a2332] px-2 py-1 text-[11px] font-medium text-[#f1faee]"
          >
            {SUPPORTED_LOCALES.map((loc) => (
              <option key={loc.code} value={loc.code}>
                {loc.shortLabel}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-4 p-6 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#2d8b8b]/12 text-[#2d8b8b]">
            {state === 'granted' ? (
              <CheckCircle2 className="h-7 w-7 text-[#237171]" aria-hidden="true" />
            ) : state === 'denied' ? (
              <XCircle className="h-7 w-7 text-[#c93b3b]" aria-hidden="true" />
            ) : (
              <Mic className="h-7 w-7" aria-hidden="true" />
            )}
          </div>

          <div className="space-y-1.5">
            <h1 className="font-heading text-lg font-bold text-[#1a2332]">
              {t('permission.title')}
            </h1>
            <p className="text-xs leading-relaxed text-[#4a5b6c]">
              {state === 'granted'
                ? t('permission.grantedDesc')
                : state === 'denied'
                  ? t('permission.deniedDesc')
                  : t('permission.description')}
            </p>
          </div>

          {errorDetail && (
            <p className="rounded-[6px] border border-[#c93b3b]/25 bg-[#c93b3b]/8 px-3 py-2 font-mono text-[11px] text-[#9c2828]">
              {errorDetail}
            </p>
          )}

          {state === 'granted' ? (
            <button
              type="button"
              onClick={() => window.close()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-[7px] bg-[#2d8b8b] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#237171]"
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              {t('permission.closeTabBtn')}
            </button>
          ) : (
            <button
              type="button"
              disabled={state === 'requesting'}
              onClick={handleEnableMicrophone}
              className="inline-flex w-full items-center justify-center gap-2 rounded-[7px] bg-[#2d8b8b] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#237171] disabled:opacity-55"
            >
              <Mic className="h-4 w-4" aria-hidden="true" />
              {state === 'requesting'
                ? t('permission.requestingBtn')
                : t('permission.enableBtn')}
            </button>
          )}

          <div className="flex items-start gap-2 rounded-[7px] border border-[#2d8b8b]/25 bg-white px-3 py-2 text-left text-[11px] text-[#4a5b6c]">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#2d8b8b]" aria-hidden="true" />
            <span>{t('permission.privacyNote')}</span>
          </div>
        </div>
      </div>
    </div>
  );
};

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <I18nProvider>
        <PermissionHelperApp />
      </I18nProvider>
    </React.StrictMode>,
  );
}
