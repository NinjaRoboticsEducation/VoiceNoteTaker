import React, { useCallback, useEffect, useState } from 'react';
import { apiClient, formatBytes } from '@/api/client';
import { ArchiveSidebar } from '@/components/ArchiveSidebar';
import { AskWikiView } from '@/components/AskWikiView';
import { HomeDashboard } from '@/components/HomeDashboard';
import { NoteDetailView } from '@/components/NoteDetailView';
import { OnboardingWizard } from '@/components/OnboardingWizard';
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
  SpeakingLanguage,
  TeleprompterOpenTarget,
} from '@/types/api';

export const App: React.FC = () => {
  const { setLocale, t } = useI18n();

  const [activeView, setActiveView] = useState<AppView>('home');
  const [sidebarOpenMobile, setSidebarOpenMobile] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);

  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [notes, setNotes] = useState<SavedNoteSummary[]>([]);
  const [selectedNote, setSelectedNote] = useState<SavedNoteDetail | null>(null);
  const [activeDraft, setActiveDraft] = useState<DraftState | null>(null);
  const [speakingLanguage, setSpeakingLanguage] = useState<SpeakingLanguage>('en');
  const [askWikiInitialPrompt, setAskWikiInitialPrompt] = useState('');
  const [teleprompterTarget, setTeleprompterTarget] = useState<TeleprompterOpenTarget | null>(null);
  const [globalToast, setGlobalToast] = useState<string | null>(null);

  const refreshNotes = useCallback(async () => {
    try {
      const list = await apiClient.listNotes();
      setNotes(list);
    } catch {
      // keep existing notes if offline
    }
  }, []);

  const refreshAll = useCallback(async () => {
    const [healthRes, settingsRes, notesRes, draftsRes] = await Promise.allSettled([
      apiClient.getHealth(),
      apiClient.getSettings(),
      apiClient.listNotes(),
      apiClient.listDrafts(),
    ]);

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
  }, [setLocale]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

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

  const handleStartNewRecording = async () => {
    setActiveDraft(null);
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

  const unIngestedCount = notes.filter((n) => n.ingestion_status === 'not_ingested').length;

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
        onNavigate={(view) => setActiveView(view)}
        onOpenOnboarding={() => setOnboardingOpen(true)}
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
        />

        <main id="main-workspace" className="min-w-0 flex-1 overflow-y-auto">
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
            />
          )}

          {activeView === 'studio' && (
            <StudioRecorder
              draft={activeDraft}
              speakingLanguage={speakingLanguage}
              onSpeakingLanguageChange={handleSpeakingLanguageChange}
              onDraftChange={setActiveDraft}
              onNoteFinalized={handleNoteFinalized}
              onOpenTeleprompter={(target) => {
                setTeleprompterTarget(target);
                setActiveView('teleprompter');
              }}
            />
          )}

          {activeView === 'note' && (
            <NoteDetailView
              note={selectedNote}
              onBack={() => setActiveView('home')}
              onNoteUpdated={(updated) => {
                setSelectedNote(updated);
                refreshNotes();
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
        hardware={health?.hardware ?? null}
        onSettingsUpdated={(next) => {
          setSettings(next);
          setLocale(next.ui_language);
          apiClient.getHealth().then(setHealth).catch(() => {});
        }}
      />
    </div>
  );
};
export default App;
