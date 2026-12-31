import React from 'react';
import { Globe, Settings2 } from 'lucide-react';
import { SUPPORTED_LOCALES, useI18n, type UILocale } from '../i18n';

export interface SidePanelHeaderProps {
  tierBadgeLabel: string;
  tierBadgeReady: boolean;
  onOpenSettings: () => void;
}

export const SidePanelHeader: React.FC<SidePanelHeaderProps> = ({
  tierBadgeLabel,
  tierBadgeReady,
  onOpenSettings,
}) => {
  const { locale, setLocale, t } = useI18n();

  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-[#1a2332] px-3 text-[#f1faee]">
      <div className="flex min-w-0 items-center gap-2">
        <img
          src="./assets/voicenotetaker-logo.png"
          alt="VoiceNoteTaker"
          className="h-7 w-7 shrink-0 rounded-[6px] object-contain"
        />
        <div className="min-w-0">
          <p className="truncate font-heading text-xs font-bold leading-tight text-white">
            {t('app.name')}
          </p>
          <button
            type="button"
            onClick={onOpenSettings}
            title={t('header.openAiSettings')}
            className={`flex max-w-full items-center gap-1 truncate text-[10px] leading-tight transition hover:underline ${
              tierBadgeReady ? 'text-[#a8dadc]' : 'text-[#f5c78b]'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                tierBadgeReady ? 'bg-[#a8dadc]' : 'bg-[#f5c78b]'
              }`}
              aria-hidden="true"
            />
            <span className="truncate">{tierBadgeLabel}</span>
          </button>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <label className="relative inline-flex items-center">
          <Globe
            className="pointer-events-none absolute left-1.5 h-3 w-3 text-[#a8dadc]"
            aria-hidden="true"
          />
          <select
            aria-label={t('header.uiLanguage')}
            value={locale}
            onChange={(e) => setLocale(e.target.value as UILocale)}
            className="rounded-[5px] border border-white/15 bg-[#243247] py-1 pl-5 pr-1.5 text-[11px] font-medium text-[#f1faee] transition hover:border-[#a8dadc]/50"
          >
            {SUPPORTED_LOCALES.map((loc) => (
              <option key={loc.code} value={loc.code}>
                {loc.shortLabel}
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          onClick={onOpenSettings}
          title={t('wiki.subTabSettings')}
          aria-label={t('wiki.subTabSettings')}
          className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] border border-white/15 bg-[#243247] text-[#a8dadc] transition hover:bg-[#2d8b8b] hover:text-white"
        >
          <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
};
