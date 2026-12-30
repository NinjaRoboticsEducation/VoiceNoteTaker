import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  FilePlus2,
  Loader2,
  MonitorPlay,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { apiClient, SseStreamError } from '@/api/client';
import { MarkdownReader } from '@/components/MarkdownReader';
import { useI18n } from '@/i18n';
import type {
  AskWikiCitation,
  AskWikiResult,
  SavedNoteDetail,
  SpeakingLanguage,
  TeleprompterOpenTarget,
} from '@/types/api';

interface AskWikiViewProps {
  initialPrompt?: string;
  unIngestedCount: number;
  speakingLanguage: SpeakingLanguage;
  onOpenNote: (noteId: string) => void;
  onOpenTeleprompter: (target: TeleprompterOpenTarget) => void;
  onRemixSaved: (note: SavedNoteDetail) => void;
}

export const AskWikiView: React.FC<AskWikiViewProps> = ({
  initialPrompt = '',
  unIngestedCount,
  speakingLanguage,
  onOpenNote,
  onOpenTeleprompter,
  onRemixSaved,
}) => {
  const { t } = useI18n();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [isAsking, setIsAsking] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressMsg, setProgressMsg] = useState<string | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [result, setResult] = useState<AskWikiResult | null>(null);
  const [streamingText, setStreamingText] = useState('');
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [previewNote, setPreviewNote] = useState<SavedNoteDetail | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const [isSavingRemix, setIsSavingRemix] = useState(false);
  const [savedToast, setSavedToast] = useState<string | null>(null);

  useEffect(() => {
    if (initialPrompt) {
      setPrompt(initialPrompt);
      runAsk(initialPrompt);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPrompt]);

  const runAsk = async (queryText: string) => {
    const trimmed = queryText.trim();
    if (!trimmed) return;
    setErrorMsg(null);
    setNoticeMsg(null);
    setSavedToast(null);
    setIsAsking(true);
    setProgressPct(8);
    setElapsedSeconds(0);
    setProgressMsg(t('askWiki.searching'));
    setStreamingText('');
    setResult(null);

    const isRemix = /remix|combine|short|60s|thread|script|統合|リミックス|混編|改寫|改写/i.test(
      trimmed,
    );

    let receivedStreamEvent = false;
    let gotDoneResult = false;
    let acc = '';
    try {
      await apiClient.askWikiStream(
        { prompt: trimmed, mode: isRemix ? 'remix' : 'qa' },
        {
          onProgress: (payload) => {
            receivedStreamEvent = true;
            if (typeof payload.pct === 'number') {
              setProgressPct(Math.min(100, Math.max(0, payload.pct)));
            }
            if (typeof payload.elapsed_seconds === 'number') {
              setElapsedSeconds(payload.elapsed_seconds);
            }
            if (typeof payload.message === 'string' && payload.message.trim()) {
              setProgressMsg(payload.message);
            }
          },
          onNotice: (payload) => {
            receivedStreamEvent = true;
            setNoticeMsg(payload.message || t('studio.fallbackNoticeDefault'));
          },
          onToken: (tok) => {
            receivedStreamEvent = true;
            acc += tok;
            setStreamingText(acc);
          },
          onDone: (payload) => {
            receivedStreamEvent = true;
            const parsed = payload as unknown as AskWikiResult;
            if (parsed && typeof parsed.answer === 'string') {
              gotDoneResult = true;
              setProgressPct(100);
              setResult(parsed);
            }
          },
          onError: (msg) => {
            receivedStreamEvent = true;
            setErrorMsg(msg);
          },
        },
      );
      if (!gotDoneResult && acc) {
        // If stream emitted tokens without final metadata, run structured fallback
        const res = await apiClient.askWiki({
          prompt: trimmed,
          mode: isRemix ? 'remix' : 'qa',
        });
        setResult(res);
      }
    } catch (err) {
      if (err instanceof SseStreamError || receivedStreamEvent) {
        setErrorMsg(err instanceof Error ? err.message : 'Ask Wiki request failed');
      } else {
        // Only fall back to non-streaming POST on genuine pre-stream transport failures
        try {
          const res = await apiClient.askWiki({
            prompt: trimmed,
            mode: isRemix ? 'remix' : 'qa',
          });
          setResult(res);
        } catch (fallbackErr) {
          setErrorMsg(
            fallbackErr instanceof Error ? fallbackErr.message : 'Ask Wiki request failed',
          );
        }
      }
    } finally {
      setIsAsking(false);
      setProgressPct(0);
      setProgressMsg(null);
      setElapsedSeconds(0);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runAsk(prompt);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      // IME-safe Enter handling per modern-web-guidance
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        return;
      }
      e.preventDefault();
      runAsk(prompt);
    }
  };

  const handleOpenCitation = async (citation: AskWikiCitation) => {
    setIsLoadingPreview(true);
    try {
      const detail = await apiClient.getNote(citation.note_id);
      setPreviewNote(detail);
    } catch {
      setPreviewNote(null);
    } finally {
      setIsLoadingPreview(false);
    }
  };

  const answerText = result?.answer ?? streamingText;

  const handleCopy = async () => {
    if (!answerText) return;
    try {
      await navigator.clipboard.writeText(answerText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleSaveAsNewNote = async () => {
    if (!answerText) return;
    setIsSavingRemix(true);
    try {
      const title =
        prompt.trim().slice(0, 56) || `Remix ${new Date().toISOString().slice(0, 10)}`;
      const res = await apiClient.saveNoteFromRemix({
        title,
        content: answerText,
        language: speakingLanguage,
        tags: ['remix', 'ask-wiki'],
        source_note_ids: result?.citations.map((c) => c.note_id) ?? [],
      });
      setSavedToast(t('askWiki.savedRemixToast'));
      onRemixSaved(res.note);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save remix');
    } finally {
      setIsSavingRemix(false);
    }
  };

  const quickPrompts = [
    t('askWiki.quickPrompt1'),
    t('askWiki.quickPrompt2'),
    t('askWiki.quickPrompt3'),
    t('askWiki.quickPrompt4'),
  ];

  const effectiveUnIngested = result?.un_ingested_count ?? unIngestedCount;

  return (
    <div className="mx-auto max-w-6xl p-4 sm:p-6">
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        {/* Main Query & Answer Column */}
        <div className="space-y-5 lg:col-span-2">
          <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5">
            <h1 className="font-heading text-xl font-semibold text-[#1a2332]">
              {t('askWiki.title')}
            </h1>
            <p className="mt-1 text-xs text-[#4a5b6c]">{t('askWiki.subtitle')}</p>

            <form onSubmit={handleSubmit} className="mt-4 space-y-3">
              <label htmlFor="ask-wiki-prompt" className="visually-hidden">
                {t('askWiki.promptPlaceholder')}
              </label>
              <textarea
                id="ask-wiki-prompt"
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={t('askWiki.promptPlaceholder')}
                className="hairline-border w-full rounded-[4px] bg-[#ffffff] p-3 text-sm text-[#1a2332] placeholder:text-[#4a5b6c]/70"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[#4a5b6c]">
                  {t('askWiki.quickPromptsLabel')}
                </span>
                <button
                  type="submit"
                  disabled={isAsking || !prompt.trim()}
                  className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{isAsking ? t('askWiki.searching') : t('askWiki.submitBtn')}</span>
                </button>
              </div>
            </form>

            <div className="mt-3 flex flex-wrap gap-1.5">
              {quickPrompts.map((qp) => (
                <button
                  key={qp}
                  type="button"
                  onClick={() => {
                    setPrompt(qp);
                    runAsk(qp);
                  }}
                  className="hairline-border rounded-[4px] bg-[#f1faee] px-2.5 py-1 text-left text-[11px] font-medium text-[#1a2332] hover:bg-[#a8dadc]/30"
                >
                  {qp}
                </button>
              ))}
            </div>
          </section>

          {effectiveUnIngested > 0 && (
            <div className="flex items-start gap-2.5 rounded-[8px] border border-[#b8732a]/30 bg-[#fdf5eb] px-4 py-3 text-xs text-[#8f5414]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
              <span>{t('askWiki.unIngestedReminder', { count: effectiveUnIngested })}</span>
            </div>
          )}

          {noticeMsg && (
            <div
              role="status"
              aria-live="polite"
              data-testid="askwiki-fallback-notice"
              className="flex items-start justify-between gap-2.5 rounded-[8px] border border-[#b8732a]/30 bg-[#fdf5eb] px-4 py-3 text-xs text-[#8f5414]"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
                <span>
                  <strong className="font-semibold">{t('studio.noticeLabel')}:</strong>{' '}
                  {noticeMsg}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setNoticeMsg(null)}
                aria-label={t('common.dismiss')}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-[#8f5414] hover:bg-[#b8732a]/15"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="rounded-[8px] border border-[#c93b3b]/30 bg-[#c93b3b]/10 px-4 py-3 text-xs font-medium text-[#c93b3b]"
            >
              {t('common.errorPrefix')}: {errorMsg}
            </div>
          )}

          {savedToast && (
            <div
              role="status"
              className="rounded-[8px] border border-[#2d8b8b]/30 bg-[#a8dadc]/25 px-4 py-3 text-xs font-medium text-[#1a2332]"
            >
              {savedToast}
            </div>
          )}

          {/* Answer Card */}
          <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1a2332]/10 pb-3">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
                <h2 className="font-heading text-base font-semibold text-[#1a2332]">
                  {t('askWiki.answerHeading')}
                </h2>
              </div>

              {answerText && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="hairline-border inline-flex items-center gap-1 rounded-[4px] bg-[#f1faee] px-2.5 py-1 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/30"
                  >
                    {copied ? (
                      <Check className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{copied ? t('noteDetail.copied') : t('askWiki.copyAnswer')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      onOpenTeleprompter({
                        title: prompt.trim().slice(0, 48) || t('askWiki.answerHeading'),
                        script: answerText,
                        language: speakingLanguage,
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-[4px] bg-[#2d8b8b] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#237171]"
                  >
                    <MonitorPlay className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('askWiki.openInTeleprompter')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSaveAsNewNote}
                    disabled={isSavingRemix}
                    className="hairline-border inline-flex items-center gap-1 rounded-[4px] bg-[#ffffff] px-2.5 py-1 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
                  >
                    <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('askWiki.saveAsNewNote')}</span>
                  </button>
                </div>
              )}
            </div>

            {isAsking && (
              <div
                role="status"
                aria-live="polite"
                data-testid="askwiki-progress-panel"
                className="hairline-border mt-4 rounded-[8px] bg-[#f1faee] p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-2 font-medium text-[#1a2332]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2d8b8b]" aria-hidden="true" />
                    <span>{progressMsg ?? t('askWiki.searching')}</span>
                  </span>
                  <span className="tabular-nums font-medium text-[#2d8b8b]">
                    {Math.round(progressPct)}%
                    {elapsedSeconds > 0
                      ? ` · ${t('studio.elapsedSeconds', { seconds: elapsedSeconds })}`
                      : ''}
                  </span>
                </div>
                <progress
                  data-testid="askwiki-progress-bar"
                  className="studio-progress mt-2 block h-2.5 w-full"
                  max={100}
                  value={Math.min(100, Math.max(4, progressPct))}
                  aria-label={progressMsg ?? t('askWiki.searching')}
                />
              </div>
            )}

            {!answerText ? (
              <p className="py-8 text-center text-sm text-[#4a5b6c]">
                {isAsking ? t('askWiki.waitingForAnswer') : t('askWiki.noAnswerYet')}
              </p>
            ) : (
              <div className="mt-4 space-y-4">
                <MarkdownReader
                  content={answerText}
                  citations={result?.citations}
                  onCitationClick={handleOpenCitation}
                />

                {result?.citations && result.citations.length > 0 && (
                  <div className="border-t border-[#1a2332]/10 pt-4">
                    <h3 className="font-heading text-xs font-semibold text-[#1a2332]">
                      {t('askWiki.citationsHeading')}
                    </h3>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {result.citations.map((cit) => (
                        <button
                          key={`${cit.note_id}-${cit.label}`}
                          type="button"
                          onClick={() => handleOpenCitation(cit)}
                          className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#a8dadc]/35 px-2.5 py-1 text-xs font-medium text-[#237171] hover:bg-[#a8dadc]/60"
                        >
                          <BookOpen className="h-3 w-3" aria-hidden="true" />
                          <span>
                            [{cit.title}, {cit.date.slice(0, 10)}]
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        {/* Right Source Preview Drawer */}
        <aside className="hairline-border h-fit rounded-[8px] bg-[#ffffff] p-5">
          <div className="flex items-center justify-between border-b border-[#1a2332]/10 pb-3">
            <h2 className="font-heading text-sm font-semibold text-[#1a2332]">
              {t('askWiki.sourcePreviewTitle')}
            </h2>
            {previewNote && (
              <button
                type="button"
                onClick={() => setPreviewNote(null)}
                aria-label={t('askWiki.closePreview')}
                className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-[#4a5b6c] hover:bg-[#f1faee]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {isLoadingPreview ? (
            <p className="py-6 text-center text-xs text-[#4a5b6c]">{t('common.loading')}</p>
          ) : !previewNote ? (
            <p className="py-6 text-xs text-[#4a5b6c]">{t('noteDetail.selectNotePrompt')}</p>
          ) : (
            <div className="mt-3 space-y-3">
              <div>
                <h3 className="font-heading text-sm font-semibold text-[#1a2332]">
                  {previewNote.title}
                </h3>
                <p className="tabular-nums text-[11px] text-[#4a5b6c]">
                  {previewNote.date.slice(0, 10)} · {previewNote.language}
                </p>
              </div>
              <div className="hairline-border max-h-80 overflow-y-auto rounded-[4px] bg-[#f1faee] p-3">
                <MarkdownReader
                  content={previewNote.final_transcript || previewNote.raw_markdown}
                  compact
                />
              </div>
              <button
                type="button"
                onClick={() => onOpenNote(previewNote.id)}
                className="w-full rounded-[4px] bg-[#2d8b8b] px-3 py-2 text-xs font-medium text-white hover:bg-[#237171]"
              >
                {t('askWiki.openFullNote')}
              </button>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
};
