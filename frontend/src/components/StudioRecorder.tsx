import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  GripVertical,
  Mic,
  MonitorPlay,
  Pause,
  Play,
  Save,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import { apiClient, formatBytes, formatDuration } from '@/api/client';
import { useI18n } from '@/i18n';
import type {
  AudioClipItem,
  DraftState,
  FinalizeDraftResult,
  SpeakingLanguage,
  TeleprompterOpenTarget,
  TemplateDefinition,
  TemplateId,
} from '@/types/api';

interface StudioRecorderProps {
  draft: DraftState | null;
  speakingLanguage: SpeakingLanguage;
  onSpeakingLanguageChange: (lang: SpeakingLanguage) => void;
  onDraftChange: (draft: DraftState | null) => void;
  onNoteFinalized: (result: FinalizeDraftResult) => void;
  onOpenTeleprompter: (target: TeleprompterOpenTarget) => void;
}

const DEFAULT_TEMPLATES: TemplateDefinition[] = [
  {
    id: 'default_hook_middle_end',
    name: 'Default (Hook → Middle → End)',
    description: 'Opening hook, structured middle points, and clear ending summary.',
    sections: ['Opening (Hook)', 'Middle (Detailed Explanation)', 'Ending (Summary)'],
  },
  {
    id: 'youtube_tutorial',
    name: 'YouTube Tutorial',
    description: 'Problem setup, step-by-step walkthrough, pitfalls, and CTA.',
    sections: ['Hook', 'Prerequisites', 'Step-by-Step Walkthrough', 'Recap & CTA'],
  },
  {
    id: 'reporting_asset_overview',
    name: 'Reporting / Asset Overview',
    description: 'Executive summary, key metrics, breakdown, and action items.',
    sections: ['Executive Summary', 'Key Highlights', 'Detailed Breakdown', 'Next Steps'],
  },
  {
    id: 'short_form_60s',
    name: '60-Second Short-Form Video',
    description: 'Fast 3-second hook, punchy core insight, and 1-sentence takeaway.',
    sections: ['3s Hook', 'Core Value (35s)', 'Payoff & CTA (20s)'],
  },
  {
    id: 'storytelling',
    name: 'Storytelling',
    description: 'Scene setting, turning point, lesson learned, and reflection.',
    sections: ['Scene & Tension', 'Turning Point', 'Lesson Learned'],
  },
  {
    id: 'custom',
    name: 'Custom Outline',
    description: 'Provide your own section headings.',
    sections: [],
  },
];

export const StudioRecorder: React.FC<StudioRecorderProps> = ({
  draft,
  speakingLanguage,
  onSpeakingLanguageChange,
  onDraftChange,
  onNoteFinalized,
  onOpenTeleprompter,
}) => {
  const { t } = useI18n();

  const [templates, setTemplates] = useState<TemplateDefinition[]>(DEFAULT_TEMPLATES);
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [draggedClipId, setDraggedClipId] = useState<string | null>(null);
  const [dragOverClipId, setDragOverClipId] = useState<string | null>(null);

  const [isRefining, setIsRefining] = useState(false);
  const [refineProgressLabel, setRefineProgressLabel] = useState<string | null>(null);
  const [isStructuring, setIsStructuring] = useState(false);
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [liveStatusAnnouncement, setLiveStatusAnnouncement] = useState('');

  const [titleInput, setTitleInput] = useState(draft?.title ?? '');
  const [tagsInput, setTagsInput] = useState((draft?.tags ?? []).join(', '));
  const [cleanedDraftText, setCleanedDraftText] = useState(draft?.stage1_cleaned_draft ?? '');
  const [structuredScriptText, setStructuredScriptText] = useState(
    draft?.stage2_structured_script ?? '',
  );
  const [selectedTemplate, setSelectedTemplate] = useState<TemplateId>(
    draft?.template_id ?? 'default_hook_middle_end',
  );
  const [customOutline, setCustomOutline] = useState(draft?.custom_outline ?? '');
  const [activeStage, setActiveStage] = useState<'capture' | 'stage1' | 'stage2'>('capture');

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const recordSecondsRef = useRef(0);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    apiClient
      .getTemplates()
      .then((list) => {
        if (Array.isArray(list) && list.length > 0) setTemplates(list);
      })
      .catch(() => {
        // use DEFAULT_TEMPLATES fallback
      });
  }, []);

  useEffect(() => {
    if (!draft) return;
    setTitleInput(draft.title || '');
    setTagsInput((draft.tags || []).join(', '));
    setCleanedDraftText(draft.stage1_cleaned_draft || '');
    setStructuredScriptText(draft.stage2_structured_script || '');
    setSelectedTemplate(draft.template_id || 'default_hook_middle_end');
    setCustomOutline(draft.custom_outline || '');
    if (draft.status === 'awaiting_stage2_review') {
      setActiveStage('stage2');
    } else if (draft.status === 'awaiting_stage1_review') {
      setActiveStage('stage1');
    } else {
      setActiveStage('capture');
    }
  }, [draft?.draft_id, draft?.status]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((tr) => tr.stop());
      }
      if (audioPlayerRef.current) {
        audioPlayerRef.current.pause();
      }
    };
  }, []);

  const ensureDraft = async (): Promise<DraftState> => {
    if (draft) return draft;
    const created = await apiClient.createDraft(speakingLanguage);
    onDraftChange(created);
    return created;
  };

  const handleStartRecording = async () => {
    setErrorMessage(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setErrorMessage(t('studio.micDenied'));
      return;
    }
    try {
      const activeDraft = await ensureDraft();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      chunksRef.current = [];
      recordSecondsRef.current = 0;
      setRecordSeconds(0);

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        if (timerRef.current) {
          window.clearInterval(timerRef.current);
          timerRef.current = null;
        }
        stream.getTracks().forEach((tr) => tr.stop());
        streamRef.current = null;
        setIsRecording(false);

        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        if (blob.size > 0) {
          const ext = blob.type.includes('mp4') ? 'm4a' : 'webm';
          const filename = `clip_${Date.now()}.${ext}`;
          try {
            const updated = await apiClient.uploadClip(
              activeDraft.draft_id,
              blob,
              filename,
              Math.max(1, recordSecondsRef.current),
            );
            onDraftChange(updated);
          } catch (err) {
            setErrorMessage(err instanceof Error ? err.message : 'Failed to upload clip');
          }
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start(250);
      setIsRecording(true);
      timerRef.current = window.setInterval(() => {
        recordSecondsRef.current += 1;
        setRecordSeconds(recordSecondsRef.current);
      }, 1000);
    } catch {
      setErrorMessage(t('studio.micDenied'));
    }
  };

  const handleStopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMessage(null);
    try {
      const activeDraft = await ensureDraft();
      const updated = await apiClient.uploadClip(activeDraft.draft_id, file, file.name);
      onDraftChange(updated);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to import audio file');
    }
  };

  const handleTogglePlayClip = (clip: AudioClipItem) => {
    if (!draft) return;
    if (playingClipId === clip.clip_id) {
      audioPlayerRef.current?.pause();
      setPlayingClipId(null);
      return;
    }
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
    }
    const audio = new Audio(apiClient.getClipAudioUrl(draft.draft_id, clip.clip_id));
    audio.onended = () => setPlayingClipId(null);
    audio.onerror = () => setPlayingClipId(null);
    audioPlayerRef.current = audio;
    setPlayingClipId(clip.clip_id);
    audio.play().catch(() => setPlayingClipId(null));
  };

  const commitReorder = async (newOrder: AudioClipItem[]) => {
    if (!draft) return;
    const clipIds = newOrder.map((c) => c.clip_id);
    onDraftChange({ ...draft, clips: newOrder.map((c, idx) => ({ ...c, order: idx })) });
    try {
      const updated = await apiClient.reorderClips(draft.draft_id, clipIds);
      onDraftChange(updated);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to reorder clips');
    }
  };

  const handleMoveClip = async (index: number, delta: -1 | 1) => {
    if (!draft) return;
    const target = index + delta;
    if (target < 0 || target >= draft.clips.length) return;
    const copy = [...draft.clips];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved);
    setLiveStatusAnnouncement(
      `${t('studio.clipLabel', { index: target + 1 })} (${target + 1}/${copy.length})`,
    );
    await commitReorder(copy);
  };

  const handleDropOnClip = async (targetClipId: string) => {
    if (!draft || !draggedClipId || draggedClipId === targetClipId) {
      setDraggedClipId(null);
      setDragOverClipId(null);
      return;
    }
    const fromIndex = draft.clips.findIndex((c) => c.clip_id === draggedClipId);
    const toIndex = draft.clips.findIndex((c) => c.clip_id === targetClipId);
    setDraggedClipId(null);
    setDragOverClipId(null);
    if (fromIndex < 0 || toIndex < 0) return;
    const copy = [...draft.clips];
    const [moved] = copy.splice(fromIndex, 1);
    copy.splice(toIndex, 0, moved);
    await commitReorder(copy);
  };

  const handleConfirmDeleteClip = async (clipId: string) => {
    if (!draft) return;
    setConfirmDeleteId(null);
    try {
      const updated = await apiClient.deleteClip(draft.draft_id, clipId);
      onDraftChange(updated);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to delete clip');
    }
  };

  const handleRefine = async () => {
    if (!draft || draft.clips.length === 0) return;
    setErrorMessage(null);
    setIsRefining(true);
    setRefineProgressLabel(t('studio.refiningProgress'));
    let streamedText = '';
    try {
      await apiClient.refineDraftStream(draft.draft_id, speakingLanguage, {
        onProgress: (payload) => {
          if (typeof payload.message === 'string') setRefineProgressLabel(payload.message);
        },
        onToken: (tok) => {
          streamedText += tok;
          setCleanedDraftText(streamedText);
        },
        onPaused: (updatedDraft) => {
          onDraftChange(updatedDraft);
          setCleanedDraftText(updatedDraft.stage1_cleaned_draft || streamedText);
          setActiveStage('stage1');
        },
        onError: (msg) => {
          setErrorMessage(msg);
        },
      });
      // Ensure latest state is synced even if stream finished without paused event
      const refreshed = await apiClient.getDraft(draft.draft_id);
      onDraftChange(refreshed);
      if (refreshed.stage1_cleaned_draft) {
        setCleanedDraftText(refreshed.stage1_cleaned_draft);
      }
      setActiveStage('stage1');
    } catch {
      // Fallback to non-streaming POST /refine
      try {
        const updated = await apiClient.refineDraft(draft.draft_id, speakingLanguage);
        onDraftChange(updated);
        setCleanedDraftText(updated.stage1_cleaned_draft);
        setActiveStage('stage1');
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Refinement failed');
      }
    } finally {
      setIsRefining(false);
      setRefineProgressLabel(null);
    }
  };

  const handleStructure = async () => {
    if (!draft || !cleanedDraftText.trim()) return;
    setErrorMessage(null);
    setIsStructuring(true);
    let streamed = '';
    try {
      await apiClient.structureDraftStream(
        draft.draft_id,
        {
          cleaned_draft: cleanedDraftText,
          template_id: selectedTemplate,
          custom_outline: selectedTemplate === 'custom' ? customOutline : undefined,
        },
        {
          onToken: (tok) => {
            streamed += tok;
            setStructuredScriptText(streamed);
          },
          onPaused: (updatedDraft) => {
            onDraftChange(updatedDraft);
            setStructuredScriptText(updatedDraft.stage2_structured_script || streamed);
            setActiveStage('stage2');
          },
          onError: (msg) => setErrorMessage(msg),
        },
      );
      const refreshed = await apiClient.getDraft(draft.draft_id);
      onDraftChange(refreshed);
      if (refreshed.stage2_structured_script) {
        setStructuredScriptText(refreshed.stage2_structured_script);
      }
      setActiveStage('stage2');
    } catch {
      try {
        const updated = await apiClient.structureDraft(draft.draft_id, {
          cleaned_draft: cleanedDraftText,
          template_id: selectedTemplate,
          custom_outline: selectedTemplate === 'custom' ? customOutline : undefined,
        });
        onDraftChange(updated);
        setStructuredScriptText(updated.stage2_structured_script);
        setActiveStage('stage2');
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Structuring failed');
      }
    } finally {
      setIsStructuring(false);
    }
  };

  const handleFinalizeSave = async (useStage2: boolean) => {
    const content = (useStage2 ? structuredScriptText : cleanedDraftText).trim();
    if (!content) return;
    setErrorMessage(null);
    setIsFinalizing(true);
    try {
      const activeDraft = await ensureDraft();
      const parsedTags = tagsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const fallbackTitle =
        titleInput.trim() ||
        content.split(/\n+/)[0].replace(/^#+\s*/, '').slice(0, 60) ||
        `Voice Note ${new Date().toISOString().slice(0, 10)}`;

      const res = await apiClient.finalizeDraft(activeDraft.draft_id, {
        title: fallbackTitle,
        final_script: content,
        template_used: useStage2 ? selectedTemplate : 'raw_cleaned_draft',
        tags: parsedTags,
      });
      onNoteFinalized(res);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to save note');
    } finally {
      setIsFinalizing(false);
    }
  };

  const wordCount = useMemo(() => {
    const text = (activeStage === 'stage2' ? structuredScriptText : cleanedDraftText).trim();
    if (!text) return 0;
    const latinWords = text.split(/\s+/).filter(Boolean).length;
    const cjkChars = (text.match(/[\u3040-\u30ff\u3400-\u9fff]/g) ?? []).length;
    return Math.max(latinWords, cjkChars);
  }, [activeStage, structuredScriptText, cleanedDraftText]);

  const templateDisplayName = (id: TemplateId): string => {
    switch (id) {
      case 'default_hook_middle_end':
        return t('studio.templateDefault');
      case 'youtube_tutorial':
        return t('studio.templateYoutube');
      case 'reporting_asset_overview':
        return t('studio.templateReporting');
      case 'short_form_60s':
        return t('studio.templateShort60');
      case 'storytelling':
        return t('studio.templateStorytelling');
      case 'custom':
        return t('studio.templateCustom');
    }
  };

  const clips = draft?.clips ?? [];

  return (
    <div className={`mx-auto max-w-5xl space-y-5 p-4 sm:p-6 ${draggedClipId ? 'is-dragging' : ''}`}>
      {/* Screen reader live region for reorder announcements */}
      <div className="visually-hidden" aria-live="polite">
        {liveStatusAnnouncement}
      </div>

      {/* Studio Header & Stepper */}
      <section className="hairline-border flex flex-col justify-between gap-4 rounded-[8px] bg-[#ffffff] p-5 sm:flex-row sm:items-center">
        <div>
          <h1 className="font-heading text-xl font-semibold text-[#1a2332]">{t('studio.title')}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs font-medium">
            {(
              [
                { id: 'capture', label: t('studio.stepCapture') },
                { id: 'stage1', label: t('studio.stepDraft') },
                { id: 'stage2', label: t('studio.stepStructure') },
              ] as const
            ).map((step) => (
              <button
                key={step.id}
                type="button"
                onClick={() => setActiveStage(step.id)}
                className={`rounded-[4px] px-2.5 py-1 transition-colors ${
                  activeStage === step.id
                    ? 'bg-[#2d8b8b] text-white'
                    : 'hairline-border bg-[#f1faee] text-[#1a2332] hover:bg-[#a8dadc]/30'
                }`}
              >
                {step.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 rounded-[4px] bg-[#f1faee] px-3 py-2 hairline-border">
          <label htmlFor="studio-speaking-lang" className="text-xs font-medium text-[#1a2332]">
            {t('studio.speakingLangReminder')}:
          </label>
          <select
            id="studio-speaking-lang"
            value={speakingLanguage}
            onChange={(e) => onSpeakingLanguageChange(e.target.value as SpeakingLanguage)}
            className="hairline-border rounded-[4px] bg-[#ffffff] px-2 py-1 text-xs font-medium text-[#1a2332]"
          >
            <option value="en">English (en)</option>
            <option value="ja">日本語 (ja)</option>
            <option value="zh-Hant">繁體中文 (zh-Hant)</option>
            <option value="zh-Hans">简体中文 (zh-Hans)</option>
          </select>
        </div>
      </section>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-[8px] border border-[#c93b3b]/30 bg-[#c93b3b]/10 px-4 py-3 text-xs font-medium text-[#c93b3b]"
        >
          {t('common.errorPrefix')}: {errorMessage}
        </div>
      )}

      {/* Stage 0: Multi-Clip Capture */}
      {activeStage === 'capture' && (
        <section className="space-y-4">
          <div className="hairline-border flex flex-col items-center justify-between gap-4 rounded-[8px] bg-[#ffffff] p-5 sm:flex-row">
            <div className="flex items-center gap-4">
              {!isRecording ? (
                <button
                  type="button"
                  onClick={handleStartRecording}
                  className="inline-flex items-center gap-2 rounded-[4px] bg-[#2d8b8b] px-5 py-3 text-sm font-medium text-white hover:bg-[#237171]"
                >
                  <Mic className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {clips.length > 0 ? t('studio.recordAnother') : t('studio.recordBtn')}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStopRecording}
                  className="inline-flex items-center gap-2 rounded-[4px] bg-[#c93b3b] px-5 py-3 text-sm font-medium text-white hover:bg-[#a92f2f]"
                >
                  <Square className="h-4 w-4 fill-current" aria-hidden="true" />
                  <span>{t('studio.stopBtn')}</span>
                </button>
              )}

              {isRecording && (
                <div className="flex items-center gap-3">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#c93b3b]">
                    <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-[#c93b3b]" />
                    <span>{t('studio.recordingLive')}</span>
                  </span>
                  <span className="tabular-nums font-heading text-base font-semibold text-[#1a2332]">
                    {formatDuration(recordSeconds)}
                  </span>
                  <div className="flex h-5 items-end gap-0.5" aria-hidden="true">
                    {[0, 1, 2, 3, 4].map((bar) => (
                      <span
                        key={bar}
                        className="wave-bar w-1 rounded-full bg-[#2d8b8b]"
                        style={{
                          height: '100%',
                          animationDelay: `${bar * 0.14}s`,
                        }}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,.webm,.wav,.mp3,.m4a"
                onChange={handleFileUpload}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#f1faee] px-3 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/30"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('studio.uploadClipBtn')}</span>
              </button>
              <span className="hidden text-[11px] text-[#4a5b6c] sm:inline">
                {t('studio.uploadClipHint')}
              </span>
            </div>
          </div>

          {/* Clips List */}
          <div className="hairline-border rounded-[8px] bg-[#ffffff] p-5">
            <div className="flex items-center justify-between">
              <h2 className="font-heading text-base font-semibold text-[#1a2332]">
                {t('studio.clipsHeading', { count: clips.length })}
              </h2>
              <span className="text-[11px] text-[#4a5b6c]">{t('status.audioAutoDeleted')}</span>
            </div>

            {clips.length === 0 ? (
              <p className="py-8 text-center text-sm text-[#4a5b6c]">{t('studio.clipsEmpty')}</p>
            ) : (
              <ul className="mt-3 divide-y divide-[#1a2332]/10">
                {clips.map((clip, idx) => {
                  const isPlaying = playingClipId === clip.clip_id;
                  const isConfirming = confirmDeleteId === clip.clip_id;
                  const isDragOver = dragOverClipId === clip.clip_id;
                  return (
                    <li
                      key={clip.clip_id}
                      draggable
                      onDragStart={() => setDraggedClipId(clip.clip_id)}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOverClipId(clip.clip_id);
                      }}
                      onDragLeave={() => setDragOverClipId(null)}
                      onDrop={(e) => {
                        e.preventDefault();
                        handleDropOnClip(clip.clip_id);
                      }}
                      onDragEnd={() => {
                        setDraggedClipId(null);
                        setDragOverClipId(null);
                      }}
                      className={`flex flex-wrap items-center justify-between gap-3 py-3 transition-colors ${
                        isDragOver ? 'border-t-2 border-[#2d8b8b] bg-[#a8dadc]/15' : ''
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <span
                          className="drag-handle inline-flex h-8 w-8 items-center justify-center rounded-[4px] text-[#4a5b6c] hover:bg-[#f1faee] hover:text-[#1a2332]"
                          title={t('studio.dragHandleLabel', { index: idx + 1 })}
                        >
                          <GripVertical className="h-4 w-4" aria-hidden="true" />
                        </span>

                        <button
                          type="button"
                          onClick={() => handleTogglePlayClip(clip)}
                          aria-label={isPlaying ? t('studio.pauseClip') : t('studio.playClip')}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-[4px] bg-[#2d8b8b] text-white hover:bg-[#237171]"
                        >
                          {isPlaying ? (
                            <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <Play className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </button>

                        <div>
                          <div className="text-sm font-medium text-[#1a2332]">
                            {t('studio.clipLabel', { index: idx + 1 })}
                          </div>
                          <div className="tabular-nums text-xs text-[#4a5b6c]">
                            {formatDuration(clip.duration_seconds)} · {formatBytes(clip.size_bytes)} ·{' '}
                            {clip.filename}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleMoveClip(idx, -1)}
                          disabled={idx === 0}
                          aria-label={t('studio.moveUp')}
                          className="hairline-border inline-flex h-8 w-8 items-center justify-center rounded-[4px] text-[#1a2332] hover:bg-[#f1faee] disabled:opacity-35"
                        >
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleMoveClip(idx, 1)}
                          disabled={idx === clips.length - 1}
                          aria-label={t('studio.moveDown')}
                          className="hairline-border inline-flex h-8 w-8 items-center justify-center rounded-[4px] text-[#1a2332] hover:bg-[#f1faee] disabled:opacity-35"
                        >
                          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>

                        {!isConfirming ? (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(clip.clip_id)}
                            aria-label={t('studio.deleteClip')}
                            className="hairline-border inline-flex h-8 w-8 items-center justify-center rounded-[4px] text-[#c93b3b] hover:bg-[#c93b3b]/10"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        ) : (
                          <div className="flex items-center gap-1.5 rounded-[4px] bg-[#c93b3b]/10 px-2 py-1">
                            <span className="text-[11px] font-medium text-[#c93b3b]">
                              {t('studio.confirmDeleteClip')}
                            </span>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="hairline-border rounded-[4px] bg-[#ffffff] px-2 py-0.5 text-[11px] text-[#1a2332]"
                            >
                              {t('studio.cancel')}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleConfirmDeleteClip(clip.clip_id)}
                              className="rounded-[4px] bg-[#c93b3b] px-2 py-0.5 text-[11px] font-medium text-white"
                            >
                              {t('studio.confirm')}
                            </button>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="mt-5 flex justify-end border-t border-[#1a2332]/10 pt-4">
              <button
                type="button"
                onClick={handleRefine}
                disabled={clips.length === 0 || isRefining}
                className="inline-flex items-center gap-2 rounded-[4px] bg-[#2d8b8b] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#237171] disabled:opacity-50"
              >
                <Sparkles className="h-4 w-4" aria-hidden="true" />
                <span>
                  {isRefining
                    ? refineProgressLabel ?? t('studio.refiningProgress')
                    : t('studio.refineBtn')}
                </span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Stage 1 & Stage 2 Shared Title/Tags + Editor */}
      {activeStage !== 'capture' && (
        <section className="hairline-border space-y-4 rounded-[8px] bg-[#ffffff] p-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="draft-title-input"
                className="block font-heading text-xs font-medium text-[#1a2332]"
              >
                {t('studio.draftTitleLabel')}
              </label>
              <input
                id="draft-title-input"
                type="text"
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                placeholder={t('studio.draftTitlePlaceholder')}
                className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-3 py-2 text-sm text-[#1a2332]"
              />
            </div>
            <div>
              <label
                htmlFor="draft-tags-input"
                className="block font-heading text-xs font-medium text-[#1a2332]"
              >
                {t('studio.draftTagsLabel')}
              </label>
              <input
                id="draft-tags-input"
                type="text"
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder={t('studio.draftTagsPlaceholder')}
                className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-3 py-2 text-sm text-[#1a2332]"
              />
            </div>
          </div>

          {activeStage === 'stage1' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-heading text-base font-semibold text-[#1a2332]">
                    {t('studio.stage1Heading')}
                  </h2>
                  <p className="text-xs text-[#4a5b6c]">{t('studio.stage1Subheading')}</p>
                </div>
                <span className="tabular-nums rounded-[4px] bg-[#f1faee] px-2.5 py-1 text-xs font-medium text-[#1a2332] hairline-border">
                  {t('studio.wordCount', { count: wordCount })}
                </span>
              </div>

              <label htmlFor="stage1-draft-editor" className="visually-hidden">
                {t('studio.stage1Heading')}
              </label>
              <textarea
                id="stage1-draft-editor"
                rows={12}
                value={cleanedDraftText}
                onChange={(e) => setCleanedDraftText(e.target.value)}
                className="hairline-border w-full max-w-[72ch] rounded-[8px] bg-[#ffffff] p-4 font-body text-[15px] leading-[1.65] text-[#1a2332]"
              />

              {/* Template Picker before Stage 2 */}
              <div className="hairline-border space-y-3 rounded-[8px] bg-[#f1faee] p-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="stage2-template-select"
                      className="block font-heading text-xs font-medium text-[#1a2332]"
                    >
                      {t('studio.templateLabel')}
                    </label>
                    <select
                      id="stage2-template-select"
                      value={selectedTemplate}
                      onChange={(e) => setSelectedTemplate(e.target.value as TemplateId)}
                      className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-3 py-2 text-xs font-medium text-[#1a2332]"
                    >
                      {templates.map((tpl) => (
                        <option key={tpl.id} value={tpl.id}>
                          {templateDisplayName(tpl.id)}
                        </option>
                      ))}
                    </select>
                  </div>

                  {selectedTemplate === 'custom' && (
                    <div>
                      <label
                        htmlFor="custom-outline-input"
                        className="block font-heading text-xs font-medium text-[#1a2332]"
                      >
                        {t('studio.customOutlineLabel')}
                      </label>
                      <textarea
                        id="custom-outline-input"
                        rows={3}
                        value={customOutline}
                        onChange={(e) => setCustomOutline(e.target.value)}
                        placeholder={t('studio.customOutlinePlaceholder')}
                        className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] p-2 text-xs text-[#1a2332]"
                      />
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <button
                    type="button"
                    onClick={() => handleFinalizeSave(false)}
                    disabled={!cleanedDraftText.trim() || isFinalizing}
                    className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#ffffff] px-4 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee] disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {isFinalizing ? t('studio.savingNote') : t('studio.saveDirectBtn')}
                    </span>
                  </button>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        onOpenTeleprompter({
                          title: titleInput.trim() || t('studio.stage1Heading'),
                          script: cleanedDraftText,
                          language: speakingLanguage,
                        })
                      }
                      disabled={!cleanedDraftText.trim()}
                      className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#ffffff] px-3 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/25 disabled:opacity-50"
                    >
                      <MonitorPlay className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t('studio.openTeleprompterDraftBtn')}</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleStructure}
                      disabled={!cleanedDraftText.trim() || isStructuring}
                      className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
                    >
                      <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {isStructuring
                          ? t('studio.structuringProgress')
                          : t('studio.polishTemplateBtn')}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeStage === 'stage2' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-heading text-base font-semibold text-[#1a2332]">
                    {t('studio.stage2Heading')}
                  </h2>
                  <p className="text-xs text-[#4a5b6c]">
                    {templateDisplayName(selectedTemplate)}
                  </p>
                </div>
                <span className="tabular-nums rounded-[4px] bg-[#f1faee] px-2.5 py-1 text-xs font-medium text-[#1a2332] hairline-border">
                  {t('studio.wordCount', { count: wordCount })}
                </span>
              </div>

              <label htmlFor="stage2-draft-editor" className="visually-hidden">
                {t('studio.stage2Heading')}
              </label>
              <textarea
                id="stage2-draft-editor"
                rows={14}
                value={structuredScriptText}
                onChange={(e) => setStructuredScriptText(e.target.value)}
                className="hairline-border w-full max-w-[72ch] rounded-[8px] bg-[#ffffff] p-4 font-body text-[15px] leading-[1.65] text-[#1a2332]"
              />

              <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-[#1a2332]/10 pt-3">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveStage('stage1')}
                    className="hairline-border rounded-[4px] bg-[#ffffff] px-3 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
                  >
                    {t('studio.backToStage1')}
                  </button>
                  <button
                    type="button"
                    onClick={handleStructure}
                    disabled={isStructuring}
                    className="hairline-border rounded-[4px] bg-[#f1faee] px-3 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/30"
                  >
                    {t('studio.tryAnotherTemplateBtn')}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      onOpenTeleprompter({
                        title: titleInput.trim() || t('studio.stage2Heading'),
                        script: structuredScriptText,
                        language: speakingLanguage,
                      })
                    }
                    disabled={!structuredScriptText.trim()}
                    className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#ffffff] px-3.5 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/25 disabled:opacity-50"
                  >
                    <MonitorPlay className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('studio.openTeleprompterDraftBtn')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleFinalizeSave(true)}
                    disabled={!structuredScriptText.trim() || isFinalizing}
                    className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {isFinalizing ? t('studio.savingNote') : t('studio.finalizeSaveBtn')}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
};
