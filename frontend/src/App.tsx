import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { apiClient, formatBytes } from '@/api/client';
import { ArchiveSidebar } from '@/components/ArchiveSidebar';
import { AskWikiView } from '@/components/AskWikiView';
import { HomeDashboard } from '@/components/HomeDashboard';
import { NoteDetailView } from '@/components/NoteDetailView';
import { OnboardingWizard } from '@/components/OnboardingWizard';
import { PoweredOffScreen } from '@/components/PoweredOffScreen';
import { PowerOffModal } from '@/components/PowerOffModal';
import { SettingsView } from '@/components/SettingsView';
import { StudioRecorder } from '@/components/StudioRecorder';
import { TeleprompterView } from '@/components/TeleprompterView';
import { TopHeader } from '@/components/TopHeader';
import { UILocale, useI18n } from '@/i18n';
import type {
  AppSettings,
  AppView,
  DraftState,
  FinalizeDraftResult,
  HealthStatus,
  SavedNoteDetail,
  SavedNoteSummary,
  ShutdownResponse,
  SpeakingLanguage,
  StudioDraftEdits,
  TeleprompterOpenTarget,
} from '@/types/api';

export const App: React.FC = () => {
  const { setLocale, t } = useI18n();

  const [activeView, setActiveView] = useState<AppView>('home');
  const [sidebarOpenMobile, setSidebarOpenMobile] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [powerOffOpen, setPowerOffOpen] = useState(false);
  const [isShuttingDown, setIsShuttingDown] = useState(false);
  const [shutdownError, setShutdownError] = useState<string | null>(null);
  const [isPoweredOff, setIsPoweredOff] = useState(false);
  const [shutdownInfo, setShutdownInfo] = useState<ShutdownResponse | null>(null);

  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [notes, setNotes] = useState<SavedNoteSummary[]>([]);
  const [selectedNote, setSelectedNote] = useState<SavedNoteDetail | null>(null);
  const [activeDraft, setActiveDraft] = useState<DraftState | null>(null);
  const [studioEdits, setStudioEdits] = useState<StudioDraftEdits | null>(null);
  const [speakingLanguage, setSpeakingLanguage] = useState<SpeakingLanguage>('en');
  const [askWikiInitialPrompt, setAskWikiInitialPrompt] = useState('');
  const [teleprompterTarget, setTeleprompterTarget] = useState<TeleprompterOpenTarget | null>(null);
  const [globalToast, setGlobalToast] = useState<string | null>(null);

  const [isRefreshingNotes, setIsRefreshingNotes] = useState(false);
  const [syncOffline, setSyncOffline] = useState(false);
  const [syncRetrying, setSyncRetrying] = useState(false);
  const [syncBannerDismissed, setSyncBannerDismissed] = useState(false);
  const retryTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const poweredOffRef = useRef(false);

  const refreshNotes = useCallback(async () => {
    if (poweredOffRef.current) return;
    setIsRefreshingNotes(true);
    try {
      const list = await apiClient.listNotes();
      if (!mountedRef.current || poweredOffRef.current) return;
      setNotes(list);
      setSyncOffline(false);
      setSyncBannerDismissed(false);
    } catch {
      if (!mountedRef.current || poweredOffRef.current) return;
      setSyncOffline(true);
    } finally {
      if (mountedRef.current && !poweredOffRef.current) setIsRefreshingNotes(false);
    }
  }, []);

  const refreshHealth = useCallback(async () => {
    if (poweredOffRef.current) return;
    try {
      const h = await apiClient.getHealth();
      if (mountedRef.current && !poweredOffRef.current) setHealth(h);
    } catch {
      // keep last known health status
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    if (poweredOffRef.current) return;
    try {
      const s = await apiClient.getSettings();
      if (mountedRef.current && !poweredOffRef.current) setSettings(s);
    } catch {
      // keep last known settings
    }
  }, []);

  const refreshAll = useCallback(
    async (attempt = 0) => {
      if (poweredOffRef.current) return;
      if (retryTimerRef.current) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }

      const [healthRes, settingsRes, notesRes, draftsRes] = await Promise.allSettled([
        apiClient.getHealth(),
        apiClient.getSettings(),
        apiClient.listNotes(),
        apiClient.listDrafts(),
      ]);

      if (!mountedRef.current || poweredOffRef.current) return;

      if (healthRes.status === 'fulfilled') {
        setHealth(healthRes.value);
      }
      if (settingsRes.status === 'fulfilled') {
        const s = settingsRes.value;
        setSettings(s);
        setLocale(s.ui_language);
        setSpeakingLanguage(s.speaking_language || 'en');
        if (!s.onboarding_completed) {
          setOnboardingOpen(true);
        }
      }
      if (notesRes.status === 'fulfilled') {
        setNotes(notesRes.value);
      }
      if (draftsRes.status === 'fulfilled' && draftsRes.value.length > 0) {
        const openDraft = draftsRes.value.find((d) => d.status !== 'finalized') ?? null;
        if (openDraft) setActiveDraft(openDraft);
      }

      const failedCore =
        healthRes.status === 'rejected' ||
        settingsRes.status === 'rejected' ||
        notesRes.status === 'rejected';

      if (!failedCore) {
        setSyncOffline(false);
        setSyncRetrying(false);
        setSyncBannerDismissed(false);
        return;
      }

      // Exponential backoff: 3 retries (~1s, ~2s, ~3s = ~6s total)
      const backoffsMs = [1000, 2000, 3000];
      if (attempt < backoffsMs.length) {
        setSyncRetrying(true);
        retryTimerRef.current = window.setTimeout(() => {
          void refreshAll(attempt + 1);
        }, backoffsMs[attempt]);
      } else {
        setSyncRetrying(false);
        setSyncOffline(true);
      }
    },
    [setLocale],
  );

  useEffect(() => {
    mountedRef.current = true;
    void refreshAll(0);
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current) window.clearTimeout(retryTimerRef.current);
    };
  }, [refreshAll]);

  // Re-sync saved notes & health when user refocuses tab or returns to window
  useEffect(() => {
    const handleFocus = () => {
      if (poweredOffRef.current) return;
      void refreshNotes();
      void refreshHealth();
    };
    const handleVisibilityChange = () => {
      if (poweredOffRef.current) return;
      if (document.visibilityState === 'visible') {
        void refreshNotes();
        void refreshHealth();
      }
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [refreshNotes, refreshHealth]);

  const handleNavigate = (view: AppView) => {
    setActiveView(view);
    if (view === 'home') {
      void refreshNotes();
      void refreshHealth();
    }
  };

  const showToast = (msg: string) => {
    setGlobalToast(msg);
    window.setTimeout(() => setGlobalToast(null), 5000);
  };

  const handleUiLanguageChange = async (nextLocale: UILocale) => {
    try {
      const updated = await apiClient.patchSettings({ ui_language: nextLocale });
      setSettings(updated);
    } catch {
      // local UI language still applies immediately
    }
  };

  const handleSpeakingLanguageChange = async (lang: SpeakingLanguage) => {
    setSpeakingLanguage(lang);
    try {
      const updated = await apiClient.patchSettings({ speaking_language: lang });
      setSettings(updated);
    } catch {
      // ignore if backend offline
    }
  };

  const handleSelectNote = async (noteId: string) => {
    try {
      const detail = await apiClient.getNote(noteId);
      setSelectedNote(detail);
      setActiveView('note');
    } catch {
      // fallback if note cannot be fetched
    }
  };

  const handleDeleteNote = async (noteId: string) => {
    try {
      await apiClient.deleteNote(noteId);
      if (selectedNote?.id === noteId) {
        setSelectedNote(null);
        setActiveView('home');
      }
      if (teleprompterTarget?.note_id === noteId) {
        setTeleprompterTarget(null);
      }
      await refreshNotes();
      showToast(t('sidebar.deletedNoteToast'));
    } catch (err) {
      showToast(
        `${t('common.errorPrefix')}: ${err instanceof Error ? err.message : 'Delete failed'}`,
      );
    }
  };

  const handleStartNewRecording = async () => {
    setActiveDraft(null);
    setStudioEdits(null);
    setActiveView('studio');
    try {
      const created = await apiClient.createDraft(speakingLanguage);
      setActiveDraft(created);
    } catch {
      // StudioRecorder creates draft lazily if needed
    }
  };

  const handleOpenTeleprompterForNote = async (noteId: string) => {
    try {
      const detail = await apiClient.getNote(noteId);
      setSelectedNote(detail);
      setTeleprompterTarget({
        title: detail.title,
        script: detail.final_transcript || detail.raw_markdown,
        language: detail.language,
        note_id: detail.id,
      });
      setActiveView('teleprompter');
    } catch {
      // ignore
    }
  };

  const handleNoteFinalized = async (result: FinalizeDraftResult) => {
    setActiveDraft(null);
    setStudioEdits(null);
    setSelectedNote(result.note);
    setActiveView('note');
    await refreshNotes();
    const freedStr =
      result.deleted_audio_mb > 0
        ? `${result.deleted_audio_mb.toFixed(1)} MB`
        : formatBytes(result.deleted_audio_bytes);
    showToast(
      t('studio.saveSuccessToast', {
        title: result.note.title,
        freed: freedStr,
      }),
    );
  };

  const handleConfirmPowerOff = async () => {
    // Stop all background timers and listeners immediately to prevent error flashes
    poweredOffRef.current = true;
    if (retryTimerRef.current) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setIsShuttingDown(true);
    setShutdownError(null);
    setSyncRetrying(false);
    setSyncOffline(false);

    try {
      const info = await apiClient.shutdownSystem({ confirm: true });
      if (!mountedRef.current) return;
      setShutdownInfo(info);
      setPowerOffOpen(false);
      setIsPoweredOff(true);
    } catch (err) {
      poweredOffRef.current = false;
      if (!mountedRef.current) return;
      setShutdownError(err instanceof Error ? err.message : 'Shutdown failed');
    } finally {
      if (mountedRef.current) setIsShuttingDown(false);
    }
  };

  const handleReconnected = () => {
    poweredOffRef.current = false;
    setIsPoweredOff(false);
    setShutdownInfo(null);
    setShutdownError(null);
    setSyncOffline(false);
    setSyncRetrying(false);
    setSyncBannerDismissed(false);
    void refreshAll(0);
  };

  const unIngestedCount = notes.filter((n) => n.ingestion_status === 'not_ingested').length;

  if (isPoweredOff) {
    return (
      <PoweredOffScreen
        shutdownInfo={shutdownInfo}
        onReconnected={handleReconnected}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#f1faee] text-[#1a2332]">
      <a
        href="#main-workspace"
        className="visually-hidden focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-[4px] focus:bg-[#2d8b8b] focus:px-3 focus:py-2 focus:text-xs focus:font-medium focus:text-white"
      >
        {t('app.skipToMain')}
      </a>

      <TopHeader
        activeView={activeView}
        onNavigate={handleNavigate}
        onOpenOnboarding={() => setOnboardingOpen(true)}
        onOpenPowerOff={() => {
          setShutdownError(null);
          setPowerOffOpen(true);
        }}
        onToggleSidebar={() => setSidebarOpenMobile((o) => !o)}
        health={health}
        aiMode={settings?.ai_mode ?? 'local'}
        onUiLanguageChange={handleUiLanguageChange}
      />

      <div className="flex min-h-[calc(100vh-3.5rem)]">
        <ArchiveSidebar
          notes={notes}
          selectedNoteId={activeView === 'note' ? selectedNote?.id ?? null : null}
          isOpenMobile={sidebarOpenMobile}
          onCloseMobile={() => setSidebarOpenMobile(false)}
          onSelectNote={handleSelectNote}
          onNewNote={handleStartNewRecording}
          onRefreshNotes={() => void refreshNotes()}
          onDeleteNote={handleDeleteNote}
          isRefreshingNotes={isRefreshingNotes}
        />

        <main id="main-workspace" className="min-w-0 flex-1 overflow-y-auto">
          {syncOffline && !syncBannerDismissed && (
            <div
              role="status"
              aria-live="polite"
              data-testid="sync-offline-banner"
              className="mx-4 mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-[8px] border border-[#b8732a]/35 bg-[#fdf5eb] px-4 py-2.5 text-xs text-[#8f5414] sm:mx-6"
            >
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
                <span>
                  {syncRetrying ? t('common.syncRetrying') : t('common.syncOfflineBanner')}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setSyncBannerDismissed(false);
                    void refreshAll(0);
                  }}
                  disabled={syncRetrying}
                  className="inline-flex items-center gap-1 rounded-[4px] border border-[#b8732a]/40 bg-[#ffffff] px-2.5 py-1 text-xs font-medium text-[#8f5414] hover:bg-[#fdf5eb] disabled:opacity-60"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${syncRetrying ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{t('common.retry')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSyncBannerDismissed(true)}
                  aria-label={t('common.dismiss')}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-[#8f5414] hover:bg-[#b8732a]/15"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          {globalToast && (
            <div
              role="status"
              className="mx-4 mt-4 rounded-[8px] border border-[#2d8b8b]/30 bg-[#a8dadc]/35 px-4 py-2.5 text-xs font-medium text-[#1a2332] sm:mx-6"
            >
              {globalToast}
            </div>
          )}

          {activeView === 'home' && (
            <HomeDashboard
              notes={notes}
              unIngestedCount={unIngestedCount}
              speakingLanguage={speakingLanguage}
              onSpeakingLanguageChange={handleSpeakingLanguageChange}
              aiMode={settings?.ai_mode ?? 'local'}
              onStartRecording={handleStartNewRecording}
              onOpenNote={handleSelectNote}
              onOpenTeleprompterForNote={handleOpenTeleprompterForNote}
              onQuickAskWiki={(q) => {
                setAskWikiInitialPrompt(q);
                setActiveView('ask-wiki');
              }}
              onOpenOnboarding={() => setOnboardingOpen(true)}
              onRefreshNotes={() => void refreshNotes()}
              isRefreshingNotes={isRefreshingNotes}
            />
          )}

          {activeView === 'studio' && (
            <StudioRecorder
              draft={activeDraft}
              settings={settings}
              speakingLanguage={speakingLanguage}
              persistedEdits={studioEdits}
              onPersistedEditsChange={setStudioEdits}
              onSpeakingLanguageChange={handleSpeakingLanguageChange}
              onDraftChange={setActiveDraft}
              onNoteFinalized={handleNoteFinalized}
              onOpenTeleprompter={(target) => {
                setTeleprompterTarget(target);
                setActiveView('teleprompter');
              }}
              onRefreshSettings={() => void refreshSettings()}
            />
          )}

          {activeView === 'note' && (
            <NoteDetailView
              note={selectedNote}
              onBack={() => {
                setActiveView('home');
                void refreshNotes();
              }}
              onNoteUpdated={(updated) => {
                setSelectedNote(updated);
                setNotes((prev) =>
                  prev.map((item) =>
                    item.id === updated.id ? { ...item, ...updated } : item,
                  ),
                );
                void refreshNotes();
              }}
              onOpenTeleprompter={(target) => {
                setTeleprompterTarget(target);
                setActiveView('teleprompter');
              }}
            />
          )}

          {activeView === 'ask-wiki' && (
            <AskWikiView
              initialPrompt={askWikiInitialPrompt}
              unIngestedCount={unIngestedCount}
              speakingLanguage={speakingLanguage}
              onOpenNote={handleSelectNote}
              onOpenTeleprompter={(target) => {
                setTeleprompterTarget(target);
                setActiveView('teleprompter');
              }}
              onRemixSaved={async (note) => {
                await refreshNotes();
                setSelectedNote(note);
              }}
            />
          )}

          {activeView === 'settings' && (
            <SettingsView
              settings={settings}
              health={health}
              onSettingsUpdated={(next) => {
                setSettings(next);
                setLocale(next.ui_language);
                apiClient.getHealth().then(setHealth).catch(() => {});
              }}
              onMaintenanceDone={refreshNotes}
            />
          )}

          {activeView === 'teleprompter' && (
            <TeleprompterView
              target={teleprompterTarget}
              aiMode={settings?.ai_mode ?? 'local'}
              teleprompterProvider={settings?.task_routing?.teleprompter?.provider}
              availableNotes={notes}
              onSelectNoteForPrompter={handleOpenTeleprompterForNote}
              onExit={() => setActiveView(selectedNote ? 'note' : 'home')}
            />
          )}
        </main>
      </div>

      <OnboardingWizard
        isOpen={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        settings={settings}
        health={health}
        hardware={health?.hardware ?? null}
        onSettingsUpdated={(next) => {
          setSettings(next);
          setLocale(next.ui_language);
          apiClient.getHealth().then(setHealth).catch(() => {});
        }}
      />

      <PowerOffModal
        isOpen={powerOffOpen}
        isShuttingDown={isShuttingDown}
        shutdownError={shutdownError}
        onClose={() => {
          if (!isShuttingDown) setPowerOffOpen(false);
        }}
        onConfirmShutdown={() => void handleConfirmPowerOff()}
      />
    </div>
  );
};
export default App;
