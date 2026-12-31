import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, Radio, Sparkles } from 'lucide-react';
import { useI18n } from './i18n';
import { resolveActiveModelLabel } from './ai/router';
import { listTemplates } from './ai/templates';
import {
  checkLocalWikiPermission,
  disconnectLocalWiki,
  isFileSystemAccessSupported,
  pickLocalWikiDirectory,
  requestLocalWikiPermission,
  scaffoldLocalWiki,
  syncNotesToLocalWiki,
  writeWikiReferenceToLocalWiki,
} from './storage/localWikiFs';
import {
  listNotes,
  listWikiPages,
  loadDirectoryHandle,
} from './storage/notesDb';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from './storage/settingsStore';
import { getModelStoreStatus } from './stt/modelStore';
import type {
  AppTab,
  ExtensionSettings,
  Language,
  LocalWikiStatus,
  ModelStoreStatus,
  NotesSubTab,
  SavedNote,
  ScriptTemplate,
  WikiReferencePage,
} from './types/extension';
import { NotesWikiView } from './components/NotesWikiView';
import { SidePanelHeader } from './components/SidePanelHeader';
import { StudioView } from './components/StudioView';
import { TeleprompterView } from './components/TeleprompterView';

const INITIAL_MODEL_STATUS: ModelStoreStatus = {
  state: 'not_installed',
  modelVersion: '2024-07-17',
  storageBackend: 'opfs',
  modelBytes: 0,
  tokensBytes: 0,
  totalBytes: 239_569_852,
  downloadedBytes: 0,
  progressPct: 0,
};

export const App: React.FC = () => {
  const { locale, t } = useI18n();
  const [activeTab, setActiveTab] = useState<AppTab>('studio');
  const [notesSubTab, setNotesSubTab] = useState<NotesSubTab>('library');

  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [templates, setTemplates] = useState<ScriptTemplate[]>([]);
  const [notes, setNotes] = useState<SavedNote[]>([]);
  const [wikiPages, setWikiPages] = useState<WikiReferencePage[]>([]);
  const [modelStatus, setModelStatus] = useState<ModelStoreStatus>(INITIAL_MODEL_STATUS);

  const dirHandleRef = useRef<FileSystemDirectoryHandle | null>(null);
  const [localWikiStatus, setLocalWikiStatus] = useState<LocalWikiStatus>({
    enabled: false,
    connected: false,
    supported: isFileSystemAccessSupported(),
    permissionState: isFileSystemAccessSupported() ? 'prompt' : 'unsupported',
    folderName: '',
    displayPath: '',
  });

  // Handoff state when launching Teleprompter from Studio or Notes Wiki
  const [teleprompterPayload, setTeleprompterPayload] = useState<{
    script: string;
    title: string;
    language: Language;
  } | null>(null);

  const refreshLibrary = useCallback(async () => {
    const [nextNotes, nextWiki] = await Promise.all([listNotes(), listWikiPages()]);
    setNotes(nextNotes);
    setWikiPages(nextWiki);
    return { nextNotes, nextWiki };
  }, []);

  // Initial hydration on Side Panel mount
  useEffect(() => {
    let active = true;
    (async () => {
      const [loadedSettings, loadedTemplates, loadedModel] = await Promise.all([
        loadSettings(),
        listTemplates(),
        getModelStoreStatus(),
      ]);
      if (!active) return;
      setSettings(loadedSettings);
      setTemplates(loadedTemplates);
      setModelStatus(loadedModel);

      await refreshLibrary();

      // Check persisted FileSystemDirectoryHandle permission state (Catch #5)
      try {
        const savedHandle = await loadDirectoryHandle();
        if (!active) return;
        if (savedHandle) {
          dirHandleRef.current = savedHandle;
          const perm = await checkLocalWikiPermission(savedHandle);
          setLocalWikiStatus({
            enabled: true,
            connected: perm === 'granted',
            supported: isFileSystemAccessSupported(),
            permissionState: perm,
            folderName: savedHandle.name,
            displayPath: loadedSettings.localWikiFolderPath || savedHandle.name,
          });
        }
      } catch {
        // IndexedDB handle unavailable in restricted contexts
      }
    })();

    return () => {
      active = false;
    };
  }, [refreshLibrary]);

  // Keep persisted uiLanguage aligned with header switcher
  useEffect(() => {
    setSettings((prev) => (prev.uiLanguage === locale ? prev : { ...prev, uiLanguage: locale }));
  }, [locale]);

  const handleUpdateSettings = useCallback((patch: Partial<ExtensionSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      void saveSettings(patch);
      return next;
    });
  }, []);

  const handleEnableLocalWiki = async () => {
    try {
      const handle = await pickLocalWikiDirectory();
      dirHandleRef.current = handle;
      await scaffoldLocalWiki(handle);
      const { nextNotes } = await refreshLibrary();
      await syncNotesToLocalWiki(handle, nextNotes);
      const nowIso = new Date().toISOString();
      const suggestedPath = `/Users/YOU/Documents/${handle.name}`;
      handleUpdateSettings({
        localWikiEnabled: true,
        localWikiFolderPath: settings.localWikiFolderPath || suggestedPath,
      });
      setLocalWikiStatus({
        enabled: true,
        connected: true,
        supported: true,
        permissionState: 'granted',
        folderName: handle.name,
        displayPath: settings.localWikiFolderPath || suggestedPath,
        lastSyncedAt: nowIso,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setLocalWikiStatus((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const handleReconnectLocalWiki = async () => {
    const handle = dirHandleRef.current;
    if (!handle) {
      await handleEnableLocalWiki();
      return;
    }
    const perm = await requestLocalWikiPermission(handle);
    if (perm === 'granted') {
      const { nextNotes } = await refreshLibrary();
      await syncNotesToLocalWiki(handle, nextNotes);
      setLocalWikiStatus((prev) => ({
        ...prev,
        connected: true,
        permissionState: 'granted',
        lastSyncedAt: new Date().toISOString(),
        error: undefined,
      }));
    } else {
      setLocalWikiStatus((prev) => ({
        ...prev,
        connected: false,
        permissionState: perm,
      }));
    }
  };

  const handleDisconnectLocalWiki = async () => {
    await disconnectLocalWiki();
    dirHandleRef.current = null;
    handleUpdateSettings({ localWikiEnabled: false });
    setLocalWikiStatus({
      enabled: false,
      connected: false,
      supported: isFileSystemAccessSupported(),
      permissionState: isFileSystemAccessSupported() ? 'prompt' : 'unsupported',
      folderName: '',
      displayPath: '',
    });
  };

  const handleSyncLocalWikiNow = async (): Promise<{
    written: number;
    skippedExisting: number;
  } | null> => {
    const handle = dirHandleRef.current;
    if (!handle || localWikiStatus.permissionState !== 'granted') return null;
    try {
      const { nextNotes, nextWiki } = await refreshLibrary();
      const res = await syncNotesToLocalWiki(handle, nextNotes);
      for (const page of nextWiki) {
        await writeWikiReferenceToLocalWiki(handle, page, nextWiki);
      }
      setLocalWikiStatus((prev) => ({
        ...prev,
        lastSyncedAt: new Date().toISOString(),
        error: undefined,
      }));
      return res;
    } catch (err) {
      setLocalWikiStatus((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : String(err),
      }));
      return null;
    }
  };

  const handleNoteSaved = async (saved: SavedNote) => {
    await refreshLibrary();
    // Immutable raw sync to Local Notes Wiki if enabled and granted
    if (dirHandleRef.current && localWikiStatus.permissionState === 'granted') {
      try {
        await syncNotesToLocalWiki(dirHandleRef.current, [saved]);
        setLocalWikiStatus((prev) => ({
          ...prev,
          lastSyncedAt: new Date().toISOString(),
        }));
      } catch (err) {
        setLocalWikiStatus((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  };

  const handleNoteIngested = async (_note: SavedNote, wikiPage: WikiReferencePage) => {
    const { nextWiki } = await refreshLibrary();
    if (dirHandleRef.current && localWikiStatus.permissionState === 'granted') {
      try {
        await writeWikiReferenceToLocalWiki(dirHandleRef.current, wikiPage, nextWiki);
        setLocalWikiStatus((prev) => ({
          ...prev,
          lastSyncedAt: new Date().toISOString(),
        }));
      } catch (err) {
        setLocalWikiStatus((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  };

  const handleLaunchTeleprompter = (script: string, title: string, language: Language) => {
    setTeleprompterPayload({ script, title, language });
    setActiveTab('teleprompter');
  };

  const handleOpenSettings = () => {
    setNotesSubTab('settings');
    setActiveTab('notes');
  };

  const tierReady =
    settings.aiTier === 'local_free' ||
    (settings.aiTier === 'gemini' && Boolean(settings.geminiApiKey.trim())) ||
    (settings.aiTier === 'openai' && Boolean(settings.openaiApiKey.trim()));

  return (
    <div className="sidepanel-shell">
      <SidePanelHeader
        tierBadgeLabel={resolveActiveModelLabel(settings)}
        tierBadgeReady={tierReady}
        onOpenSettings={handleOpenSettings}
      />

      {/* Lean v1.0: Strictly 3 Primary Tabs */}
      <nav
        aria-label={t('header.primaryTabs')}
        className="grid shrink-0 grid-cols-3 border-b border-[#1a2332]/12 bg-white px-1.5 pt-1"
      >
        {(
          [
            { id: 'studio' as AppTab, label: t('tabs.studio'), icon: Sparkles },
            { id: 'teleprompter' as AppTab, label: t('tabs.teleprompter'), icon: Radio },
            { id: 'notes' as AppTab, label: t('tabs.wiki'), icon: BookOpen },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                if (tab.id === 'notes' && activeTab !== 'notes') {
                  setNotesSubTab('library');
                }
                setActiveTab(tab.id);
              }}
              className={`flex items-center justify-center gap-1 border-b-2 px-1.5 py-2 text-[11px] font-semibold transition ${
                active
                  ? 'border-[#2d8b8b] text-[#1a2332]'
                  : 'border-transparent text-[#4a5b6c] hover:text-[#1a2332]'
              }`}
            >
              <Icon
                className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-[#2d8b8b]' : 'text-[#4a5b6c]'}`}
                aria-hidden="true"
              />
              <span className="truncate">{tab.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Main Content */}
      <main className="min-h-0 flex-1 overflow-y-auto">
        {activeTab === 'studio' && (
          <StudioView
            settings={settings}
            templates={templates}
            modelStatus={modelStatus}
            onTemplatesChange={(next) => setTemplates(next)}
            onNoteSaved={handleNoteSaved}
            onLaunchTeleprompter={handleLaunchTeleprompter}
            onOpenSettings={handleOpenSettings}
          />
        )}

        {activeTab === 'teleprompter' && (
          <div className="h-full min-h-0">
            <TeleprompterView
              notes={notes}
              settings={settings}
              modelStatus={modelStatus}
              initialScript={teleprompterPayload?.script}
              initialTitle={teleprompterPayload?.title}
              initialLanguage={teleprompterPayload?.language}
              onUpdateSettings={handleUpdateSettings}
              onOpenOfflineSettings={handleOpenSettings}
            />
          </div>
        )}

        {activeTab === 'notes' && (
          <NotesWikiView
            notes={notes}
            wikiPages={wikiPages}
            settings={settings}
            modelStatus={modelStatus}
            localWikiStatus={localWikiStatus}
            initialSubTab={notesSubTab}
            onSubTabChange={setNotesSubTab}
            onUpdateSettings={handleUpdateSettings}
            onModelStatusChange={setModelStatus}
            onNotesChanged={async () => {
              await refreshLibrary();
            }}
            onNoteIngested={handleNoteIngested}
            onLaunchTeleprompter={handleLaunchTeleprompter}
            onEnableLocalWiki={handleEnableLocalWiki}
            onReconnectLocalWiki={handleReconnectLocalWiki}
            onDisconnectLocalWiki={handleDisconnectLocalWiki}
            onSyncLocalWikiNow={handleSyncLocalWikiNow}
          />
        )}
      </main>
    </div>
  );
};

export default App;
