import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpenCheck,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock3,
  Copy,
  Loader2,
  Lock,
  MonitorPlay,
  Pencil,
  Plus,
  Save,
  Sparkles,
  X,
} from 'lucide-react';
import { apiClient, SseStreamError } from '@/api/client';
import { MarkdownReader } from '@/components/MarkdownReader';
import { useI18n } from '@/i18n';
import type {
  IngestNoteResult,
  NoteSummaryResult,
  SavedNoteDetail,
  TeleprompterOpenTarget,
} from '@/types/api';

interface NoteDetailViewProps {
  note: SavedNoteDetail | null;
  onBack: () => void;
  onNoteUpdated: (note: SavedNoteDetail) => void;
  onOpenTeleprompter: (target: TeleprompterOpenTarget) => void;
}

export const NoteDetailView: React.FC<NoteDetailViewProps> = ({
  note,
  onBack,
  onNoteUpdated,
  onOpenTeleprompter,
}) => {
  const { t } = useI18n();
  const [isIngesting, setIsIngesting] = useState(false);
  const [ingestProgressPct, setIngestProgressPct] = useState(0);
  const [ingestProgressMsg, setIngestProgressMsg] = useState<string | null>(null);
  const [ingestElapsedSeconds, setIngestElapsedSeconds] = useState(0);
  const [ingestNotice, setIngestNotice] = useState<string | null>(null);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [summaryProgressPct, setSummaryProgressPct] = useState(0);
  const [summaryProgressMsg, setSummaryProgressMsg] = useState<string | null>(null);
  const [summaryElapsedSeconds, setSummaryElapsedSeconds] = useState(0);
  const [summaryNotice, setSummaryNotice] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryCollapsed, setSummaryCollapsed] = useState(false);
  const [summaryCopyState, setSummaryCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [viewMode, setViewMode] = useState<'formatted' | 'raw'>('formatted');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [linkedPages, setLinkedPages] = useState<string[]>([]);
  const [isEditing, setIsEditing] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editTags, setEditTags] = useState<string[]>([]);
  const [editTagInput, setEditTagInput] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editTab, setEditTab] = useState<'write' | 'preview'>('write');
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [savedToast, setSavedToast] = useState<string | null>(null);
  const [discardAction, setDiscardAction] = useState<'cancel' | 'back' | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const summaryCopyTimerRef = useRef<number | null>(null);
  const savedToastTimerRef = useRef<number | null>(null);
  const scriptRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    setSummaryNotice(null);
    setSummaryError(null);
    setSummaryCollapsed(false);
    setSummaryCopyState('idle');
    setIsEditing(false);
    setEditError(null);
    setDiscardAction(null);
  }, [note?.id]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      if (summaryCopyTimerRef.current) window.clearTimeout(summaryCopyTimerRef.current);
      if (savedToastTimerRef.current) window.clearTimeout(savedToastTimerRef.current);
    };
  }, []);

  if (!note) {
    return (
      <div className="mx-auto max-w-4xl p-6">
        <div className="hairline-border rounded-[8px] bg-[#ffffff] p-8 text-center">
          <p className="text-sm text-[#4a5b6c]">{t('noteDetail.selectNotePrompt')}</p>
        </div>
      </div>
    );
  }

  const isIngested = note.ingestion_status === 'ingested';
  const isEditable = note.editable ?? !isIngested;

  const hasUnsavedEdits =
    isEditing &&
    (editTitle.trim() !== note.title.trim() ||
      editContent.trim() !== (note.final_transcript || '').trim() ||
      JSON.stringify(editTags) !== JSON.stringify(note.tags));

  const startEditing = () => {
    if (!isEditable) return;
    setEditTitle(note.title);
    setEditTags([...note.tags]);
    setEditTagInput('');
    setEditContent(note.final_transcript || '');
    setEditTab('write');
    setEditError(null);
    setSavedToast(null);
    setIsEditing(true);
  };

  const requestCancelEdit = () => {
    if (hasUnsavedEdits) {
      setDiscardAction('cancel');
      return;
    }
    setIsEditing(false);
    setEditError(null);
  };

  const requestBack = () => {
    if (hasUnsavedEdits) {
      setDiscardAction('back');
      return;
    }
    onBack();
  };

  const confirmDiscard = () => {
    const action = discardAction;
    setDiscardAction(null);
    setIsEditing(false);
    setEditError(null);
    if (action === 'back') {
      onBack();
    }
  };

  const addEditTag = (raw: string) => {
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setEditTags((prev) => {
      const next = [...prev];
      const seen = new Set(prev.map((x) => x.toLowerCase()));
      for (const p of parts) {
        if (next.length >= 25) break;
        const clean = p.slice(0, 60);
        if (!seen.has(clean.toLowerCase())) {
          seen.add(clean.toLowerCase());
          next.push(clean);
        }
      }
      return next;
    });
    setEditTagInput('');
  };

  const removeEditTag = (tagToRemove: string) => {
    setEditTags((prev) => prev.filter((item) => item !== tagToRemove));
  };

  const handleSaveEdit = async () => {
    const trimmedTitle = editTitle.trim();
    const trimmedContent = editContent.trim();
    if (!trimmedTitle) {
      setEditError(t('noteDetail.editTitleRequired'));
      return;
    }
    if (!trimmedContent) {
      setEditError(t('noteDetail.editContentRequired'));
      return;
    }
    setIsSavingEdit(true);
    setEditError(null);
    try {
      const updated = await apiClient.updateNote(note.id, {
        title: trimmedTitle,
        tags: editTags,
        final_transcript: trimmedContent,
        expected_sha256: note.content_sha256,
      });
      onNoteUpdated(updated);
      setIsEditing(false);
      if (savedToastTimerRef.current) window.clearTimeout(savedToastTimerRef.current);
      setSavedToast(t('noteDetail.editSavedToast'));
      savedToastTimerRef.current = window.setTimeout(() => setSavedToast(null), 4000);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : t('noteDetail.editSaveFailed'));
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleIngest = async () => {
    setIsIngesting(true);
    setIngestError(null);
    setIngestNotice(null);
    setIngestProgressPct(8);
    setIngestElapsedSeconds(0);
    setIngestProgressMsg(t('noteDetail.ingestingBtn'));

    let receivedStreamEvent = false;
    let receivedDone = false;

    try {
      await apiClient.ingestNoteStream(note.id, {
        onProgress: (payload) => {
          receivedStreamEvent = true;
          if (typeof payload.pct === 'number') {
            setIngestProgressPct(Math.min(100, Math.max(0, payload.pct)));
          }
          if (typeof payload.elapsed_seconds === 'number') {
            setIngestElapsedSeconds(payload.elapsed_seconds);
          }
          if (typeof payload.message === 'string' && payload.message.trim()) {
            setIngestProgressMsg(payload.message);
          }
        },
        onNotice: (payload) => {
          receivedStreamEvent = true;
          setIngestNotice(payload.message || t('studio.fallbackNoticeDefault'));
        },
        onDone: (payload) => {
          receivedStreamEvent = true;
          const res = payload as unknown as IngestNoteResult;
          if (res && res.note) {
            receivedDone = true;
            setIngestProgressPct(100);
            onNoteUpdated(res.note);
            setLinkedPages(res.wiki_pages_updated || []);
          }
        },
        onError: (msg) => {
          receivedStreamEvent = true;
          setIngestError(msg);
        },
      });

      if (!receivedDone) {
        const refreshed = await apiClient.getNote(note.id);
        onNoteUpdated(refreshed);
      }
    } catch (err) {
      if (err instanceof SseStreamError || receivedStreamEvent) {
        setIngestError(err instanceof Error ? err.message : 'Wiki ingestion failed');
      } else {
        // Transport-level fallback to non-streaming POST /ingest
        try {
          const res = await apiClient.ingestNote(note.id);
          setIngestProgressPct(100);
          onNoteUpdated(res.note);
          setLinkedPages(res.wiki_pages_updated || []);
        } catch (fallbackErr) {
          setIngestError(
            fallbackErr instanceof Error ? fallbackErr.message : 'Wiki ingestion failed',
          );
        }
      }
    } finally {
      setIsIngesting(false);
      setIngestProgressPct(0);
      setIngestProgressMsg(null);
      setIngestElapsedSeconds(0);
    }
  };

  const handleGenerateSummary = async () => {
    setIsSummarizing(true);
    setSummaryError(null);
    setSummaryNotice(null);
    setSummaryProgressPct(8);
    setSummaryElapsedSeconds(0);
    setSummaryProgressMsg(t('noteDetail.summarizingBtn'));
    setSummaryCollapsed(false);

    let receivedStreamEvent = false;
    let receivedDone = false;

    try {
      await apiClient.generateNoteSummaryStream(note.id, {
        onProgress: (payload) => {
          receivedStreamEvent = true;
          if (typeof payload.pct === 'number') {
            setSummaryProgressPct(Math.min(100, Math.max(0, payload.pct)));
          }
          if (typeof payload.elapsed_seconds === 'number') {
            setSummaryElapsedSeconds(payload.elapsed_seconds);
          }
          if (typeof payload.message === 'string' && payload.message.trim()) {
            setSummaryProgressMsg(payload.message);
          }
        },
        onNotice: (payload) => {
          receivedStreamEvent = true;
          setSummaryNotice(payload.message || t('studio.fallbackNoticeDefault'));
        },
        onDone: (payload) => {
          receivedStreamEvent = true;
          const res = payload as unknown as Partial<NoteSummaryResult>;
          if (res && res.note) {
            receivedDone = true;
            setSummaryProgressPct(100);
            onNoteUpdated(res.note);
          } else if (res && res.summary) {
            receivedDone = true;
            setSummaryProgressPct(100);
            onNoteUpdated({ ...note, ai_summary: res.summary });
          }
        },
        onError: (msg) => {
          receivedStreamEvent = true;
          setSummaryError(msg);
        },
      });

      if (!receivedDone) {
        const refreshed = await apiClient.getNote(note.id);
        onNoteUpdated(refreshed);
      }
    } catch (err) {
      if (err instanceof SseStreamError || receivedStreamEvent) {
        setSummaryError(err instanceof Error ? err.message : 'Summary generation failed');
      } else {
        // Transport-level fallback to non-streaming POST /summary
        try {
          const res = await apiClient.generateNoteSummary(note.id);
          setSummaryProgressPct(100);
          onNoteUpdated(res.note);
        } catch (fallbackErr) {
          setSummaryError(
            fallbackErr instanceof Error ? fallbackErr.message : 'Summary generation failed',
          );
        }
      }
    } finally {
      setIsSummarizing(false);
      setSummaryProgressPct(0);
      setSummaryProgressMsg(null);
      setSummaryElapsedSeconds(0);
    }
  };

  const handleCopySummary = async () => {
    const markdown = note.ai_summary?.summary_markdown;
    if (!markdown) return;
    if (summaryCopyTimerRef.current) window.clearTimeout(summaryCopyTimerRef.current);
    try {
      await navigator.clipboard.writeText(markdown);
      setSummaryCopyState('copied');
    } catch {
      setSummaryCopyState('failed');
    }
    summaryCopyTimerRef.current = window.setTimeout(() => setSummaryCopyState('idle'), 2000);
  };

  const handleCopy = async () => {
    const text = note.final_transcript || note.raw_markdown;
    if (!text) return;
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
    copyTimerRef.current = window.setTimeout(() => setCopyState('idle'), 2000);
  };

  return (
    <div className="mx-auto max-w-5xl space-y-5 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={requestBack}
          className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#ffffff] px-3 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('noteDetail.backToHome')}</span>
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {isIngested ? (
            <span className="hairline-border inline-flex items-center gap-1 rounded-[4px] bg-[#ffffff] px-2.5 py-1 text-xs font-medium text-[#4a5b6c]">
              <Lock className="h-3 w-3" aria-hidden="true" />
              <span>{t('status.readOnlyIngested')}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-[4px] border border-[#2d8b8b]/30 bg-[#a8dadc]/25 px-2.5 py-1 text-xs font-medium text-[#237171]">
              <Pencil className="h-3 w-3" aria-hidden="true" />
              <span>{t('status.editableNotIngested')}</span>
            </span>
          )}

          {isIngested ? (
            <span className="inline-flex items-center gap-1 rounded-[4px] bg-[#a8dadc]/35 px-2.5 py-1 text-xs font-medium text-[#1a2332]">
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('status.ingested')}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-[4px] bg-[#fdf5eb] px-2.5 py-1 text-xs font-medium text-[#8f5414]">
              <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('status.notIngested')}</span>
            </span>
          )}
        </div>
      </div>

      {savedToast && (
        <div
          role="status"
          aria-live="polite"
          data-testid="note-edit-saved-toast"
          className="rounded-[8px] border border-[#2d8b8b]/30 bg-[#a8dadc]/25 px-4 py-2.5 text-xs font-medium text-[#1a2332]"
        >
          {savedToast}
        </div>
      )}

      {/* Title & Primary Actions */}
      <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
          <div>
            <h1 className="font-heading text-2xl font-semibold text-[#1a2332]">{note.title}</h1>
            <p className="mt-1.5 text-xs text-[#4a5b6c]">
              {isIngested ? t('noteDetail.alreadyIngestedHint') : t('noteDetail.notIngestedHint')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isEditable && !isEditing && (
              <button
                type="button"
                data-testid="edit-note-btn"
                onClick={startEditing}
                className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#ffffff] px-4 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
              >
                <Pencil className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
                <span>{t('noteDetail.editNoteBtn')}</span>
              </button>
            )}
            {isIngested && (
              <button
                type="button"
                disabled
                title={t('noteDetail.editLockedTooltip')}
                className="hairline-border inline-flex cursor-not-allowed items-center gap-1.5 rounded-[4px] bg-[#f1faee] px-3 py-2 text-xs font-medium text-[#4a5b6c]/60"
              >
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('noteDetail.editNoteBtn')}</span>
              </button>
            )}

            <button
              type="button"
              data-testid="generate-summary-btn"
              onClick={handleGenerateSummary}
              disabled={isSummarizing || isEditing}
              className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#f1faee] px-4 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/35 disabled:opacity-50"
            >
              {isSummarizing ? (
                <Loader2 className="h-4 w-4 animate-spin text-[#2d8b8b]" aria-hidden="true" />
              ) : (
                <Sparkles className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
              )}
              <span>
                {isSummarizing
                  ? t('noteDetail.summarizingBtn')
                  : note.ai_summary
                    ? t('noteDetail.regenerateSummaryBtn')
                    : t('noteDetail.generateSummaryBtn')}
              </span>
            </button>

            {!isIngested && (
              <button
                type="button"
                onClick={handleIngest}
                disabled={isIngesting}
                className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
              >
                <BookOpenCheck className="h-4 w-4" aria-hidden="true" />
                <span>
                  {isIngesting ? t('noteDetail.ingestingBtn') : t('noteDetail.ingestBtn')}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() =>
                onOpenTeleprompter({
                  title: note.title,
                  script: note.final_transcript || note.raw_markdown,
                  language: note.language,
                  note_id: note.id,
                })
              }
              className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#1a2332] px-4 py-2 text-xs font-medium text-white hover:bg-[#243247]"
            >
              <MonitorPlay className="h-4 w-4" aria-hidden="true" />
              <span>{t('noteDetail.openTeleprompterBtn')}</span>
            </button>
          </div>
        </div>

        {isSummarizing && (
          <div
            role="status"
            aria-live="polite"
            data-testid="summary-progress-panel"
            className="hairline-border mt-4 rounded-[8px] bg-[#f1faee] p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-2 font-medium text-[#1a2332]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2d8b8b]" aria-hidden="true" />
                <span>{summaryProgressMsg ?? t('noteDetail.summarizingBtn')}</span>
              </span>
              <span className="tabular-nums font-medium text-[#2d8b8b]">
                {Math.round(summaryProgressPct)}%
                {summaryElapsedSeconds > 0
                  ? ` · ${t('studio.elapsedSeconds', { seconds: summaryElapsedSeconds })}`
                  : ''}
              </span>
            </div>
            <progress
              className="studio-progress mt-2 block h-2.5 w-full"
              max={100}
              value={Math.min(100, Math.max(4, summaryProgressPct))}
              aria-label={summaryProgressMsg ?? t('noteDetail.summarizingBtn')}
            />
          </div>
        )}

        {summaryNotice && (
          <div
            role="status"
            aria-live="polite"
            data-testid="summary-fallback-notice"
            className="mt-3 flex items-start justify-between gap-2.5 rounded-[8px] border border-[#b8732a]/30 bg-[#fdf5eb] px-4 py-2.5 text-xs text-[#8f5414]"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
              <span>
                <strong className="font-semibold">{t('studio.noticeLabel')}:</strong>{' '}
                {summaryNotice}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSummaryNotice(null)}
              aria-label={t('common.dismiss')}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-[#8f5414] hover:bg-[#b8732a]/15"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {summaryError && (
          <p role="alert" className="mt-3 text-xs font-medium text-[#c93b3b]">
            {t('common.errorPrefix')}: {summaryError}
          </p>
        )}

        {isIngesting && (
          <div
            role="status"
            aria-live="polite"
            data-testid="ingest-progress-panel"
            className="hairline-border mt-4 rounded-[8px] bg-[#f1faee] p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-2 font-medium text-[#1a2332]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2d8b8b]" aria-hidden="true" />
                <span>{ingestProgressMsg ?? t('noteDetail.ingestingBtn')}</span>
              </span>
              <span className="tabular-nums font-medium text-[#2d8b8b]">
                {Math.round(ingestProgressPct)}%
                {ingestElapsedSeconds > 0
                  ? ` · ${t('studio.elapsedSeconds', { seconds: ingestElapsedSeconds })}`
                  : ''}
              </span>
            </div>
            <progress
              data-testid="ingest-progress-bar"
              className="studio-progress mt-2 block h-2.5 w-full"
              max={100}
              value={Math.min(100, Math.max(4, ingestProgressPct))}
              aria-label={ingestProgressMsg ?? t('noteDetail.ingestingBtn')}
            />
          </div>
        )}

        {ingestNotice && (
          <div
            role="status"
            aria-live="polite"
            data-testid="ingest-fallback-notice"
            className="mt-3 flex items-start justify-between gap-2.5 rounded-[8px] border border-[#b8732a]/30 bg-[#fdf5eb] px-4 py-2.5 text-xs text-[#8f5414]"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
              <span>
                <strong className="font-semibold">{t('studio.noticeLabel')}:</strong>{' '}
                {ingestNotice}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setIngestNotice(null)}
              aria-label={t('common.dismiss')}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-[#8f5414] hover:bg-[#b8732a]/15"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {ingestError && (
          <p role="alert" className="mt-3 text-xs font-medium text-[#c93b3b]">
            {t('common.errorPrefix')}: {ingestError}
          </p>
        )}

        {/* YAML Metadata Card */}
        <div className="hairline-border mt-5 rounded-[8px] bg-[#f1faee] p-4">
          <h2 className="font-heading text-xs font-semibold text-[#1a2332]">
            {t('noteDetail.metadataHeading')}
          </h2>
          <dl className="mt-2.5 grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt className="text-[#4a5b6c]">{t('noteDetail.fieldId')}</dt>
              <dd className="tabular-nums font-medium text-[#1a2332]">{note.id}</dd>
            </div>
            <div>
              <dt className="text-[#4a5b6c]">{t('noteDetail.fieldDate')}</dt>
              <dd className="tabular-nums font-medium text-[#1a2332]">{note.date}</dd>
            </div>
            <div>
              <dt className="text-[#4a5b6c]">{t('noteDetail.fieldLanguage')}</dt>
              <dd className="font-medium text-[#1a2332]">{note.language}</dd>
            </div>
            <div>
              <dt className="text-[#4a5b6c]">{t('noteDetail.fieldTemplate')}</dt>
              <dd className="font-medium text-[#1a2332]">{note.template_used}</dd>
            </div>
            <div>
              <dt className="text-[#4a5b6c]">{t('noteDetail.fieldTags')}</dt>
              <dd className="font-medium text-[#1a2332]">
                {note.tags.length > 0 ? note.tags.join(', ') : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-[#4a5b6c]">{t('noteDetail.fieldPath')}</dt>
              <dd className="truncate font-mono text-[11px] text-[#1a2332]">
                data/notes_wiki/raw/notes/{note.id}.md
              </dd>
            </div>
          </dl>
          {note.summary && (
            <p className="mt-2.5 border-t border-[#1a2332]/10 pt-2 text-xs text-[#4a5b6c]">
              <strong className="font-medium text-[#1a2332]">{t('noteDetail.fieldSummary')}:</strong>{' '}
              {note.summary}
            </p>
          )}
        </div>
      </section>

      {/* Quick Recall Content Summary Card */}
      {note.ai_summary && (
        <section
          data-testid="note-summary-card"
          className="hairline-border rounded-[8px] bg-[#ffffff] p-5 sm:p-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1a2332]/10 pb-3">
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
              <h2 className="font-heading text-base font-semibold text-[#1a2332]">
                {t('noteDetail.summaryCardTitle')}
              </h2>
              <span className="rounded-[4px] bg-[#243247]/8 px-2 py-0.5 font-mono text-[11px] font-medium text-[#4a5b6c]">
                {note.ai_summary.provider} · {note.ai_summary.model_used}
              </span>
              {note.ai_summary.fallback_used && (
                <span className="rounded-[4px] border border-[#b8732a]/30 bg-[#fdf5eb] px-2 py-0.5 text-[11px] font-medium text-[#8f5414]">
                  {t('noteDetail.summaryFallbackBadge')}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopySummary}
                aria-label={t('noteDetail.copySummaryBtn')}
                className="hairline-border inline-flex min-h-[28px] items-center gap-1.5 rounded-[4px] bg-[#f1faee] px-2.5 py-1 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/30"
              >
                {summaryCopyState === 'copied' ? (
                  <Check className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {summaryCopyState === 'copied'
                    ? t('noteDetail.copied')
                    : summaryCopyState === 'failed'
                      ? t('noteDetail.copyFailed')
                      : t('noteDetail.copySummaryBtn')}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setSummaryCollapsed((prev) => !prev)}
                aria-expanded={!summaryCollapsed}
                className="hairline-border inline-flex min-h-[28px] items-center gap-1 rounded-[4px] bg-[#ffffff] px-2.5 py-1 text-xs font-medium text-[#4a5b6c] hover:bg-[#f1faee] hover:text-[#1a2332]"
              >
                {summaryCollapsed ? (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('noteDetail.expandSummary')}</span>
                  </>
                ) : (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('noteDetail.collapseSummary')}</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {!summaryCollapsed && (
            <div className="mt-4 space-y-4">
              {note.ai_summary.tldr && (
                <div className="hairline-border rounded-[8px] bg-[#f1faee] p-3.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-[#2d8b8b]">
                    {t('noteDetail.summaryTldrLabel')}
                  </div>
                  <p className="mt-1 text-sm font-medium leading-relaxed text-[#1a2332]">
                    {note.ai_summary.tldr}
                  </p>
                </div>
              )}

              {note.ai_summary.key_topics.length > 0 && (
                <div>
                  <div className="text-[11px] font-semibold text-[#4a5b6c]">
                    {t('noteDetail.summaryTopicsLabel')}
                  </div>
                  <ul className="mt-1.5 flex flex-wrap gap-1.5">
                    {note.ai_summary.key_topics.map((topic) => (
                      <li
                        key={topic}
                        className="rounded-[4px] bg-[#a8dadc]/30 px-2.5 py-0.5 text-xs font-medium text-[#1a2332]"
                      >
                        {topic}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="border-t border-[#1a2332]/10 pt-3">
                <MarkdownReader content={note.ai_summary.summary_markdown} />
              </div>
            </div>
          )}
        </section>
      )}

      {/* Transcript Viewer / Inline Editor for Un-Ingested Notes */}
      {isEditing ? (
        <section
          data-testid="note-edit-workspace"
          className="hairline-border rounded-[8px] bg-[#ffffff] p-5 sm:p-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1a2332]/10 pb-3">
            <h2 className="font-heading text-base font-semibold text-[#1a2332]">
              {t('noteDetail.editHeading')}
            </h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={requestCancelEdit}
                disabled={isSavingEdit}
                className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#ffffff] px-3 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
              >
                <span>{t('noteDetail.cancelEditBtn')}</span>
              </button>
              <button
                type="button"
                data-testid="save-note-edit-btn"
                onClick={handleSaveEdit}
                disabled={isSavingEdit}
                className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
              >
                {isSavingEdit ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {isSavingEdit ? t('noteDetail.savingEditBtn') : t('noteDetail.saveChangesBtn')}
                </span>
              </button>
            </div>
          </div>

          {editError && (
            <p
              role="alert"
              data-testid="note-edit-error"
              className="mt-3 rounded-[4px] border border-[#c93b3b]/30 bg-[#c93b3b]/10 px-3 py-2 text-xs font-medium text-[#c93b3b]"
            >
              {editError}
            </p>
          )}

          <div className="mt-4 space-y-4">
            <div>
              <label
                htmlFor="note-edit-title"
                className="block text-xs font-semibold text-[#1a2332]"
              >
                {t('noteDetail.editTitleLabel')}
              </label>
              <input
                id="note-edit-title"
                type="text"
                maxLength={200}
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-3 py-2 text-sm text-[#1a2332]"
              />
            </div>

            <div>
              <label
                htmlFor="note-edit-tag-input"
                className="block text-xs font-semibold text-[#1a2332]"
              >
                {t('noteDetail.fieldTags')}
              </label>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {editTags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1 rounded-[4px] bg-[#a8dadc]/35 px-2.5 py-0.5 text-xs font-medium text-[#1a2332]"
                  >
                    <span>{tag}</span>
                    <button
                      type="button"
                      onClick={() => removeEditTag(tag)}
                      aria-label={t('noteDetail.removeTagAria', { tag })}
                      className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[#1a2332]/70 hover:bg-[#1a2332]/10 hover:text-[#1a2332]"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
              <div className="mt-2 flex gap-2">
                <input
                  id="note-edit-tag-input"
                  type="text"
                  maxLength={60}
                  value={editTagInput}
                  onChange={(e) => setEditTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      addEditTag(editTagInput);
                    }
                  }}
                  placeholder={t('noteDetail.addTagPlaceholder')}
                  className="hairline-border flex-1 rounded-[4px] bg-[#ffffff] px-3 py-1.5 text-xs text-[#1a2332]"
                />
                <button
                  type="button"
                  onClick={() => addEditTag(editTagInput)}
                  className="hairline-border inline-flex items-center gap-1 rounded-[4px] bg-[#f1faee] px-3 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/30"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('noteDetail.addTagBtn')}</span>
                </button>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="note-edit-content"
                  className="block text-xs font-semibold text-[#1a2332]"
                >
                  {t('noteDetail.editContentLabel')}
                </label>
                <div
                  role="group"
                  aria-label={t('noteDetail.editTabLabel')}
                  className="hairline-border inline-flex rounded-[4px] bg-[#f1faee] p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={editTab === 'write'}
                    onClick={() => setEditTab('write')}
                    className={`rounded-[3px] px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      editTab === 'write'
                        ? 'bg-[#2d8b8b] text-white'
                        : 'text-[#4a5b6c] hover:text-[#1a2332]'
                    }`}
                  >
                    {t('noteDetail.writeTab')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={editTab === 'preview'}
                    onClick={() => setEditTab('preview')}
                    className={`rounded-[3px] px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      editTab === 'preview'
                        ? 'bg-[#2d8b8b] text-white'
                        : 'text-[#4a5b6c] hover:text-[#1a2332]'
                    }`}
                  >
                    {t('noteDetail.previewTab')}
                  </button>
                </div>
              </div>

              {editTab === 'write' ? (
                <textarea
                  id="note-edit-content"
                  rows={14}
                  value={editContent}
                  onChange={(e) => setEditContent(e.target.value)}
                  className="hairline-border mt-2 w-full rounded-[4px] bg-[#ffffff] p-3 font-mono text-[13px] leading-[1.7] text-[#1a2332]"
                />
              ) : (
                <div className="hairline-border mt-2 min-h-[240px] rounded-[4px] bg-[#f1faee] p-4">
                  <MarkdownReader content={editContent} />
                </div>
              )}
            </div>
          </div>
        </section>
      ) : (
        <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1a2332]/10 pb-3">
          <h2 className="font-heading text-base font-semibold text-[#1a2332]">
            {t('noteDetail.scriptHeading')}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label={t('noteDetail.viewModeLabel')}
              data-testid="note-view-mode-toggle"
              className="hairline-border inline-flex rounded-[4px] bg-[#f1faee] p-0.5"
            >
              <button
                type="button"
                aria-pressed={viewMode === 'formatted'}
                onClick={() => setViewMode('formatted')}
                className={`rounded-[3px] px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  viewMode === 'formatted'
                    ? 'bg-[#2d8b8b] text-white'
                    : 'text-[#4a5b6c] hover:text-[#1a2332]'
                }`}
              >
                {t('noteDetail.viewFormatted')}
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'raw'}
                onClick={() => setViewMode('raw')}
                className={`rounded-[3px] px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  viewMode === 'raw'
                    ? 'bg-[#2d8b8b] text-white'
                    : 'text-[#4a5b6c] hover:text-[#1a2332]'
                }`}
              >
                {t('noteDetail.viewRaw')}
              </button>
            </div>

            <button
              type="button"
              onClick={handleCopy}
              aria-label={t('noteDetail.copyScriptBtn')}
              className="hairline-border inline-flex min-h-[28px] items-center gap-1.5 rounded-[4px] bg-[#f1faee] px-2.5 py-1 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/30"
            >
              {copyState === 'copied' ? (
                <Check className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>
                {copyState === 'copied'
                  ? t('noteDetail.copied')
                  : copyState === 'failed'
                    ? t('noteDetail.copyFailed')
                    : t('noteDetail.copyScriptBtn')}
              </span>
            </button>
            <span className="visually-hidden" role="status">
              {copyState === 'copied'
                ? t('noteDetail.copied')
                : copyState === 'failed'
                  ? t('noteDetail.copyFailed')
                  : ''}
            </span>
          </div>
        </div>

        {viewMode === 'formatted' ? (
          <div className="mt-4">
            <MarkdownReader content={note.final_transcript || note.raw_markdown} />
          </div>
        ) : (
          <pre
            ref={scriptRef}
            className="mt-4 max-w-[72ch] whitespace-pre-wrap font-mono text-[13px] leading-[1.7] text-[#1a2332]"
          >
            {note.final_transcript || note.raw_markdown}
          </pre>
        )}

        {(note.wiki_reference_path || linkedPages.length > 0) && (
          <div className="mt-6 border-t border-[#1a2332]/10 pt-4">
            <h3 className="font-heading text-xs font-semibold text-[#1a2332]">
              {t('noteDetail.linkedPagesHeading')}
            </h3>
            <ul className="mt-2 flex flex-wrap gap-2">
              {note.wiki_reference_path && (
                <li className="rounded-[4px] bg-[#a8dadc]/30 px-2.5 py-1 font-mono text-[11px] text-[#1a2332]">
                  {note.wiki_reference_path}
                </li>
              )}
              {linkedPages.map((p) => (
                <li
                  key={p}
                  className="rounded-[4px] bg-[#a8dadc]/30 px-2.5 py-1 font-mono text-[11px] text-[#1a2332]"
                >
                  {p}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
      )}

      {/* Custom Ocean Depths Unsaved-Changes Confirmation Modal */}
      {discardAction && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="unsaved-changes-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1a2332]/55 p-4"
        >
          <div className="modal-shadow w-full max-w-md rounded-[8px] border border-[#1a2332]/15 bg-[#ffffff] p-5">
            <h2
              id="unsaved-changes-title"
              className="font-heading text-base font-semibold text-[#1a2332]"
            >
              {t('noteDetail.unsavedChangesTitle')}
            </h2>
            <p className="mt-2 text-xs text-[#4a5b6c]">
              {t('noteDetail.unsavedChangesBody')}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDiscardAction(null)}
                className="hairline-border rounded-[4px] bg-[#ffffff] px-3 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
              >
                {t('noteDetail.keepEditingBtn')}
              </button>
              <button
                type="button"
                data-testid="confirm-discard-edit-btn"
                onClick={confirmDiscard}
                className="rounded-[4px] bg-[#c93b3b] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#a92f2f]"
              >
                {t('noteDetail.discardChangesBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
