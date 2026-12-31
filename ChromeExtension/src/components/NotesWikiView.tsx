import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Database,
  Download,
  FolderOpen,
  KeyRound,
  Lock,
  MessageSquare,
  Play,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Unplug,
  Wand2,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  checkChromeBuiltinAiStatus,
  ensureLanguageModelSession,
} from '../ai/chromeBuiltinAi';
import { resolveGeminiModel } from '../ai/geminiClient';
import { resolveOpenAiModel } from '../ai/openaiClient';
import { runAskNotes, testAiConnection } from '../ai/router';
import { buildWikiIndexMarkdown } from '../storage/markdownFormat';
import { deleteNote, ingestNote, saveNote } from '../storage/notesDb';
import type {
  AiTier,
  AskMode,
  ChromeBuiltinAiStatus,
  Citation,
  ExtensionSettings,
  GeminiModelId,
  Language,
  LocalWikiStatus,
  ModelStoreStatus,
  NotesSubTab,
  OpenAiModelId,
  SavedNote,
  WikiReferencePage,
} from '../types/extension';
import { AiProgressBar } from './AiProgressBar';
import { ConfirmDialog } from './ConfirmDialog';
import { MarkdownReader } from './MarkdownReader';
import { McpBridgePanel } from './McpBridgePanel';
import { OfflineVoiceCard } from './OfflineVoiceCard';

export interface NotesWikiViewProps {
  notes: SavedNote[];
  wikiPages: WikiReferencePage[];
  settings: ExtensionSettings;
  modelStatus: ModelStoreStatus;
  localWikiStatus: LocalWikiStatus;
  initialSubTab: NotesSubTab;
  onSubTabChange: (tab: NotesSubTab) => void;
  onUpdateSettings: (patch: Partial<ExtensionSettings>) => void;
  onModelStatusChange: (status: ModelStoreStatus) => void;
  onNotesChanged: () => Promise<void>;
  onNoteIngested: (note: SavedNote, wikiPage: WikiReferencePage) => Promise<void>;
  onLaunchTeleprompter: (script: string, title: string, language: Language) => void;
  onEnableLocalWiki: () => Promise<void>;
  onReconnectLocalWiki: () => Promise<void>;
  onDisconnectLocalWiki: () => Promise<void>;
  onSyncLocalWikiNow: () => Promise<{ written: number; skippedExisting: number } | null>;
}

function downloadTextFile(filename: string, content: string, mime = 'text/markdown;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const NotesWikiView: React.FC<NotesWikiViewProps> = ({
  notes,
  wikiPages,
  settings,
  modelStatus,
  localWikiStatus,
  initialSubTab,
  onSubTabChange,
  onUpdateSettings,
  onModelStatusChange,
  onNotesChanged,
  onNoteIngested,
  onLaunchTeleprompter,
  onEnableLocalWiki,
  onReconnectLocalWiki,
  onDisconnectLocalWiki,
  onSyncLocalWikiNow,
}) => {
  const { t } = useI18n();
  const [subTab, setSubTab] = useState<NotesSubTab>(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  const switchSubTab = (tab: NotesSubTab) => {
    setSubTab(tab);
    onSubTabChange(tab);
  };

  // Saved Notes Library state
  const [searchQuery, setSearchQuery] = useState('');
  const [ingestFilter, setIngestFilter] = useState<'all' | 'ingested' | 'not_ingested'>('all');
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);
  const [ingestingId, setIngestingId] = useState<string | null>(null);
  const [ingestProgress, setIngestProgress] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [noteBanner, setNoteBanner] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [pendingDeleteNote, setPendingDeleteNote] = useState<SavedNote | null>(null);

  // Ask My Notes & Remix state
  const [askMode, setAskMode] = useState<AskMode>('qa');
  const [askPrompt, setAskPrompt] = useState('');
  const [askAnswer, setAskAnswer] = useState('');
  const [askCitations, setAskCitations] = useState<Citation[]>([]);
  const [askMeta, setAskMeta] = useState<string | null>(null);
  const [isAsking, setIsAsking] = useState(false);
  const [askProgress, setAskProgress] = useState(0);
  const [askStreamedChars, setAskStreamedChars] = useState(0);
  const [askError, setAskError] = useState<string | null>(null);
  const [remixNotice, setRemixNotice] = useState<string | null>(null);

  // Settings: Chrome Built-in AI, provider test, local wiki confirm
  const [chromeAiStatus, setChromeAiStatus] = useState<ChromeBuiltinAiStatus | null>(null);
  const [chromeAiDownloadPct, setChromeAiDownloadPct] = useState<number | null>(null);
  const [chromeAiError, setChromeAiError] = useState<string | null>(null);
  const [testingProvider, setTestingProvider] = useState<'gemini' | 'openai' | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [syncingWiki, setSyncingWiki] = useState(false);
  const [wikiNotice, setWikiNotice] = useState<string | null>(null);
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState(false);

  useEffect(() => {
    void checkChromeBuiltinAiStatus().then(setChromeAiStatus);
  }, []);

  const filteredNotes = notes.filter((n) => {
    if (ingestFilter !== 'all' && n.ingestionStatus !== ingestFilter) return false;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return `${n.id} ${n.title} ${n.summary} ${n.tags.join(' ')} ${n.finalScript}`
      .toLowerCase()
      .includes(q);
  });

  const selectedNote = notes.find((n) => n.id === selectedNoteId) ?? null;
  const selectedWikiPage = selectedNote
    ? wikiPages.find((p) => p.noteId === selectedNote.id) ?? null
    : null;
  const ingestedCount = notes.filter((n) => n.ingestionStatus === 'ingested').length;
  const pendingCount = notes.length - ingestedCount;

  const handleManualIngest = async (note: SavedNote) => {
    setIngestingId(note.id);
    setIngestProgress(20);
    setNoteError(null);
    setNoteBanner(null);
    try {
      const res = await ingestNote(note.id, settings, (ev) => {
        setIngestProgress(ev.pct);
      });
      await onNoteIngested(res.note, res.wikiPage);
      setNoteBanner(t('wiki.ingestedToast', { id: res.note.id }));
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : String(err));
    } finally {
      setIngestingId(null);
      setIngestProgress(0);
    }
  };

  const handleConfirmDeleteNote = async () => {
    if (!pendingDeleteNote) return;
    await deleteNote(pendingDeleteNote.id);
    if (selectedNoteId === pendingDeleteNote.id) {
      setSelectedNoteId(null);
    }
    setPendingDeleteNote(null);
    setNoteBanner(t('wiki.deletedToast'));
    await onNotesChanged();
  };

  const handleAskSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!askPrompt.trim()) return;
    setAskError(null);
    setRemixNotice(null);
    setIsAsking(true);
    setAskProgress(16);
    setAskStreamedChars(0);
    setAskAnswer('');
    setAskCitations([]);
    let streamed = '';

    try {
      const res = await runAskNotes({
        prompt: askPrompt,
        mode: askMode,
        notes,
        settings,
        onProgress: (ev) => {
          setAskProgress(ev.pct);
          if (ev.token) {
            streamed += ev.token;
            setAskAnswer(streamed);
            setAskStreamedChars(streamed.length);
          }
        },
      });
      setAskAnswer(res.answer || streamed);
      setAskCitations(res.citations);
      setAskMeta(res.provider && res.model ? `${res.provider}:${res.model}` : null);
    } catch (err) {
      setAskError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsAsking(false);
      setAskProgress(0);
    }
  };

  const handleSaveRemixAsNote = async () => {
    if (!askAnswer.trim()) return;
    await saveNote({
      title: `Remix: ${askPrompt.slice(0, 48)}`,
      finalScript: askAnswer,
      language: notes[0]?.language || settings.speakingLanguage,
      templateUsed: 'wiki_remix',
      tags: ['remix', 'wiki'],
    });
    await onNotesChanged();
    setRemixNotice(t('wiki.remixSavedToast'));
  };

  // Gesture-gated Chrome Built-in AI model download (Catch #3 compliance)
  const handleDownloadChromeAi = async () => {
    setChromeAiError(null);
    setChromeAiDownloadPct(0);
    try {
      const session = await ensureLanguageModelSession({
        language: settings.speakingLanguage === 'ja' ? 'ja' : 'en',
        onDownloadProgress: (pct) => setChromeAiDownloadPct(pct),
      });
      session.destroy?.();
      const refreshed = await checkChromeBuiltinAiStatus();
      setChromeAiStatus(refreshed);
    } catch (err) {
      setChromeAiError(err instanceof Error ? err.message : String(err));
    } finally {
      setChromeAiDownloadPct(null);
    }
  };

  const handleTestConnection = async (provider: 'gemini' | 'openai') => {
    setTestingProvider(provider);
    setTestResult(null);
    try {
      const apiKey = provider === 'gemini' ? settings.geminiApiKey : settings.openaiApiKey;
      const model =
        provider === 'gemini'
          ? resolveGeminiModel(settings.geminiModel, settings.geminiCustomModel)
          : resolveOpenAiModel(settings.openaiModel, settings.openaiCustomModel);
      const res = await testAiConnection(provider, apiKey, model);
      setTestResult({ ok: res.ok, message: `${res.message} (${res.latencyMs}ms)` });
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingProvider(null);
    }
  };

  const handleSyncNow = async () => {
    setSyncingWiki(true);
    setWikiNotice(null);
    try {
      const res = await onSyncLocalWikiNow();
      if (res) {
        setWikiNotice(t('localWiki.syncedNotice', { count: res.written }));
      }
    } finally {
      setSyncingWiki(false);
    }
  };

  const handleExportSnapshot = () => {
    const sections: string[] = [buildWikiIndexMarkdown(wikiPages)];
    for (const note of notes) {
      sections.push(`\n<!-- raw/notes/${note.id}.md -->\n${note.rawMarkdown}`);
    }
    for (const page of wikiPages) {
      sections.push(`\n<!-- ${page.pagePath} -->\n${page.markdown}`);
    }
    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(`voicenotetaker-wiki-${stamp}.md`, sections.join('\n---\n'));
    setWikiNotice(t('localWiki.exportedSnapshotToast'));
  };

  const needsReconnect =
    localWikiStatus.enabled && localWikiStatus.permissionState === 'prompt';

  return (
    <div className="space-y-3 p-3">
      {/* Persistent Reconnect Local Wiki Banner (Catch #5) */}
      {needsReconnect && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-[#b8732a]/40 bg-[#fdf5eb] px-3 py-2 text-[11px] text-[#8f5414]">
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{t('localWiki.reconnectBannerTitle')}</p>
            <p className="truncate text-[10.5px]">
              {t('localWiki.reconnectBannerBody', { folder: localWikiStatus.folderName })}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onReconnectLocalWiki()}
            className="shrink-0 rounded-[5px] bg-[#b8732a] px-2.5 py-1 text-[10.5px] font-semibold text-white transition hover:bg-[#8f5414]"
          >
            {t('localWiki.reconnectBtn')}
          </button>
        </div>
      )}

      {/* Sub-tabs */}
      <div className="grid grid-cols-3 gap-1 rounded-[8px] border border-[#1a2332]/12 bg-white p-1.5">
        {(
          [
            { id: 'library' as NotesSubTab, label: t('wiki.subTabNotes'), icon: BookOpen },
            { id: 'ask' as NotesSubTab, label: t('wiki.subTabAsk'), icon: MessageSquare },
            { id: 'settings' as NotesSubTab, label: t('wiki.subTabSettings'), icon: Settings2 },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = subTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => switchSubTab(item.id)}
              className={`inline-flex items-center justify-center gap-1 rounded-[6px] px-1.5 py-1.5 text-[11px] font-semibold transition ${
                active
                  ? 'bg-[#1a2332] text-[#f1faee]'
                  : 'text-[#4a5b6c] hover:bg-[#f1faee] hover:text-[#1a2332]'
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* SUB-TAB 1: SAVED NOTES */}
      {subTab === 'library' && (
        <div className="space-y-2.5">
          {/* Stats strip */}
          <div className="grid grid-cols-3 gap-1.5">
            <div className="rounded-[7px] border border-[#1a2332]/12 bg-white px-2.5 py-1.5">
              <p className="text-[9.5px] font-medium uppercase text-[#4a5b6c]">
                {t('wiki.totalNotes')}
              </p>
              <p className="font-heading text-base font-bold tabular-nums text-[#1a2332]">
                {notes.length}
              </p>
            </div>
            <div className="rounded-[7px] border border-[#1a2332]/12 bg-white px-2.5 py-1.5">
              <p className="text-[9.5px] font-medium uppercase text-[#4a5b6c]">
                {t('wiki.ingestedCount')}
              </p>
              <p className="font-heading text-base font-bold tabular-nums text-[#237171]">
                {ingestedCount}
              </p>
            </div>
            <div className="rounded-[7px] border border-[#1a2332]/12 bg-white px-2.5 py-1.5">
              <p className="text-[9.5px] font-medium uppercase text-[#4a5b6c]">
                {t('wiki.pendingCount')}
              </p>
              <p className="font-heading text-base font-bold tabular-nums text-[#8f5414]">
                {pendingCount}
              </p>
            </div>
          </div>

          {noteBanner && (
            <div className="flex items-center gap-1.5 rounded-[7px] border border-[#2d8b8b]/30 bg-[#f1faee] px-2.5 py-1.5 text-[11px] text-[#237171]">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{noteBanner}</span>
            </div>
          )}
          {noteError && (
            <div className="rounded-[7px] border border-[#c93b3b]/30 bg-[#c93b3b]/8 px-2.5 py-1.5 text-[11px] text-[#9c2828]">
              {noteError}
            </div>
          )}

          {selectedNote ? (
            <div className="space-y-3 rounded-[8px] border border-[#1a2332]/12 bg-white p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1a2332]/10 pb-2">
                <button
                  type="button"
                  onClick={() => setSelectedNoteId(null)}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#237171] hover:underline"
                >
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('wiki.backToNotes')}</span>
                </button>
                <span className="inline-flex items-center gap-1 rounded-[4px] border border-[#1a2332]/12 bg-[#f1faee] px-1.5 py-0.5 text-[9.5px] font-semibold text-[#4a5b6c]">
                  <Lock className="h-2.5 w-2.5 text-[#2d8b8b]" aria-hidden="true" />
                  <span>{t('wiki.immutableBadge')}</span>
                </span>
              </div>

              <div>
                <h3 className="font-heading text-sm font-bold text-[#1a2332]">
                  {selectedNote.title}
                </h3>
                <p className="mt-0.5 text-[10.5px] text-[#4a5b6c]">
                  {selectedNote.date.slice(0, 10)} · {selectedNote.language} ·{' '}
                  {selectedNote.wordCount} {t('common.words')} ·{' '}
                  <span
                    className={
                      selectedNote.ingestionStatus === 'ingested'
                        ? 'font-semibold text-[#237171]'
                        : 'font-semibold text-[#8f5414]'
                    }
                  >
                    {selectedNote.ingestionStatus === 'ingested'
                      ? t('wiki.statusIngested')
                      : t('wiki.statusNotIngested')}
                  </span>
                </p>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    onLaunchTeleprompter(
                      selectedNote.finalScript,
                      selectedNote.title,
                      selectedNote.language,
                    )
                  }
                  className="inline-flex items-center gap-1 rounded-[5px] bg-[#2d8b8b] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#237171]"
                >
                  <Play className="h-3 w-3" aria-hidden="true" />
                  <span>{t('wiki.openTeleprompterBtn')}</span>
                </button>

                {selectedNote.ingestionStatus !== 'ingested' && (
                  <button
                    type="button"
                    disabled={ingestingId === selectedNote.id}
                    onClick={() => void handleManualIngest(selectedNote)}
                    className="inline-flex items-center gap-1 rounded-[5px] bg-[#1a2332] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#243247] disabled:opacity-50"
                  >
                    <Database className="h-3 w-3 text-[#a8dadc]" aria-hidden="true" />
                    <span>
                      {ingestingId === selectedNote.id
                        ? t('common.working')
                        : t('wiki.ingestBtn')}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => downloadTextFile(`${selectedNote.id}.md`, selectedNote.rawMarkdown)}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-[#1a2332]/20 bg-white px-2 py-1.5 text-[11px] font-medium text-[#1a2332] hover:bg-[#f1faee]"
                >
                  <Download className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
                  <span>{t('wiki.exportMdBtn')}</span>
                </button>

                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(selectedNote.rawMarkdown);
                    setCopiedId(selectedNote.id);
                    window.setTimeout(() => setCopiedId(null), 1600);
                  }}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-[#1a2332]/20 bg-white px-2 py-1.5 text-[11px] font-medium text-[#1a2332] hover:bg-[#f1faee]"
                >
                  {copiedId === selectedNote.id ? (
                    <Check className="h-3 w-3 text-[#237171]" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3 w-3 text-[#4a5b6c]" aria-hidden="true" />
                  )}
                  <span>{copiedId === selectedNote.id ? t('common.copied') : t('common.copy')}</span>
                </button>

                <button
                  type="button"
                  aria-label={t('wiki.deleteNote')}
                  onClick={() => setPendingDeleteNote(selectedNote)}
                  className="ml-auto inline-flex items-center rounded-[5px] border border-[#c93b3b]/30 bg-white p-1.5 text-[#c93b3b] hover:bg-[#c93b3b]/8"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>

              {ingestingId === selectedNote.id && (
                <AiProgressBar
                  active
                  stageLabel={t('wiki.ingestBtn')}
                  progress={ingestProgress}
                  compact
                />
              )}

              <div className="rounded-[7px] border border-[#1a2332]/10 bg-[#f1faee]/25 p-3">
                <MarkdownReader content={selectedNote.finalScript} compact />
              </div>

              {selectedWikiPage && (
                <div className="space-y-1.5 rounded-[7px] border border-[#2d8b8b]/25 bg-[#f1faee]/60 p-3">
                  <p className="font-heading text-[10.5px] font-bold uppercase tracking-wide text-[#237171]">
                    {t('wiki.wikiReferenceHeading')}
                  </p>
                  <MarkdownReader content={selectedWikiPage.body} compact />
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <div className="relative flex-1">
                  <Search
                    className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-[#4a5b6c]"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('wiki.searchPlaceholder')}
                    className="w-full rounded-[6px] border border-[#1a2332]/20 bg-white py-1.5 pl-7 pr-2 text-xs text-[#1a2332]"
                  />
                </div>
                <select
                  aria-label={t('wiki.filterStatus')}
                  value={ingestFilter}
                  onChange={(e) =>
                    setIngestFilter(e.target.value as 'all' | 'ingested' | 'not_ingested')
                  }
                  className="rounded-[6px] border border-[#1a2332]/20 bg-white px-1.5 py-1.5 text-[11px] text-[#1a2332]"
                >
                  <option value="all">{t('wiki.filterAll')}</option>
                  <option value="ingested">{t('wiki.statusIngested')}</option>
                  <option value="not_ingested">{t('wiki.statusNotIngested')}</option>
                </select>
              </div>

              {filteredNotes.length === 0 ? (
                <div className="rounded-[8px] border border-dashed border-[#1a2332]/20 bg-white p-5 text-center text-xs text-[#4a5b6c]">
                  {notes.length === 0 ? t('wiki.emptyVaultHint') : t('wiki.noNotesFound')}
                </div>
              ) : (
                filteredNotes.map((note) => (
                  <div
                    key={note.id}
                    className="rounded-[8px] border border-[#1a2332]/12 bg-white p-2.5 transition hover:border-[#2d8b8b]/45"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedNoteId(note.id)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <p className="truncate font-heading text-xs font-bold text-[#1a2332]">
                          {note.title}
                        </p>
                        <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-[#4a5b6c]">
                          {note.summary}
                        </p>
                      </button>
                      <span
                        className={`shrink-0 rounded-[4px] px-1.5 py-0.5 text-[9.5px] font-semibold ${
                          note.ingestionStatus === 'ingested'
                            ? 'bg-[#f1faee] text-[#237171]'
                            : 'bg-[#fdf5eb] text-[#8f5414]'
                        }`}
                      >
                        {note.ingestionStatus === 'ingested'
                          ? t('wiki.statusIngested')
                          : t('wiki.statusNotIngested')}
                      </span>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-[#1a2332]/8 pt-1.5 text-[10px] text-[#4a5b6c]">
                      <span>
                        {note.date.slice(0, 10)} · {note.language} · {note.wordCount}{' '}
                        {t('common.words')}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            onLaunchTeleprompter(note.finalScript, note.title, note.language)
                          }
                          className="inline-flex items-center gap-1 rounded-[4px] border border-[#2d8b8b]/30 bg-[#f1faee] px-1.5 py-0.5 text-[10px] font-semibold text-[#237171]"
                        >
                          <Play className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>{t('wiki.openTeleprompterBtn')}</span>
                        </button>
                        {note.ingestionStatus !== 'ingested' && (
                          <button
                            type="button"
                            disabled={ingestingId === note.id}
                            onClick={() => void handleManualIngest(note)}
                            className="inline-flex items-center gap-1 rounded-[4px] bg-[#1a2332] px-1.5 py-0.5 text-[10px] font-semibold text-white disabled:opacity-50"
                          >
                            <Database className="h-2.5 w-2.5 text-[#a8dadc]" aria-hidden="true" />
                            <span>
                              {ingestingId === note.id ? t('common.working') : t('wiki.ingestBtn')}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 2: ASK MY NOTES & REMIX */}
      {subTab === 'ask' && (
        <div className="space-y-3 rounded-[8px] border border-[#1a2332]/12 bg-white p-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="font-heading text-xs font-bold text-[#1a2332]">
                {t('wiki.askTitle')}
              </h3>
              <p className="text-[10.5px] text-[#4a5b6c]">{t('wiki.askSubtitle')}</p>
            </div>
            <div className="inline-flex shrink-0 overflow-hidden rounded-[5px] border border-[#1a2332]/15 bg-[#f1faee] text-[10px]">
              <button
                type="button"
                onClick={() => setAskMode('qa')}
                className={`px-2 py-1 font-semibold ${
                  askMode === 'qa' ? 'bg-[#1a2332] text-white' : 'text-[#4a5b6c]'
                }`}
              >
                {t('wiki.modeQa')}
              </button>
              <button
                type="button"
                onClick={() => setAskMode('remix')}
                className={`px-2 py-1 font-semibold ${
                  askMode === 'remix' ? 'bg-[#1a2332] text-white' : 'text-[#4a5b6c]'
                }`}
              >
                {t('wiki.modeRemix')}
              </button>
            </div>
          </div>

          <form onSubmit={handleAskSubmit} className="space-y-2">
            <textarea
              rows={3}
              value={askPrompt}
              onChange={(e) => setAskPrompt(e.target.value)}
              placeholder={
                askMode === 'remix' ? t('wiki.remixPlaceholder') : t('wiki.askPlaceholder')
              }
              className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/35 p-2 text-xs text-[#1a2332]"
            />
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() =>
                  setAskPrompt(
                    askMode === 'remix' ? t('wiki.exampleRemix') : t('wiki.exampleQa'),
                  )
                }
                className="text-[10.5px] font-medium text-[#237171] hover:underline"
              >
                {t('wiki.fillExampleBtn')}
              </button>
              <button
                type="submit"
                disabled={isAsking || !askPrompt.trim()}
                className="inline-flex items-center gap-1.5 rounded-[6px] bg-[#2d8b8b] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#237171] disabled:opacity-45"
              >
                <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{isAsking ? t('common.working') : t('wiki.runAskBtn')}</span>
              </button>
            </div>
          </form>

          <AiProgressBar
            active={isAsking}
            stageLabel={askMode === 'remix' ? t('progress.remixTitle') : t('progress.askTitle')}
            statusDetail={
              askStreamedChars > 0 ? t('progress.streamingDetail') : t('progress.searchingDetail')
            }
            progress={askProgress}
            steps={[
              { id: 'search', label: t('progress.stepSearch') },
              { id: 'synth', label: t('progress.stepSynthesize') },
            ]}
            activeStepIndex={askStreamedChars > 0 ? 1 : 0}
            streamedChars={askStreamedChars}
            compact
          />

          {askError && (
            <p className="rounded-[6px] border border-[#c93b3b]/30 bg-[#c93b3b]/8 px-2.5 py-1.5 text-[11px] text-[#9c2828]">
              {askError}
            </p>
          )}
          {remixNotice && (
            <p className="rounded-[6px] border border-[#2d8b8b]/30 bg-[#f1faee] px-2.5 py-1.5 text-[11px] text-[#237171]">
              {remixNotice}
            </p>
          )}

          {askAnswer && (
            <div className="space-y-2.5 rounded-[7px] border border-[#1a2332]/12 bg-[#f1faee]/40 p-3">
              <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-[#4a5b6c]">
                <span>{askMode === 'remix' ? t('wiki.remixHeading') : t('wiki.answerHeading')}</span>
                {askMeta && <span className="font-mono">{askMeta}</span>}
              </div>

              <MarkdownReader
                content={askAnswer}
                citations={askCitations}
                onCitationClick={(cit) => {
                  setSelectedNoteId(cit.note_id);
                  switchSubTab('library');
                }}
                compact
              />

              {askCitations.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 border-t border-[#1a2332]/10 pt-2">
                  <span className="text-[10px] font-semibold text-[#4a5b6c]">
                    {t('wiki.verifiedCitations')}:
                  </span>
                  {askCitations.map((cit) => (
                    <button
                      key={cit.note_id}
                      type="button"
                      onClick={() => {
                        setSelectedNoteId(cit.note_id);
                        switchSubTab('library');
                      }}
                      className="rounded-[4px] bg-[#a8dadc]/45 px-1.5 py-0.5 text-[10px] font-medium text-[#1a2332] hover:bg-[#a8dadc]/75"
                    >
                      {cit.title}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap gap-1.5 border-t border-[#1a2332]/10 pt-2">
                <button
                  type="button"
                  onClick={() =>
                    onLaunchTeleprompter(
                      askAnswer,
                      `Remix: ${askPrompt.slice(0, 32)}`,
                      notes[0]?.language || settings.speakingLanguage,
                    )
                  }
                  className="inline-flex items-center gap-1 rounded-[5px] bg-[#2d8b8b] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#237171]"
                >
                  <Play className="h-3 w-3" aria-hidden="true" />
                  <span>{t('wiki.openTeleprompterBtn')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveRemixAsNote()}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-[#1a2332]/20 bg-white px-2.5 py-1 text-[11px] font-semibold text-[#1a2332] hover:bg-[#f1faee]"
                >
                  <BookOpen className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
                  <span>{t('wiki.saveRemixBtn')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 3: SETTINGS */}
      {subTab === 'settings' && (
        <div className="space-y-3">
          {/* Card 1: Multi-Tier AI Router */}
          <section className="space-y-2.5 rounded-[8px] border border-[#1a2332]/12 bg-white p-3.5">
            <div>
              <h3 className="flex items-center gap-1.5 font-heading text-xs font-bold text-[#1a2332]">
                <KeyRound className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
                <span>{t('settings.aiTierTitle')}</span>
              </h3>
              <p className="mt-0.5 text-[10.5px] leading-relaxed text-[#4a5b6c]">
                {t('settings.aiTierSubtitle')}
              </p>
            </div>

            <div className="space-y-1.5">
              {(
                [
                  {
                    id: 'local_free' as AiTier,
                    title: t('settings.tierLocalTitle'),
                    desc: t('settings.tierLocalDesc'),
                  },
                  {
                    id: 'gemini' as AiTier,
                    title: t('settings.tierGeminiTitle'),
                    desc: t('settings.tierGeminiDesc'),
                  },
                  {
                    id: 'openai' as AiTier,
                    title: t('settings.tierOpenAiTitle'),
                    desc: t('settings.tierOpenAiDesc'),
                  },
                ] as const
              ).map((tier) => {
                const active = settings.aiTier === tier.id;
                return (
                  <button
                    key={tier.id}
                    type="button"
                    onClick={() => {
                      onUpdateSettings({ aiTier: tier.id });
                      setTestResult(null);
                    }}
                    className={`w-full rounded-[7px] border p-2.5 text-left transition ${
                      active
                        ? 'border-[#2d8b8b] bg-[#f1faee]'
                        : 'border-[#1a2332]/12 bg-white hover:bg-[#f1faee]/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-heading text-xs font-semibold text-[#1a2332]">
                        {tier.title}
                      </span>
                      <span
                        className={`h-2.5 w-2.5 rounded-full border ${
                          active
                            ? 'border-[#2d8b8b] bg-[#2d8b8b]'
                            : 'border-[#1a2332]/25 bg-white'
                        }`}
                        aria-hidden="true"
                      />
                    </div>
                    <p className="mt-0.5 text-[10.5px] leading-snug text-[#4a5b6c]">{tier.desc}</p>
                  </button>
                );
              })}
            </div>

            {/* Chrome Built-in AI status & gesture-gated download button */}
            {settings.aiTier === 'local_free' && (
              <div className="space-y-2 rounded-[7px] border border-[#2d8b8b]/25 bg-[#f1faee]/65 p-2.5">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="flex items-center gap-1 font-semibold text-[#1a2332]">
                    <Sparkles className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
                    <span>{t('settings.chromeAiStatusLabel')}</span>
                  </span>
                  <span className="text-[10px] font-semibold text-[#237171]">
                    {chromeAiStatus?.languageModelAvailability === 'available'
                      ? t('settings.chromeAiReady')
                      : chromeAiStatus?.languageModelAvailability === 'downloadable'
                        ? t('settings.chromeAiDownloadable')
                        : chromeAiStatus?.languageModelAvailability === 'downloading'
                          ? t('settings.chromeAiDownloading')
                          : t('settings.chromeAiUnavailable')}
                  </span>
                </div>

                {chromeAiDownloadPct !== null && (
                  <progress
                    className="studio-progress block h-1.5 w-full"
                    max={100}
                    value={chromeAiDownloadPct}
                    aria-label={t('settings.chromeAiDownloading')}
                  />
                )}

                {chromeAiStatus?.languageModelAvailability === 'downloadable' && (
                  <button
                    type="button"
                    disabled={chromeAiDownloadPct !== null}
                    onClick={() => void handleDownloadChromeAi()}
                    className="inline-flex items-center gap-1.5 rounded-[5px] bg-[#2d8b8b] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#237171] disabled:opacity-50"
                  >
                    <Download className="h-3 w-3" aria-hidden="true" />
                    <span>{t('settings.chromeAiDownloadBtn')}</span>
                  </button>
                )}

                {chromeAiError && (
                  <p className="text-[10.5px] text-[#9c2828]">{chromeAiError}</p>
                )}
                <p className="text-[10px] text-[#4a5b6c]">{t('settings.chromeAiLangNote')}</p>
              </div>
            )}

            {/* Gemini BYOK fields */}
            {settings.aiTier === 'gemini' && (
              <div className="space-y-2 rounded-[7px] border border-[#1a2332]/12 bg-[#f1faee]/45 p-2.5">
                <label className="block space-y-1">
                  <span className="text-[10.5px] font-semibold text-[#1a2332]">
                    {t('settings.geminiKeyLabel')}
                  </span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={settings.geminiApiKey}
                    onChange={(e) => onUpdateSettings({ geminiApiKey: e.target.value })}
                    placeholder={t('settings.geminiKeyPlaceholder')}
                    className="w-full rounded-[5px] border border-[#1a2332]/20 bg-white px-2 py-1.5 font-mono text-[11px] text-[#1a2332]"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[10.5px] font-semibold text-[#1a2332]">
                    {t('settings.geminiModelLabel')}
                  </span>
                  <select
                    value={settings.geminiModel}
                    onChange={(e) =>
                      onUpdateSettings({ geminiModel: e.target.value as GeminiModelId })
                    }
                    className="w-full rounded-[5px] border border-[#1a2332]/20 bg-white px-2 py-1.5 text-[11px] text-[#1a2332]"
                  >
                    <option value="gemini-2.5-flash">gemini-2.5-flash</option>
                    <option value="gemini-2.5-pro">gemini-2.5-pro</option>
                    <option value="gemini-2.5-flash-lite">gemini-2.5-flash-lite</option>
                    <option value="custom">Custom...</option>
                  </select>
                </label>

                {settings.geminiModel === 'custom' && (
                  <input
                    type="text"
                    value={settings.geminiCustomModel}
                    onChange={(e) => onUpdateSettings({ geminiCustomModel: e.target.value })}
                    placeholder={t('settings.geminiCustomModelPlaceholder')}
                    className="w-full rounded-[5px] border border-[#1a2332]/20 bg-white px-2 py-1.5 font-mono text-[11px] text-[#1a2332]"
                  />
                )}

                <button
                  type="button"
                  disabled={testingProvider === 'gemini' || !settings.geminiApiKey.trim()}
                  onClick={() => void handleTestConnection('gemini')}
                  className="rounded-[5px] bg-[#1a2332] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#243247] disabled:opacity-45"
                >
                  {testingProvider === 'gemini'
                    ? t('settings.testingBtn')
                    : t('settings.testConnectionBtn')}
                </button>
              </div>
            )}

            {/* OpenAI BYOK fields */}
            {settings.aiTier === 'openai' && (
              <div className="space-y-2 rounded-[7px] border border-[#1a2332]/12 bg-[#f1faee]/45 p-2.5">
                <label className="block space-y-1">
                  <span className="text-[10.5px] font-semibold text-[#1a2332]">
                    {t('settings.openAiKeyLabel')}
                  </span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={settings.openaiApiKey}
                    onChange={(e) => onUpdateSettings({ openaiApiKey: e.target.value })}
                    placeholder={t('settings.openAiKeyPlaceholder')}
                    className="w-full rounded-[5px] border border-[#1a2332]/20 bg-white px-2 py-1.5 font-mono text-[11px] text-[#1a2332]"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[10.5px] font-semibold text-[#1a2332]">
                    {t('settings.openAiModelLabel')}
                  </span>
                  <select
                    value={settings.openaiModel}
                    onChange={(e) =>
                      onUpdateSettings({ openaiModel: e.target.value as OpenAiModelId })
                    }
                    className="w-full rounded-[5px] border border-[#1a2332]/20 bg-white px-2 py-1.5 text-[11px] text-[#1a2332]"
                  >
                    <option value="gpt-4o-mini">gpt-4o-mini</option>
                    <option value="gpt-4o">gpt-4o</option>
                    <option value="gpt-4.1-mini">gpt-4.1-mini</option>
                    <option value="gpt-4.1">gpt-4.1</option>
                    <option value="custom">Custom...</option>
                  </select>
                </label>

                {settings.openaiModel === 'custom' && (
                  <input
                    type="text"
                    value={settings.openaiCustomModel}
                    onChange={(e) => onUpdateSettings({ openaiCustomModel: e.target.value })}
                    placeholder="e.g., gpt-4o-mini"
                    className="w-full rounded-[5px] border border-[#1a2332]/20 bg-white px-2 py-1.5 font-mono text-[11px] text-[#1a2332]"
                  />
                )}

                <button
                  type="button"
                  disabled={testingProvider === 'openai' || !settings.openaiApiKey.trim()}
                  onClick={() => void handleTestConnection('openai')}
                  className="rounded-[5px] bg-[#1a2332] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#243247] disabled:opacity-45"
                >
                  {testingProvider === 'openai'
                    ? t('settings.testingBtn')
                    : t('settings.testConnectionBtn')}
                </button>
              </div>
            )}

            {testResult && (
              <p
                className={`rounded-[6px] border px-2.5 py-1.5 text-[11px] ${
                  testResult.ok
                    ? 'border-[#2d8b8b]/30 bg-[#f1faee] text-[#237171]'
                    : 'border-[#c93b3b]/30 bg-[#c93b3b]/8 text-[#9c2828]'
                }`}
              >
                {testResult.message}
              </p>
            )}

            <p className="flex items-start gap-1.5 text-[10px] leading-snug text-[#4a5b6c]">
              <ShieldCheck className="mt-0.5 h-3 w-3 shrink-0 text-[#2d8b8b]" aria-hidden="true" />
              <span>
                {t('settings.keyStorageNote')} ({t('settings.privacyBadge')})
              </span>
            </p>
          </section>

          {/* Card 2: Offline Voice Engine (SenseVoice-Small WASM + OPFS) */}
          <OfflineVoiceCard status={modelStatus} onStatusChange={onModelStatusChange} />

          {/* Card 3: Optional Local Notes Wiki Folder */}
          <section className="space-y-2.5 rounded-[8px] border border-[#1a2332]/12 bg-white p-3.5">
            <div>
              <h3 className="flex items-center gap-1.5 font-heading text-xs font-bold text-[#1a2332]">
                <FolderOpen className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
                <span>{t('localWiki.title')}</span>
              </h3>
              <p className="mt-0.5 text-[10.5px] leading-relaxed text-[#4a5b6c]">
                {t('localWiki.subtitle')}
              </p>
            </div>

            {!localWikiStatus.supported && (
              <p className="rounded-[6px] border border-[#b8732a]/35 bg-[#fdf5eb] px-2.5 py-1.5 text-[10.5px] text-[#8f5414]">
                {t('localWiki.unsupportedNotice')}
              </p>
            )}

            {localWikiStatus.enabled && (
              <div className="rounded-[6px] border border-[#2d8b8b]/25 bg-[#f1faee] px-2.5 py-2 text-[11px] text-[#237171]">
                <p className="font-semibold">
                  {t('localWiki.linkedFolder')}: {localWikiStatus.folderName}
                </p>
                {localWikiStatus.lastSyncedAt && (
                  <p className="text-[10px] opacity-80">
                    {localWikiStatus.lastSyncedAt.slice(0, 19).replace('T', ' ')}
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-wrap gap-1.5">
              {!localWikiStatus.enabled ? (
                <button
                  type="button"
                  disabled={!localWikiStatus.supported}
                  onClick={() => void onEnableLocalWiki()}
                  className="inline-flex items-center gap-1.5 rounded-[6px] bg-[#2d8b8b] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#237171] disabled:opacity-45"
                >
                  <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('localWiki.enableBtn')}</span>
                </button>
              ) : (
                <>
                  {needsReconnect ? (
                    <button
                      type="button"
                      onClick={() => void onReconnectLocalWiki()}
                      className="inline-flex items-center gap-1 rounded-[6px] bg-[#b8732a] px-2.5 py-1.5 text-[11px] font-semibold text-white"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      <span>{t('localWiki.reconnectBtn')}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={syncingWiki}
                      onClick={() => void handleSyncNow()}
                      className="inline-flex items-center gap-1 rounded-[6px] bg-[#2d8b8b] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#237171] disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${syncingWiki ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      <span>{t('localWiki.syncNowBtn')}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setDisconnectConfirmOpen(true)}
                    className="inline-flex items-center gap-1 rounded-[6px] border border-[#c93b3b]/30 bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#c93b3b] hover:bg-[#c93b3b]/8"
                  >
                    <Unplug className="h-3 w-3" aria-hidden="true" />
                    <span>{t('localWiki.disconnectBtn')}</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={handleExportSnapshot}
                className="inline-flex items-center gap-1 rounded-[6px] border border-[#1a2332]/20 bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#1a2332] hover:bg-[#f1faee]"
              >
                <Download className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
                <span>{t('localWiki.exportSnapshotBtn')}</span>
              </button>
            </div>

            {wikiNotice && (
              <p className="rounded-[6px] border border-[#2d8b8b]/30 bg-[#f1faee] px-2.5 py-1.5 text-[11px] text-[#237171]">
                {wikiNotice}
              </p>
            )}
            {localWikiStatus.error && (
              <p className="rounded-[6px] border border-[#c93b3b]/30 bg-[#c93b3b]/8 px-2.5 py-1.5 text-[11px] text-[#9c2828]">
                {localWikiStatus.error}
              </p>
            )}

            <p className="text-[10px] text-[#4a5b6c]">{t('localWiki.immutableNote')}</p>
          </section>

          {/* Card 4: MCP Bridge Panel (revealed when Local Notes Wiki is active) */}
          {(localWikiStatus.enabled || settings.localWikiEnabled) && (
            <McpBridgePanel
              defaultWikiDir={
                settings.localWikiFolderPath ||
                (localWikiStatus.folderName
                  ? `/Users/YOU/Documents/${localWikiStatus.folderName}`
                  : '/Users/YOU/Documents/VoiceNotesWiki')
              }
              defaultScriptPath={
                settings.localWikiMcpScriptPath || '/Users/YOU/Downloads/mcp_server.py'
              }
              onWikiDirChange={(val) => onUpdateSettings({ localWikiFolderPath: val })}
              onScriptPathChange={(val) => onUpdateSettings({ localWikiMcpScriptPath: val })}
            />
          )}
        </div>
      )}

      {/* Confirm delete note dialog */}
      <ConfirmDialog
        open={pendingDeleteNote !== null}
        title={t('wiki.deleteConfirmTitle')}
        body={t('wiki.deleteConfirmBody')}
        detail={pendingDeleteNote?.title}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        danger
        closeAriaLabel={t('common.close')}
        onConfirm={() => void handleConfirmDeleteNote()}
        onCancel={() => setPendingDeleteNote(null)}
      />

      {/* Confirm disconnect Local Wiki dialog */}
      <ConfirmDialog
        open={disconnectConfirmOpen}
        title={t('localWiki.disconnectConfirmTitle')}
        body={t('localWiki.disconnectConfirmBody')}
        detail={localWikiStatus.folderName || undefined}
        confirmLabel={t('localWiki.disconnectBtn')}
        cancelLabel={t('common.cancel')}
        danger={false}
        closeAriaLabel={t('common.close')}
        onConfirm={() => {
          setDisconnectConfirmOpen(false);
          void onDisconnectLocalWiki();
        }}
        onCancel={() => setDisconnectConfirmOpen(false)}
      />
    </div>
  );
};
