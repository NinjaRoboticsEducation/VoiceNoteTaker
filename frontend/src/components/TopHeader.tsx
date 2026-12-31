import React from 'react';
import {
  Globe,
  HelpCircle,
  Menu,
  Mic,
  MonitorPlay,
  Power,
  Settings,
  Sparkles,
  Wand2,
} from 'lucide-react';
import { SUPPORTED_LOCALES, UILocale, useI18n } from '@/i18n';
import voiceNoteTakerLogo from '@/assets/voicenotetaker-logo.png';
import type { AIMode, AppView, HealthStatus } from '@/types/api';

interface TopHeaderProps {
  activeView: AppView;
  onNavigate: (view: AppView) => void;
  onOpenOnboarding: () => void;
  onOpenPowerOff: () => void;
  onToggleSidebar: () => void;
  health: HealthStatus | null;
  aiMode: AIMode;
  onUiLanguageChange: (locale: UILocale) => void;
}

export const TopHeader: React.FC<TopHeaderProps> = ({
  activeView,
  onNavigate,
  onOpenOnboarding,
  onOpenPowerOff,
  onToggleSidebar,
  health,
  aiMode,
  onUiLanguageChange,
}) => {
  const { locale, setLocale, t } = useI18n();

  const handleLocaleChange = (nextLocale: UILocale) => {
    setLocale(nextLocale);
    onUiLanguageChange(nextLocale);
  };

  const renderStatusPill = () => {
    if (!health) {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#243247] px-2.5 py-1 text-xs font-medium text-[#a8dadc]">
          <span className="h-2 w-2 rounded-full bg-[#a8dadc]" aria-hidden="true" />
          <span className="hidden md:inline">{t('status.checking')}</span>
        </span>
      );
    }

    if (aiMode === 'cloud') {
      const configured = Boolean(health.cloud?.configured);
      return (
        <span
          className={`inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 text-xs font-medium ${
            configured ? 'bg-[#a8dadc]/20 text-[#a8dadc]' : 'bg-[#fdf5eb]/15 text-[#f6d3a5]'
          }`}
        >
          <span
            className={`h-2 w-2 rounded-full ${configured ? 'bg-[#a8dadc]' : 'bg-[#f6d3a5]'}`}
            aria-hidden="true"
          />
          <span className="hidden md:inline">{t('status.cloudReady')}</span>
        </span>
      );
    }

    const llmStatus = health.llm?.status;
    const whisperStatus = health.whisper?.status;
    const isLocalLoading = llmStatus === 'loading' || whisperStatus === 'loading';

    if (aiMode === 'hybrid') {
      if (isLocalLoading) {
        return (
          <span
            role="status"
            data-testid="status-pill-loading"
            className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#fdf5eb]/15 px-2.5 py-1 text-xs font-medium text-[#f6d3a5]"
            title={`LLM: ${llmStatus ?? 'unknown'} · Whisper: ${whisperStatus ?? 'unknown'}`}
          >
            <span
              className="h-2 w-2 rounded-full bg-[#f6d3a5] motion-safe:animate-pulse"
              aria-hidden="true"
            />
            <span className="hidden md:inline">{t('status.localLoading')}</span>
          </span>
        );
      }
      return (
        <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#a8dadc]/20 px-2.5 py-1 text-xs font-medium text-[#a8dadc]">
          <span className="h-2 w-2 rounded-full bg-[#a8dadc]" aria-hidden="true" />
          <span className="hidden md:inline">{t('status.hybridReady')}</span>
        </span>
      );
    }

    if (isLocalLoading) {
      return (
        <span
          role="status"
          data-testid="status-pill-loading"
          className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#fdf5eb]/15 px-2.5 py-1 text-xs font-medium text-[#f6d3a5]"
          title={`LLM: ${llmStatus ?? 'unknown'} · Whisper: ${whisperStatus ?? 'unknown'}`}
        >
          <span
            className="h-2 w-2 rounded-full bg-[#f6d3a5] motion-safe:animate-pulse"
            aria-hidden="true"
          />
          <span className="hidden md:inline">{t('status.localLoading')}</span>
        </span>
      );
    }

    const llmOk = llmStatus === 'ok' || llmStatus === 'ready' || llmStatus === 'healthy';
    const whisperOk =
      whisperStatus === 'ok' ||
      whisperStatus === 'ready' ||
      whisperStatus === 'healthy';
    const localReady = Boolean(llmOk && whisperOk);
    return (
      <span
        className={`inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 text-xs font-medium ${
          localReady
            ? 'bg-[#a8dadc]/20 text-[#a8dadc]'
            : 'bg-[#fdf5eb]/15 text-[#f6d3a5]'
        }`}
        title={`${t('status.sharedLlama')} · ${t('status.whisperSafe')}`}
      >
        <span
          className={`h-2 w-2 rounded-full ${localReady ? 'bg-[#a8dadc]' : 'bg-[#f6d3a5]'}`}
          aria-hidden="true"
        />
        <span className="hidden md:inline">
          {localReady ? t('status.localReady') : t('status.localPartial')}
        </span>
      </span>
    );
  };

  const navItems: { id: AppView; label: string; icon: React.ReactNode }[] = [
    { id: 'home', label: t('nav.home'), icon: <Sparkles className="h-3.5 w-3.5" aria-hidden="true" /> },
    { id: 'studio', label: t('nav.studio'), icon: <Mic className="h-3.5 w-3.5" aria-hidden="true" /> },
    { id: 'teleprompter', label: t('nav.teleprompter'), icon: <MonitorPlay className="h-3.5 w-3.5" aria-hidden="true" /> },
    { id: 'ask-wiki', label: t('nav.askWiki'), icon: <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" /> },
  ];

  return (
    <header className="sticky top-0 z-30 flex h-14 w-full items-center justify-between border-b border-white/10 bg-[#1a2332] px-3 text-[#f1faee] sm:px-5">
      <div className="flex h-full items-center gap-2.5">
        <button
          type="button"
          onClick={onToggleSidebar}
          className="inline-flex h-8 w-8 items-center justify-center rounded-[4px] text-[#f1faee]/80 hover:bg-[#243247] hover:text-white lg:hidden"
          aria-label={t('nav.toggleSidebar')}
        >
          <Menu className="h-4 w-4" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => onNavigate('home')}
          className="flex h-full items-center gap-2.5 rounded-[4px] px-1.5 py-0 text-left hover:bg-[#243247]"
        >
          <img
            src={voiceNoteTakerLogo}
            alt=""
            aria-hidden="true"
            className="my-[5px] h-[calc(100%-10px)] w-auto shrink-0 object-contain"
          />
          <span className="font-heading text-xl font-bold leading-none tracking-tight text-white sm:text-2xl">
            {t('app.name')}
          </span>
        </button>

        <nav className="ml-3 hidden items-center gap-1 md:flex" aria-label="Primary">
          {navItems.map((item) => {
            const isActive = activeView === item.id || (activeView === 'note' && item.id === 'home');
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  isActive
                    ? 'bg-[#2d8b8b] text-white'
                    : 'text-[#f1faee]/80 hover:bg-[#243247] hover:text-white'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="flex items-center gap-2">
        {renderStatusPill()}

        <div className="relative flex items-center rounded-[4px] border border-white/15 bg-[#243247] px-2 py-1">
          <Globe className="mr-1.5 h-3.5 w-3.5 text-[#a8dadc]" aria-hidden="true" />
          <label htmlFor="ui-language-switcher" className="visually-hidden">
            {t('languages.uiLabel')}
          </label>
          <select
            id="ui-language-switcher"
            value={locale}
            onChange={(e) => handleLocaleChange(e.target.value as UILocale)}
            className="bg-transparent text-xs font-medium text-white focus:outline-none"
          >
            {SUPPORTED_LOCALES.map((loc) => (
              <option key={loc.code} value={loc.code} className="bg-[#1a2332] text-white">
                {loc.label}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={onOpenOnboarding}
          title={t('nav.setupWizard')}
          aria-label={t('nav.setupWizard')}
          className="inline-flex h-8 items-center gap-1 rounded-[4px] border border-white/15 bg-[#243247] px-2 text-xs font-medium text-[#f1faee] hover:bg-[#2d8b8b] hover:text-white"
        >
          <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden xl:inline">{t('nav.setupWizard')}</span>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('settings')}
          aria-current={activeView === 'settings' ? 'page' : undefined}
          aria-label={t('nav.settings')}
          title={t('nav.settings')}
          className={`inline-flex h-8 w-8 items-center justify-center rounded-[4px] transition-colors ${
            activeView === 'settings'
              ? 'bg-[#2d8b8b] text-white'
              : 'text-[#f1faee]/85 hover:bg-[#243247] hover:text-white'
          }`}
        >
          <Settings className="h-4 w-4" aria-hidden="true" />
        </button>

        <span className="mx-0.5 h-5 w-px bg-white/15" aria-hidden="true" />

        <button
          type="button"
          data-testid="top-power-off-btn"
          onClick={onOpenPowerOff}
          aria-label={t('powerOff.buttonLabel')}
          title={t('powerOff.buttonLabel')}
          className="inline-flex h-8 w-8 items-center justify-center rounded-[4px] text-[#f1faee]/80 transition-colors hover:bg-[#b84a39]/20 hover:text-[#ffb4a2] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#ffb4a2]"
        >
          <Power className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
};
