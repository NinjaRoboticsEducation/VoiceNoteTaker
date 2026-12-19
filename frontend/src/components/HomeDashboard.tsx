import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock3,
  FileText,
  Mic,
  MonitorPlay,
  RefreshCw,
  Send,
  Sparkles,
  Wand2,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import type { AIMode, SavedNoteSummary, SpeakingLanguage } from '@/types/api';

interface HomeDashboardProps {
  notes: SavedNoteSummary[];
  unIngestedCount: number;
  speakingLanguage: SpeakingLanguage;
  onSpeakingLanguageChange: (lang: SpeakingLanguage) => void;
  aiMode: AIMode;
  onStartRecording: () => void;
  onOpenNote: (noteId: string) => void;
  onOpenTeleprompterForNote: (noteId: string) => void;
  onQuickAskWiki: (prompt: string) => void;
  onOpenOnboarding: () => void;
  onRefreshNotes: () => void;
  isRefreshingNotes?: boolean;
}

const SPEAKING_LANGUAGES: { code: SpeakingLanguage; label: string }[] = [
  { code: 'en', label: 'English (en)' },
  { code: 'ja', label: '日本語 (ja)' },
  { code: 'zh-Hant', label: '繁體中文 (zh-Hant)' },
  { code: 'zh-Hans', label: '简体中文 (zh-Hans)' },
];

export const HomeDashboard: React.FC<HomeDashboardProps> = ({
  notes,
  unIngestedCount,
  speakingLanguage,
  onSpeakingLanguageChange,
  aiMode,
  onStartRecording,
  onOpenNote,
  onOpenTeleprompterForNote,
  onQuickAskWiki,
  onOpenOnboarding,
  onRefreshNotes,
  isRefreshingNotes = false,
}) => {
  const { t } = useI18n();
  const [quickPrompt, setQuickPrompt] = useState('');

  const ingestedCount = notes.filter((n) => n.ingestion_status === 'ingested').length;

  const handleQuickSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickPrompt.trim()) return;
    onQuickAskWiki(quickPrompt.trim());
  };

  const handleQuickKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      // IME-safe submit per modern-web-guidance (isComposing || keyCode === 229)
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        return;
      }
      e.preventDefault();
      if (quickPrompt.trim()) {
        onQuickAskWiki(quickPrompt.trim());
      }
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
      <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-center">
          <div className="max-w-2xl space-y-2.5">
            <h1 className="font-heading text-2xl font-semibold text-[#1a2332]">
              {t('home.welcomeTitle')}
            </h1>
            <p className="text-sm text-[#4a5b6c]">{t('home.welcomeSubtitle')}</p>

            <div className="flex flex-wrap items-center gap-2 pt-1 text-xs font-medium text-[#1a2332]">
              <span className="rounded-[4px] bg-[#a8dadc]/35 px-2.5 py-1">
                {t('home.workflowStep1')}
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-[#4a5b6c]" aria-hidden="true" />
              <span className="hairline-border rounded-[4px] bg-[#f1faee] px-2.5 py-1">
                {t('home.workflowStep2')}
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-[#4a5b6c]" aria-hidden="true" />
              <span className="hairline-border rounded-[4px] bg-[#f1faee] px-2.5 py-1">
                {t('home.workflowStep3')}
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-[#4a5b6c]" aria-hidden="true" />
              <span className="hairline-border rounded-[4px] bg-[#f1faee] px-2.5 py-1">
                {t('home.workflowStep4')}
              </span>
            </div>
          </div>

          <div className="hairline-border flex flex-col gap-3 rounded-[8px] bg-[#f1faee] p-4 sm:min-w-[310px]">
            <div>
              <label
                htmlFor="home-speaking-lang"
                className="block font-heading text-xs font-medium text-[#1a2332]"
              >
                {t('languages.speakingLabel')}
              </label>
              <p className="mt-0.5 text-[11px] text-[#4a5b6c]">{t('languages.speakingHint')}</p>
              <select
                id="home-speaking-lang"
                value={speakingLanguage}
                onChange={(e) => onSpeakingLanguageChange(e.target.value as SpeakingLanguage)}
                className="hairline-border mt-1.5 w-full rounded-[4px] bg-[#ffffff] px-3 py-2 text-sm font-medium text-[#1a2332]"
              >
                {SPEAKING_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={onStartRecording}
              className="inline-flex items-center justify-center gap-2 rounded-[4px] bg-[#2d8b8b] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#237171]"
            >
              <Mic className="h-4 w-4" aria-hidden="true" />
              <span>{t('home.startRecordingBtn')}</span>
            </button>

            <div className="flex items-center justify-between gap-2 text-xs">
              <button
                type="button"
                onClick={() => onQuickAskWiki('')}
                className="inline-flex items-center gap-1 font-medium text-[#2d8b8b] hover:text-[#237171]"
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('home.openAskWikiBtn')}</span>
              </button>
              <button
                type="button"
                onClick={onOpenOnboarding}
                className="inline-flex items-center gap-1 font-medium text-[#4a5b6c] hover:text-[#1a2332]"
              >
                <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('home.runSetupBtn')}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {unIngestedCount > 0 && (
        <section
          aria-live="polite"
          className="flex flex-col justify-between gap-3 rounded-[8px] border border-[#b8732a]/30 bg-[#fdf5eb] px-4 py-3 text-[#8f5414] sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
            <div>
              <p className="font-heading text-sm font-semibold">
                {t('home.unIngestedBannerTitle', { count: unIngestedCount })}
              </p>
              <p className="text-xs text-[#8f5414]/90">{t('home.unIngestedBannerBody')}</p>
            </div>
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5 lg:col-span-2">
          <h2 className="font-heading text-base font-semibold text-[#1a2332]">
            {t('home.quickAskTitle')}
          </h2>
          <form onSubmit={handleQuickSubmit} className="mt-3 flex flex-col gap-2.5 sm:flex-row">
            <label htmlFor="home-quick-ask" className="visually-hidden">
              {t('home.quickAskPlaceholder')}
            </label>
            <input
              id="home-quick-ask"
              type="text"
              value={quickPrompt}
              onChange={(e) => setQuickPrompt(e.target.value)}
              onKeyDown={handleQuickKeyDown}
              placeholder={t('home.quickAskPlaceholder')}
              className="hairline-border flex-1 rounded-[4px] bg-[#ffffff] px-3 py-2 text-sm text-[#1a2332] placeholder:text-[#4a5b6c]/70"
            />
            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-sm font-medium text-white hover:bg-[#237171]"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('home.quickAskSubmit')}</span>
            </button>
          </form>
        </section>

        <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5">
          <div className="flex items-center justify-between">
            <h2 className="font-heading text-base font-semibold text-[#1a2332]">
              {t('home.vaultOverview')}
            </h2>
            <span className="rounded-[4px] bg-[#a8dadc]/35 px-2 py-0.5 text-xs font-medium text-[#1a2332]">
              {aiMode === 'local'
                ? t('settings.modeLocal')
                : aiMode === 'cloud'
                  ? t('settings.modeCloud')
                  : t('settings.modeHybrid')}
            </span>
          </div>
          <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
            <div className="hairline-border rounded-[4px] bg-[#f1faee] p-2.5">
              <dt className="text-[11px] text-[#4a5b6c]">{t('home.totalNotes')}</dt>
              <dd className="tabular-nums mt-0.5 font-heading text-lg font-semibold text-[#1a2332]">
                {notes.length}
              </dd>
            </div>
            <div className="rounded-[4px] bg-[#a8dadc]/25 p-2.5">
              <dt className="text-[11px] text-[#1a2332]">{t('home.ingestedNotes')}</dt>
              <dd className="tabular-nums mt-0.5 font-heading text-lg font-semibold text-[#1a2332]">
                {ingestedCount}
              </dd>
            </div>
            <div className="rounded-[4px] bg-[#fdf5eb] p-2.5">
              <dt className="text-[11px] text-[#8f5414]">{t('home.pendingNotes')}</dt>
              <dd className="tabular-nums mt-0.5 font-heading text-lg font-semibold text-[#8f5414]">
                {unIngestedCount}
              </dd>
            </div>
          </dl>
        </section>
      </div>

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-heading text-lg font-semibold text-[#1a2332]">
            {t('home.recentNotesTitle')}
          </h2>
          <button
            type="button"
            onClick={onRefreshNotes}
            disabled={isRefreshingNotes}
            data-testid="home-refresh-notes-btn"
            aria-label={t('common.refresh')}
            className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#ffffff] px-2.5 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/25 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isRefreshingNotes ? 'animate-spin text-[#2d8b8b]' : 'text-[#4a5b6c]'}`}
              aria-hidden="true"
            />
            <span>{t('common.refresh')}</span>
          </button>
        </div>

        {notes.length === 0 ? (
          <div className="hairline-border rounded-[8px] bg-[#ffffff] p-8 text-center">
            <FileText className="mx-auto h-8 w-8 text-[#4a5b6c]/60" aria-hidden="true" />
            <p className="mt-2 text-sm text-[#4a5b6c]">{t('sidebar.noNotes')}</p>
            <button
              type="button"
              onClick={onStartRecording}
              className="mt-4 inline-flex items-center gap-2 rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-sm font-medium text-white hover:bg-[#237171]"
            >
              <Mic className="h-4 w-4" aria-hidden="true" />
              <span>{t('home.startRecordingBtn')}</span>
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {notes.slice(0, 6).map((note) => {
              const isIngested = note.ingestion_status === 'ingested';
              return (
                <article
                  key={note.id}
                  className="hairline-border flex flex-col justify-between rounded-[8px] bg-[#ffffff] p-4"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="font-heading text-sm font-semibold text-[#1a2332]">
                        {note.title}
                      </h3>
                      {isIngested ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-[#a8dadc]/35 px-2 py-0.5 text-[11px] font-medium text-[#1a2332]">
                          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          <span>{t('status.ingested')}</span>
                        </span>
                      ) : (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-[#fdf5eb] px-2 py-0.5 text-[11px] font-medium text-[#8f5414]">
                          <Clock3 className="h-3 w-3" aria-hidden="true" />
                          <span>{t('status.notIngested')}</span>
                        </span>
                      )}
                    </div>
                    <p className="tabular-nums mt-1 text-xs text-[#4a5b6c]">
                      {note.date.slice(0, 10)} · {note.language} · {note.template_used}
                    </p>
                    {note.summary && (
                      <p className="mt-2 line-clamp-2 text-xs text-[#4a5b6c]">{note.summary}</p>
                    )}
                  </div>

                  <div className="mt-4 flex items-center gap-2 border-t border-[#1a2332]/10 pt-3">
                    <button
                      type="button"
                      onClick={() => onOpenNote(note.id)}
                      className="hairline-border flex-1 rounded-[4px] px-3 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
                    >
                      {t('home.openNote')}
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenTeleprompterForNote(note.id)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#237171]"
                    >
                      <MonitorPlay className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t('home.openTeleprompter')}</span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
