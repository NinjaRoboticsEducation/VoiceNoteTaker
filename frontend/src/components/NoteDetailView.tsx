import React, { useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpenCheck,
  Check,
  CheckCircle2,
  Clock3,
  Copy,
  Lock,
  MonitorPlay,
} from 'lucide-react';
import { apiClient } from '@/api/client';
import { useI18n } from '@/i18n';
import type { SavedNoteDetail, TeleprompterOpenTarget } from '@/types/api';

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
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [linkedPages, setLinkedPages] = useState<string[]>([]);
  const copyTimerRef = useRef<number | null>(null);
  const scriptRef = useRef<HTMLPreElement | null>(null);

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

  const handleIngest = async () => {
    setIsIngesting(true);
    setIngestError(null);
    try {
      const res = await apiClient.ingestNote(note.id);
      onNoteUpdated(res.note);
      setLinkedPages(res.wiki_pages_updated || []);
    } catch (err) {
      setIngestError(err instanceof Error ? err.message : 'Wiki ingestion failed');
    } finally {
      setIsIngesting(false);
    }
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
          onClick={onBack}
          className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#ffffff] px-3 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('noteDetail.backToHome')}</span>
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <span className="hairline-border inline-flex items-center gap-1 rounded-[4px] bg-[#ffffff] px-2.5 py-1 text-xs font-medium text-[#4a5b6c]">
            <Lock className="h-3 w-3" aria-hidden="true" />
            <span>{t('status.readOnlyLocked')}</span>
          </span>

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

      {/* Read-Only Locked Transcript Viewer */}
      <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5 sm:p-6">
        <div className="flex items-center justify-between gap-2 border-b border-[#1a2332]/10 pb-3">
          <h2 className="font-heading text-base font-semibold text-[#1a2332]">
            {t('noteDetail.scriptHeading')}
          </h2>
          <div className="flex items-center gap-2">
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

        <pre
          ref={scriptRef}
          className="mt-4 max-w-[72ch] whitespace-pre-wrap font-body text-[15px] leading-[1.7] text-[#1a2332]"
        >
          {note.final_transcript || note.raw_markdown}
        </pre>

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
    </div>
  );
};
