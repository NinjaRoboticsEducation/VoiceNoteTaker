import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  GripVertical,
  Info,
  Loader2,
  Mic,
  MonitorPlay,
  Pause,
  Pencil,
  Play,
  Save,
  Settings2,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { apiClient, formatBytes, formatDuration, SseStreamError } from '@/api/client';
import { TemplateManagerModal } from '@/components/TemplateManagerModal';
import { useI18n } from '@/i18n';
import type {
  AppSettings,
  AudioClipItem,
  DraftState,
  FinalizeDraftResult,
  ProviderOverride,
  SpeakingLanguage,
  StudioDraftEdits,
  StudioLiveWsMessage,
  TeleprompterOpenTarget,
  TemplateDefinition,
  TemplateId,
  TranscriptionSource,
} from '@/types/api';
import {
  createLiveAudioTap,
  type LiveAudioMode,
  type LiveAudioTapHandle,
} from '@/utils/liveAudioCapture';

interface StudioRecorderProps {
  draft: DraftState | null;
  settings: AppSettings | null;
  speakingLanguage: SpeakingLanguage;
  persistedEdits: StudioDraftEdits | null;
  onPersistedEditsChange: (edits: StudioDraftEdits | null) => void;
  onSpeakingLanguageChange: (lang: SpeakingLanguage) => void;
  onDraftChange: (draft: DraftState | null) => void;
  onNoteFinalized: (result: FinalizeDraftResult) => void;
  onOpenTeleprompter: (target: TeleprompterOpenTarget) => void;
  onRefreshSettings?: () => void;
}

const DEFAULT_TEMPLATES: TemplateDefinition[] = [
  {
    id: 'default_hook_middle_end',
    name: 'Default (Hook -> Middle -> Ending)',
    description: 'Balanced spoken presentation script with a warm opening hook, clear main points, and a memorable closing takeaway.',
    sections: ['Opening Hook', 'Main Story & Key Points', 'Closing Takeaway'],
    speaking_style: 'Warm, clear, direct-to-audience talk with smooth spoken transitions between ideas.',
  },
  {
    id: 'youtube_tutorial',
    name: 'YouTube Tutorial',
    description: 'Friendly spoken walkthrough guiding viewers from setup through practical tips and a clear next step.',
    sections: [
      'Opening Hook & Why It Matters',
      'Quick Setup Overview',
      'Walkthrough',
      'Practical Tips & Pitfalls to Avoid',
      'Wrap-Up & Next Step',
    ],
    speaking_style: "Friendly creator teaching a viewer step-by-step in conversational sentences ('First, let's...', 'Watch out for...').",
  },
  {
    id: 'reporting_asset_overview',
    name: 'Reporting / Asset Overview',
    description: 'Plain-English spoken briefing that narrates results, numbers, and next steps naturally instead of reading slide bullets.',
    sections: [
      'Bottom Line Up Front',
      'Key Wins & Numbers',
      'Closer Look at the Details',
      'What Comes Next',
    ],
    speaking_style: 'Confident, plain-English spoken briefing — narrating numbers and takeaways naturally instead of reading slide bullets.',
  },
  {
    id: 'short_form_60s',
    name: 'Short-Form Video (60s)',
    description: 'Tight, punchy spoken script built to deliver smoothly in under 60 seconds.',
    sections: ['Opening Hook', 'Core Insight', 'Punchline & Call to Action'],
    speaking_style: 'Tight, punchy, high-energy spoken sentences built to be delivered smoothly in under 60 seconds.',
  },
  {
    id: 'storytelling',
    name: 'Storytelling',
    description: 'Natural spoken story arc with vivid pacing, a clear turning point, and an authentic reflection.',
    sections: ['Setting the Scene', 'The Challenge', 'The Turning Point', 'What I Learned'],
    speaking_style: 'Natural narrative cadence with clear pacing, vivid spoken imagery, and an authentic closing reflection.',
  },
  {
    id: 'custom',
    name: 'Custom Outline',
    description: 'Provide your own presentation sections or outline structure.',
    sections: [],
    speaking_style: 'Natural, conversational spoken presentation script written to be read aloud smoothly to an audience.',
  },
];

function probeAudioFileDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const audio = document.createElement('audio');
    let settled = false;
    const finish = (val: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.src = '';
      URL.revokeObjectURL(objectUrl);
      resolve(val);
    };
    const timeoutId = window.setTimeout(() => finish(null), 3000);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;
      finish(dur);
    };
    audio.onerror = () => finish(null);
    audio.src = objectUrl;
  });
}

function joinLiveSegments(prev: string, next: string, lang: SpeakingLanguage): string {
  const cleanPrev = prev.trim();
  const cleanNext = next.trim();
  if (!cleanNext) return cleanPrev;
  if (!cleanPrev) return cleanNext;
  if (cleanPrev === cleanNext || cleanPrev.endsWith(cleanNext)) return cleanPrev;
  const isCjk = lang === 'ja' || lang === 'zh-Hant' || lang === 'zh-Hans';
  const endsWithCjk = /[\u3040-\u30ff\u3400-\u9fff]$/.test(cleanPrev);
  const startsWithCjk = /^[\u3040-\u30ff\u3400-\u9fff]/.test(cleanNext);
  const sep = isCjk && endsWithCjk && startsWithCjk ? '' : ' ';
  return `${cleanPrev}${sep}${cleanNext}`;
}

function toLiveAudioMode(engine: string): LiveAudioMode | null {
  const norm = engine.toLowerCase();
  if (norm.includes('gemini')) return 'gemini-live';
  if (norm.includes('sensevoice')) return 'local-sensevoice';
  if (norm.includes('whisper')) return 'local-whisper-tiny';
  return null;
}

function formatLiveEngineBadge(engine: string, t: (key: string) => string): string {
  const norm = engine.toLowerCase();
  if (norm.includes('gemini')) return t('studio.livePreviewEngineGemini');
  if (norm.includes('sensevoice')) return t('studio.livePreviewEngineSenseVoice');
  return t('studio.livePreviewEngineLocal');
}

function getInitialStage(draft: DraftState | null): 'capture' | 'stage1' | 'stage2' {
  if (draft?.status === 'awaiting_stage2_review') return 'stage2';
  if (draft?.status === 'awaiting_stage1_review') return 'stage1';
  return 'capture';
}

export const StudioRecorder: React.FC<StudioRecorderProps> = ({
  draft,
  settings,
  speakingLanguage,
  persistedEdits,
  onPersistedEditsChange,
  onSpeakingLanguageChange,
  onDraftChange,
  onNoteFinalized,
  onOpenTeleprompter,
  onRefreshSettings,
}) => {
  const { t } = useI18n();

  const matchingPersisted =
    persistedEdits &&
    (persistedEdits.draftId === (draft?.draft_id ?? null) ||
      (persistedEdits.draftId === null && Boolean(draft?.draft_id)))
      ? persistedEdits
      : null;

  const [templates, setTemplates] = useState<TemplateDefinition[]>(DEFAULT_TEMPLATES);
  const [templateManagerOpen, setTemplateManagerOpen] = useState(false);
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
  const [aiProgressPct, setAiProgressPct] = useState(0);
  const [aiProgressMessage, setAiProgressMessage] = useState<string | null>(null);
  const [aiProgressDetail, setAiProgressDetail] = useState<string | null>(null);
  const [aiElapsedSeconds, setAiElapsedSeconds] = useState(0);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [autoStopNotice, setAutoStopNotice] = useState<string | null>(null);
  const [importLimitNotice, setImportLimitNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [liveStatusAnnouncement, setLiveStatusAnnouncement] = useState('');

  const [titleInput, setTitleInput] = useState(
    matchingPersisted?.titleInput ?? draft?.title ?? '',
  );
  const [tagsInput, setTagsInput] = useState(
    matchingPersisted?.tagsInput ?? (draft?.tags ?? []).join(', '),
  );
  const [cleanedDraftText, setCleanedDraftText] = useState(
    matchingPersisted?.cleanedDraftText ?? draft?.stage1_cleaned_draft ?? '',
  );
  const [structuredScriptText, setStructuredScriptText] = useState(
    matchingPersisted?.structuredScriptText ?? draft?.stage2_structured_script ?? '',
  );
  const [selectedTemplate, setSelectedTemplate] = useState<TemplateId>(
    matchingPersisted?.selectedTemplate ?? draft?.template_id ?? 'default_hook_middle_end',
  );
  const [customOutline, setCustomOutline] = useState(
    matchingPersisted?.customOutline ?? draft?.custom_outline ?? '',
  );
  const [activeStage, setActiveStage] = useState<'capture' | 'stage1' | 'stage2'>(
    matchingPersisted?.activeStage ?? getInitialStage(draft),
  );
  const [stage1ProviderOverride, setStage1ProviderOverride] = useState<'' | ProviderOverride>(
    matchingPersisted?.stage1ProviderOverride ?? '',
  );
  const [stage2ProviderOverride, setStage2ProviderOverride] = useState<'' | ProviderOverride>(
    matchingPersisted?.stage2ProviderOverride ?? '',
  );
  const [livePreviewEnabled, setLivePreviewEnabled] = useState<boolean>(
    matchingPersisted?.livePreviewEnabled ?? true,
  );
  const [studioLiveWsSupported, setStudioLiveWsSupported] = useState<boolean | null>(null);
  const [liveStatus, setLiveStatus] = useState<
    'idle' | 'warming' | 'listening' | 'finalizing' | 'error'
  >('idle');
  const [liveEngine, setLiveEngine] = useState('local-sensevoice');
  const [liveFinalText, setLiveFinalText] = useState('');
  const [liveInterimText, setLiveInterimText] = useState('');
  const [liveFallbackNotice, setLiveFallbackNotice] = useState<string | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveSpeechActive, setLiveSpeechActive] = useState(false);

  const [editingClipId, setEditingClipId] = useState<string | null>(null);
  const [editingTranscriptText, setEditingTranscriptText] = useState('');
  const [savingTranscriptClipId, setSavingTranscriptClipId] = useState<string | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const recordSecondsRef = useRef(0);
  const autoStopTriggeredRef = useRef(false);
  const activeLimitRef = useRef<number | null>(null);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const liveWsRef = useRef<WebSocket | null>(null);
  const liveTapRef = useRef<LiveAudioTapHandle | null>(null);
  const liveModeRef = useRef<LiveAudioMode>('local-sensevoice');
  const liveFinalTextRef = useRef('');
  const liveFlushResolveRef = useRef<(() => void) | null>(null);
  const lastLiveLevelUpdateRef = useRef(0);
  const syncedDraftIdRef = useRef<string | null>(
    matchingPersisted ? (draft?.draft_id ?? null) : (draft?.draft_id ?? null),
  );
  const skipDraftHydrationRef = useRef(Boolean(matchingPersisted));

  // Compute active recording limit respecting inline Stage 1 override + quota auto-calibration
  const activeRecordingLimitSeconds = useMemo<number | null>(() => {
    if (stage1ProviderOverride === 'local') return null;
    if (stage1ProviderOverride === 'gemini') {
      const effectiveTier =
        settings?.gemini_quota_profile?.detected_tier === 'free'
          ? 'free'
          : (settings?.gemini_plan_tier ?? 'free');
      if (effectiveTier === 'free') {
        const tpm = settings?.gemini_quota_profile?.detected_stt_tpm;
        if (typeof tpm === 'number' && tpm > 0) {
          return Math.min(300, Math.max(30, Math.floor((tpm * 0.9) / 32)));
        }
        return 300;
      }
      return null;
    }
    if (settings && 'cloud_recording_limit_seconds' in settings) {
      return settings.cloud_recording_limit_seconds ?? null;
    }
    const sttProvider =
      settings?.ai_mode === 'local'
        ? 'local'
        : settings?.ai_mode === 'cloud'
          ? 'gemini'
          : settings?.task_routing?.transcription?.provider;
    if (sttProvider === 'gemini') {
      const effectiveTier =
        settings?.gemini_quota_profile?.detected_tier === 'free'
          ? 'free'
          : (settings?.gemini_plan_tier ?? 'free');
      return effectiveTier === 'free' ? 300 : null;
    }
    return null;
  }, [stage1ProviderOverride, settings]);

  useEffect(() => {
    activeLimitRef.current = activeRecordingLimitSeconds;
  }, [activeRecordingLimitSeconds]);

  useEffect(() => {
    apiClient
      .getTemplates()
      .then((list) => {
        if (Array.isArray(list) && list.length > 0) setTemplates(list);
      })
      .catch(() => {
        // use DEFAULT_TEMPLATES fallback
      });
    apiClient
      .getHealth()
      .then((h) => {
        setStudioLiveWsSupported(Boolean(h.studio_live_ws));
      })
      .catch(() => {
        // unknown until user records
      });
  }, []);

  // Only hydrate from backend draft when switching to a different draft ID (never wipe unsaved edits!)
  useEffect(() => {
    if (!draft) return;
    if (skipDraftHydrationRef.current) {
      skipDraftHydrationRef.current = false;
      syncedDraftIdRef.current = draft.draft_id;
      return;
    }
    const prevId = syncedDraftIdRef.current;
    if (prevId === draft.draft_id) return;
    // If we just created a draft while already editing in Studio (prevId === null), preserve local edits
    if (prevId === null && (titleInput || tagsInput || cleanedDraftText || structuredScriptText || customOutline)) {
      syncedDraftIdRef.current = draft.draft_id;
      return;
    }
    syncedDraftIdRef.current = draft.draft_id;
    setTitleInput(draft.title || '');
    setTagsInput((draft.tags || []).join(', '));
    setCleanedDraftText(draft.stage1_cleaned_draft || '');
    setStructuredScriptText(draft.stage2_structured_script || '');
    setSelectedTemplate(draft.template_id || 'default_hook_middle_end');
    setCustomOutline(draft.custom_outline || '');
    setActiveStage(getInitialStage(draft));
  }, [draft, titleInput, tagsInput, cleanedDraftText, structuredScriptText, customOutline]);

  // Continuously persist Studio edits up to App.tsx so Studio -> Settings -> Studio keeps all work
  useEffect(() => {
    onPersistedEditsChange({
      draftId: draft?.draft_id ?? null,
      titleInput,
      tagsInput,
      cleanedDraftText,
      structuredScriptText,
      selectedTemplate,
      customOutline,
      activeStage,
      stage1ProviderOverride,
      stage2ProviderOverride,
      livePreviewEnabled,
    });
  }, [
    draft?.draft_id,
    titleInput,
    tagsInput,
    cleanedDraftText,
    structuredScriptText,
    selectedTemplate,
    customOutline,
    activeStage,
    stage1ProviderOverride,
    stage2ProviderOverride,
    livePreviewEnabled,
    onPersistedEditsChange,
  ]);

  const cleanupLivePreview = () => {
    if (liveFlushResolveRef.current) {
      const done = liveFlushResolveRef.current;
      liveFlushResolveRef.current = null;
      done();
    }
    if (liveTapRef.current) {
      liveTapRef.current.stop();
      liveTapRef.current = null;
    }
    if (liveWsRef.current) {
      const ws = liveWsRef.current;
      liveWsRef.current = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stop' }));
        }
        ws.close();
      } catch {
        // ignore
      }
    }
    setLiveSpeechActive(false);
  };

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      cleanupLivePreview();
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

  const resolveLiveInitialMode = (): LiveAudioMode => {
    const preferredLocal: LiveAudioMode =
      settings?.whisper_models_status?.local?.sensevoice_installed ||
      settings?.whisper_models_status?.echo?.sensevoice_installed
        ? 'local-sensevoice'
        : 'local-whisper-tiny';
    if (stage1ProviderOverride === 'local') return preferredLocal;
    if (stage1ProviderOverride === 'gemini') return 'gemini-live';
    const sttProvider =
      settings?.ai_mode === 'local'
        ? 'local'
        : settings?.ai_mode === 'cloud'
          ? 'gemini'
          : settings?.task_routing?.transcription?.provider;
    return sttProvider === 'gemini' ? 'gemini-live' : preferredLocal;
  };

  const handleStartRecording = async () => {
    setErrorMessage(null);
    setAutoStopNotice(null);
    setLiveError(null);
    setLiveFallbackNotice(null);
    setLiveFinalText('');
    setLiveInterimText('');
    liveFinalTextRef.current = '';
    setLiveStatus('idle');
    setLiveSpeechActive(false);
    autoStopTriggeredRef.current = false;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setErrorMessage(t('studio.micDenied'));
      return;
    }
    try {
      const activeDraft = await ensureDraft();
      let liveSupported = studioLiveWsSupported;
      if (livePreviewEnabled && (liveSupported === null || liveSupported === false)) {
        try {
          const h = await apiClient.getHealth();
          liveSupported = Boolean(h.studio_live_ws);
          setStudioLiveWsSupported(liveSupported);
        } catch {
          liveSupported = studioLiveWsSupported;
        }
      }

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

      // Start Live Speech Preview independently so any WS failure never disrupts clip recording
      if (livePreviewEnabled) {
        if (liveSupported === false) {
          setLiveError(t('studio.livePreviewRestartRequired'));
          setLiveStatus('error');
        } else {
          const initialMode = resolveLiveInitialMode();
          liveModeRef.current = initialMode;
          setLiveEngine(
            initialMode === 'gemini-live'
              ? 'gemini_live'
              : initialMode === 'local-sensevoice'
                ? 'local-sensevoice'
                : 'local-whisper-tiny',
          );
          setLiveStatus('warming');
          try {
            const ws = new WebSocket(apiClient.getStudioLiveWsUrl());
            liveWsRef.current = ws;

            ws.onopen = () => {
              ws.send(
                JSON.stringify({
                  type: 'init',
                  draft_id: activeDraft.draft_id,
                  language: speakingLanguage,
                  provider_override: stage1ProviderOverride || undefined,
                }),
              );
            };

            ws.onmessage = (event) => {
              try {
                const msg = JSON.parse(String(event.data)) as StudioLiveWsMessage;
                if (msg.type === 'status') {
                  if (msg.engine) {
                    setLiveEngine(msg.engine);
                    const nextMode = toLiveAudioMode(msg.engine);
                    if (nextMode) {
                      liveModeRef.current = nextMode;
                      liveTapRef.current?.setMode(nextMode);
                    }
                  }
                  if (
                    msg.state === 'warming' ||
                    msg.state === 'warming_up' ||
                    msg.state === 'loading' ||
                    msg.state === 'starting'
                  ) {
                    setLiveStatus('warming');
                  } else if (msg.state === 'listening' || msg.state === 'ready') {
                    setLiveStatus('listening');
                    setLiveError(null);
                  } else if (msg.state === 'error') {
                    setLiveStatus('error');
                    if (msg.message) setLiveError(msg.message);
                  }
                } else if (msg.type === 'transcript') {
                  if (msg.engine) {
                    setLiveEngine(msg.engine);
                    const nextMode = toLiveAudioMode(msg.engine);
                    if (nextMode) {
                      liveModeRef.current = nextMode;
                      liveTapRef.current?.setMode(nextMode);
                    }
                  }
                  const chunkText = (msg.text || '').trim();
                  if (msg.is_final) {
                    if (chunkText) {
                      const nextFinal = joinLiveSegments(
                        liveFinalTextRef.current,
                        chunkText,
                        speakingLanguage,
                      );
                      liveFinalTextRef.current = nextFinal;
                      setLiveFinalText(nextFinal);
                    }
                    setLiveInterimText('');
                  } else {
                    // Replace interim hypothesis in place (never append/duplicate)
                    setLiveInterimText(chunkText);
                  }
                  setLiveStatus('listening');
                  setLiveError(null);
                } else if (msg.type === 'notice') {
                  setLiveFallbackNotice(msg.message || t('studio.liveFallbackDefault'));
                  if (msg.code === 'cloud_fallback_local') {
                    const fallbackMode: LiveAudioMode =
                      msg.engine && msg.engine.toLowerCase().includes('whisper')
                        ? 'local-whisper-tiny'
                        : 'local-sensevoice';
                    liveModeRef.current = fallbackMode;
                    liveTapRef.current?.setMode(fallbackMode);
                    setLiveEngine(msg.engine || fallbackMode);
                  } else if (msg.engine) {
                    setLiveEngine(msg.engine);
                  }
                } else if (msg.type === 'flushed') {
                  if (liveFlushResolveRef.current) {
                    const done = liveFlushResolveRef.current;
                    liveFlushResolveRef.current = null;
                    done();
                  }
                } else if (msg.type === 'error') {
                  setLiveError(msg.message || t('studio.livePreviewUnavailable'));
                  setLiveStatus('error');
                }
              } catch {
                // ignore malformed WS frames
              }
            };

            ws.onerror = () => {
              if (liveWsRef.current === ws) {
                setLiveError(t('studio.livePreviewUnavailable'));
                setLiveStatus('error');
              }
            };

            ws.onclose = () => {
              if (liveFlushResolveRef.current) {
                const done = liveFlushResolveRef.current;
                liveFlushResolveRef.current = null;
                done();
              }
              if (liveWsRef.current === ws) {
                liveWsRef.current = null;
                if (liveTapRef.current) {
                  liveTapRef.current.stop();
                  liveTapRef.current = null;
                }
                setLiveSpeechActive(false);
              }
            };

            const tap = createLiveAudioTap(stream, {
              mode: initialMode,
              profile: 'studio',
              onChunk: (wavBuffer) => {
                if (
                  liveWsRef.current === ws &&
                  ws.readyState === WebSocket.OPEN &&
                  ws.bufferedAmount < 256_000
                ) {
                  ws.send(wavBuffer);
                }
              },
              onPauseFlush: () => {
                if (
                  liveWsRef.current === ws &&
                  ws.readyState === WebSocket.OPEN &&
                  liveModeRef.current === 'gemini-live'
                ) {
                  ws.send(JSON.stringify({ type: 'flush' }));
                }
              },
              onLevel: (_rms, _threshold, isSpeech) => {
                const now = Date.now();
                if (now - lastLiveLevelUpdateRef.current >= 120) {
                  lastLiveLevelUpdateRef.current = now;
                  setLiveSpeechActive(isSpeech);
                }
              },
            });
            liveTapRef.current = tap;
          } catch {
            setLiveError(t('studio.livePreviewUnavailable'));
            setLiveStatus('error');
          }
        }
      }

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        if (timerRef.current) {
          window.clearInterval(timerRef.current);
          timerRef.current = null;
        }
        // Flush and stop the audio tap BEFORE stopping stream tracks
        if (liveTapRef.current) {
          const tap = liveTapRef.current;
          liveTapRef.current = null;
          tap.flush();
          tap.stop();
        }
        setLiveSpeechActive(false);
        stream.getTracks().forEach((tr) => tr.stop());
        streamRef.current = null;
        setIsRecording(false);

        // Wait up to 1.2s for the server to flush final preview text before saving the clip
        const ws = liveWsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          setLiveStatus('finalizing');
          await new Promise<void>((resolve) => {
            const timeoutId = window.setTimeout(() => {
              if (liveFlushResolveRef.current) {
                liveFlushResolveRef.current = null;
              }
              resolve();
            }, 1200);
            liveFlushResolveRef.current = () => {
              window.clearTimeout(timeoutId);
              resolve();
            };
            try {
              ws.send(JSON.stringify({ type: 'flush' }));
            } catch {
              window.clearTimeout(timeoutId);
              liveFlushResolveRef.current = null;
              resolve();
            }
          });
        }
        cleanupLivePreview();
        setLiveStatus('idle');
        setLiveInterimText('');

        const finalLiveTranscript = liveFinalTextRef.current.trim();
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
              finalLiveTranscript || undefined,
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
        const cap = activeLimitRef.current;
        if (cap !== null && recordSecondsRef.current >= cap && !autoStopTriggeredRef.current) {
          autoStopTriggeredRef.current = true;
          const notice = t('studio.autoStoppedNotice', { limit: formatDuration(cap) });
          setAutoStopNotice(notice);
          setLiveStatusAnnouncement(notice);
          if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
            mediaRecorderRef.current.stop();
          }
        }
      }, 1000);
    } catch {
      cleanupLivePreview();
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
    setImportLimitNotice(null);
    try {
      const detectedDuration = await probeAudioFileDuration(file);
      if (
        detectedDuration !== null &&
        activeRecordingLimitSeconds !== null &&
        detectedDuration > activeRecordingLimitSeconds
      ) {
        setImportLimitNotice(
          t('studio.importExceedsLimitNotice', {
            duration: formatDuration(detectedDuration),
            limit: formatDuration(activeRecordingLimitSeconds),
          }),
        );
      }
      const activeDraft = await ensureDraft();
      const updated = await apiClient.uploadClip(
        activeDraft.draft_id,
        file,
        file.name,
        detectedDuration ?? undefined,
      );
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

  const handleStartEditTranscript = (clip: AudioClipItem) => {
    setEditingClipId(clip.clip_id);
    setEditingTranscriptText(clip.live_transcript ?? '');
  };

  const handleSaveClipTranscript = async (clipId: string) => {
    if (!draft) return;
    setSavingTranscriptClipId(clipId);
    setErrorMessage(null);
    try {
      const updated = await apiClient.updateClipTranscript(
        draft.draft_id,
        clipId,
        editingTranscriptText.trim(),
      );
      onDraftChange(updated);
      setEditingClipId(null);
      setEditingTranscriptText('');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to update clip preview');
    } finally {
      setSavingTranscriptClipId(null);
    }
  };

  const applyStreamProgress = (payload: Record<string, unknown>, fallbackMsg: string) => {
    const pct = typeof payload.pct === 'number' ? payload.pct : undefined;
    const elapsed =
      typeof payload.elapsed_seconds === 'number' ? payload.elapsed_seconds : undefined;
    const stage = typeof payload.stage === 'string' ? payload.stage : '';
    if (pct !== undefined) setAiProgressPct(Math.min(100, Math.max(0, pct)));
    if (elapsed !== undefined) setAiElapsedSeconds(elapsed);

    const detailParts: string[] = [];
    const chunkIdx =
      typeof payload.chunk_index === 'number'
        ? payload.chunk_index
        : typeof payload.clip_index === 'number'
          ? payload.clip_index
          : undefined;
    const chunkTotal =
      typeof payload.chunk_total === 'number'
        ? payload.chunk_total
        : typeof payload.clip_total === 'number'
          ? payload.clip_total
          : undefined;
    if (chunkIdx !== undefined && chunkTotal !== undefined && chunkTotal > 0) {
      detailParts.push(t('studio.chunkProgress', { current: chunkIdx, total: chunkTotal }));
    }
    const segIdx = typeof payload.segment_index === 'number' ? payload.segment_index : undefined;
    const segTotal = typeof payload.segment_total === 'number' ? payload.segment_total : undefined;
    if (segIdx !== undefined && segTotal !== undefined && segTotal > 0) {
      detailParts.push(t('studio.segmentProgress', { current: segIdx, total: segTotal }));
    }
    if (payload.cached === true) {
      detailParts.push(t('studio.cachedChunkTag'));
    }
    setAiProgressDetail(detailParts.length > 0 ? detailParts.join(' · ') : null);

    let msg = typeof payload.message === 'string' ? payload.message : fallbackMsg;
    if (stage === 'preparing' && !payload.message) msg = t('studio.progressPreparing');
    else if (stage === 'transcribing' && !payload.message) msg = t('studio.progressTranscribing');
    else if (stage === 'cleaning' && !payload.message) msg = t('studio.progressCleaning');
    else if (stage === 'structuring' && !payload.message) msg = t('studio.progressStructuring');
    setAiProgressMessage(msg);
    setRefineProgressLabel(msg);
  };

  const handleRefine = async (transcriptionSource: TranscriptionSource = 'high_accuracy') => {
    if (!draft || draft.clips.length === 0) return;
    setErrorMessage(null);
    setFallbackNotice(null);
    setIsRefining(true);
    setAiProgressPct(5);
    setAiElapsedSeconds(0);
    setAiProgressDetail(null);
    setAiProgressMessage(t('studio.progressPreparing'));
    setRefineProgressLabel(t('studio.refiningProgress'));
    const override = stage1ProviderOverride || undefined;
    let streamedText = '';
    let receivedStreamEvent = false;
    let pausedReceived = false;
    try {
      await apiClient.refineDraftStream(
        draft.draft_id,
        speakingLanguage,
        {
          onProgress: (payload) => {
            receivedStreamEvent = true;
            applyStreamProgress(payload, t('studio.refiningProgress'));
          },
          onNotice: (payload) => {
            const msg = payload.message || t('studio.fallbackNoticeDefault');
            setFallbackNotice(msg);
            setLiveStatusAnnouncement(msg);
            onRefreshSettings?.();
          },
          onToken: (tok) => {
            receivedStreamEvent = true;
            streamedText += tok;
            setCleanedDraftText(streamedText);
          },
          onPaused: (updatedDraft) => {
            receivedStreamEvent = true;
            pausedReceived = true;
            setAiProgressPct(100);
            onDraftChange(updatedDraft);
            setCleanedDraftText(updatedDraft.stage1_cleaned_draft || streamedText);
            setActiveStage('stage1');
          },
          onError: (msg) => {
            receivedStreamEvent = true;
            setErrorMessage(msg);
          },
        },
        override,
        transcriptionSource,
      );
      if (!pausedReceived) {
        const refreshed = await apiClient.getDraft(draft.draft_id);
        onDraftChange(refreshed);
        if (refreshed.stage1_cleaned_draft) {
          setCleanedDraftText(refreshed.stage1_cleaned_draft);
          setActiveStage('stage1');
        } else if (!streamedText) {
          setErrorMessage('Refinement finished without generating a draft.');
        }
      }
    } catch (err) {
      if (err instanceof SseStreamError || receivedStreamEvent) {
        setErrorMessage(err instanceof Error ? err.message : 'Refinement failed');
      } else {
        // Transport-level fallback to non-streaming POST /refine
        try {
          setAiProgressMessage(t('studio.progressTranscribing'));
          const updated = await apiClient.refineDraft(
            draft.draft_id,
            speakingLanguage,
            override,
            transcriptionSource,
          );
          onDraftChange(updated);
          if (updated.stage1_cleaned_draft) {
            setCleanedDraftText(updated.stage1_cleaned_draft);
            setActiveStage('stage1');
          } else {
            setErrorMessage('Refinement returned an empty draft.');
          }
        } catch (fallbackErr) {
          setErrorMessage(
            fallbackErr instanceof Error ? fallbackErr.message : 'Refinement failed',
          );
        }
      }
    } finally {
      setIsRefining(false);
      setRefineProgressLabel(null);
      setAiProgressPct(0);
      setAiProgressMessage(null);
      setAiProgressDetail(null);
      setAiElapsedSeconds(0);
    }
  };

  const handleStructure = async () => {
    if (!draft || !cleanedDraftText.trim()) return;
    setErrorMessage(null);
    setFallbackNotice(null);
    setIsStructuring(true);
    setAiProgressPct(10);
    setAiElapsedSeconds(0);
    setAiProgressDetail(null);
    setAiProgressMessage(t('studio.progressStructuring'));
    const override = stage2ProviderOverride || undefined;
    let streamed = '';
    let receivedStreamEvent = false;
    let pausedReceived = false;
    try {
      await apiClient.structureDraftStream(
        draft.draft_id,
        {
          cleaned_draft: cleanedDraftText,
          template_id: selectedTemplate,
          custom_outline: selectedTemplate === 'custom' ? customOutline : undefined,
          provider_override: override,
        },
        {
          onProgress: (payload) => {
            receivedStreamEvent = true;
            applyStreamProgress(payload, t('studio.progressStructuring'));
          },
          onNotice: (payload) => {
            const msg = payload.message || t('studio.fallbackNoticeDefault');
            setFallbackNotice(msg);
            setLiveStatusAnnouncement(msg);
            onRefreshSettings?.();
          },
          onToken: (tok) => {
            receivedStreamEvent = true;
            streamed += tok;
            setStructuredScriptText(streamed);
          },
          onPaused: (updatedDraft) => {
            receivedStreamEvent = true;
            pausedReceived = true;
            setAiProgressPct(100);
            onDraftChange(updatedDraft);
            setStructuredScriptText(updatedDraft.stage2_structured_script || streamed);
            setActiveStage('stage2');
          },
          onError: (msg) => {
            receivedStreamEvent = true;
            setErrorMessage(msg);
          },
        },
      );
      if (!pausedReceived) {
        const refreshed = await apiClient.getDraft(draft.draft_id);
        onDraftChange(refreshed);
        if (refreshed.stage2_structured_script) {
          setStructuredScriptText(refreshed.stage2_structured_script);
          setActiveStage('stage2');
        } else if (!streamed) {
          setErrorMessage('Structuring finished without generating a script.');
        }
      }
    } catch (err) {
      if (err instanceof SseStreamError || receivedStreamEvent) {
        setErrorMessage(err instanceof Error ? err.message : 'Structuring failed');
      } else {
        try {
          const updated = await apiClient.structureDraft(draft.draft_id, {
            cleaned_draft: cleanedDraftText,
            template_id: selectedTemplate,
            custom_outline: selectedTemplate === 'custom' ? customOutline : undefined,
            provider_override: override,
          });
          onDraftChange(updated);
          if (updated.stage2_structured_script) {
            setStructuredScriptText(updated.stage2_structured_script);
            setActiveStage('stage2');
          } else {
            setErrorMessage('Structuring returned an empty script.');
          }
        } catch (fallbackErr) {
          setErrorMessage(
            fallbackErr instanceof Error ? fallbackErr.message : 'Structuring failed',
          );
        }
      }
    } finally {
      setIsStructuring(false);
      setAiProgressPct(0);
      setAiProgressMessage(null);
      setAiProgressDetail(null);
      setAiElapsedSeconds(0);
    }
  };

  const handleFinalizeSave = async (useStage2: boolean) => {
    const content = (useStage2 ? structuredScriptText : cleanedDraftText).trim();
    if (!content) return;
    setErrorMessage(null);
    setIsFinalizing(true);
    setAiProgressPct(35);
    setAiElapsedSeconds(0);
    setAiProgressMessage(t('studio.progressSaving'));
    const saveTimer = window.setInterval(() => {
      setAiProgressPct((prev) => (prev < 88 ? prev + 12 : prev));
    }, 250);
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
      setAiProgressPct(100);
      onNoteFinalized(res);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to save note');
    } finally {
      window.clearInterval(saveTimer);
      setIsFinalizing(false);
      setAiProgressPct(0);
      setAiProgressMessage(null);
      setAiElapsedSeconds(0);
    }
  };

  const wordCount = useMemo(() => {
    const text = (activeStage === 'stage2' ? structuredScriptText : cleanedDraftText).trim();
    if (!text) return 0;
    const latinWords = text.split(/\s+/).filter(Boolean).length;
    const cjkChars = (text.match(/[\u3040-\u30ff\u3400-\u9fff]/g) ?? []).length;
    return Math.max(latinWords, cjkChars);
  }, [activeStage, structuredScriptText, cleanedDraftText]);

  const templateDisplayName = (tpl: TemplateDefinition): string => {
    if (tpl.is_customized) return tpl.name;
    switch (tpl.id) {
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
      default:
        return tpl.name;
    }
  };

  const selectedTemplateObj =
    templates.find((tpl) => tpl.id === selectedTemplate) ?? templates[0];

  const handleTemplatesChanged = (nextTemplates: TemplateDefinition[], suggestedId?: string) => {
    if (nextTemplates.length === 0) return;
    setTemplates(nextTemplates);
    if (suggestedId && nextTemplates.some((tpl) => tpl.id === suggestedId)) {
      setSelectedTemplate(suggestedId);
    } else if (!nextTemplates.some((tpl) => tpl.id === selectedTemplate)) {
      setSelectedTemplate(nextTemplates[0].id);
    }
  };

  const handleInsertCustomExample = () => {
    setCustomOutline(t('studio.customOutlineExample'));
  };

  const clips = draft?.clips ?? [];
  const hasAnyLiveTranscript = useMemo(
    () => clips.some((c) => Boolean(c.live_transcript && c.live_transcript.trim())),
    [clips],
  );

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

      {fallbackNotice && (
        <div
          role="status"
          aria-live="polite"
          data-testid="studio-fallback-notice"
          className="flex items-start justify-between gap-2.5 rounded-[8px] border border-[#b8732a]/30 bg-[#fdf5eb] px-4 py-3 text-xs text-[#8f5414]"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
            <span>
              <strong className="font-semibold">{t('studio.noticeLabel')}:</strong>{' '}
              {fallbackNotice}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setFallbackNotice(null)}
            aria-label={t('common.dismiss')}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-[#8f5414] hover:bg-[#b8732a]/15"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="rounded-[8px] border border-[#c93b3b]/30 bg-[#c93b3b]/10 px-4 py-3 text-xs font-medium text-[#c93b3b]"
        >
          {t('common.errorPrefix')}: {errorMessage}
        </div>
      )}

      {(isRefining || isStructuring || isFinalizing) && (
        <div
          role="status"
          aria-live="polite"
          data-testid="studio-ai-progress"
          className="hairline-border rounded-[8px] bg-[#ffffff] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="inline-flex flex-wrap items-center gap-2 font-medium text-[#1a2332]">
              <Loader2 className="h-4 w-4 animate-spin text-[#2d8b8b]" aria-hidden="true" />
              <span>
                {aiProgressMessage ??
                  (isFinalizing
                    ? t('studio.progressSaving')
                    : isStructuring
                      ? t('studio.progressStructuring')
                      : t('studio.refiningProgress'))}
              </span>
              {aiProgressDetail && (
                <span
                  data-testid="studio-ai-progress-detail"
                  className="tabular-nums rounded-[4px] bg-[#a8dadc]/35 px-2 py-0.5 text-[11px] font-medium text-[#1a2332]"
                >
                  {aiProgressDetail}
                </span>
              )}
            </span>
            <span className="tabular-nums font-medium text-[#2d8b8b]">
              {Math.round(aiProgressPct)}%
              {aiElapsedSeconds > 0
                ? ` · ${t('studio.elapsedSeconds', { seconds: aiElapsedSeconds })}`
                : ''}
            </span>
          </div>
          <progress
            className="studio-progress mt-2 block h-2.5 w-full"
            max={100}
            value={Math.min(100, Math.max(4, aiProgressPct))}
            aria-label={aiProgressMessage ?? t('studio.aiProcessingTitle')}
          />
        </div>
      )}

      {/* Stage 0: Multi-Clip Capture */}
      {activeStage === 'capture' && (
        <section className="space-y-4">
          {!isRecording && activeRecordingLimitSeconds !== null && (
            <div
              data-testid="recording-limit-banner"
              className="flex items-start gap-2.5 rounded-[8px] border border-[#b8732a]/30 bg-[#fdf5eb] px-4 py-3 text-xs text-[#8f5414]"
            >
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
              <span>
                {t('studio.freeTierLimitBanner', {
                  limit: formatDuration(activeRecordingLimitSeconds),
                })}
              </span>
            </div>
          )}

          {autoStopNotice && (
            <div
              role="status"
              aria-live="polite"
              data-testid="recording-autostop-notice"
              className="flex items-start justify-between gap-2.5 rounded-[8px] border border-[#b8732a]/35 bg-[#fdf5eb] px-4 py-3 text-xs font-medium text-[#8f5414]"
            >
              <div className="flex items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]" aria-hidden="true" />
                <span>{autoStopNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setAutoStopNotice(null)}
                aria-label={t('common.dismiss')}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-[#8f5414] hover:bg-[#b8732a]/15"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {importLimitNotice && (
            <div
              role="status"
              data-testid="import-limit-notice"
              className="flex items-start justify-between gap-2.5 rounded-[8px] border border-[#2d8b8b]/30 bg-[#a8dadc]/25 px-4 py-2.5 text-xs text-[#1a2332]"
            >
              <div className="flex items-start gap-2">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#2d8b8b]" aria-hidden="true" />
                <span>{importLimitNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setImportLimitNotice(null)}
                aria-label={t('common.dismiss')}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-[#1a2332] hover:bg-[#2d8b8b]/15"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          <div className="hairline-border space-y-3 rounded-[8px] bg-[#ffffff] p-5">
            <div className="flex flex-col items-center justify-between gap-4 sm:flex-row">
              <div className="flex flex-wrap items-center gap-4">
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
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#c93b3b]">
                      <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-[#c93b3b]" />
                      <span>{t('studio.recordingLive')}</span>
                    </span>
                    <span
                      data-testid="recording-countdown"
                      className={`tabular-nums font-heading text-base font-semibold ${
                        activeRecordingLimitSeconds !== null &&
                        activeRecordingLimitSeconds - recordSeconds <= 30
                          ? 'text-[#8f5414]'
                          : 'text-[#1a2332]'
                      }`}
                    >
                      {activeRecordingLimitSeconds !== null
                        ? `${formatDuration(recordSeconds)} / ${formatDuration(activeRecordingLimitSeconds)} · ${t('studio.recordingRemaining', { remaining: formatDuration(Math.max(0, activeRecordingLimitSeconds - recordSeconds)) })}`
                        : formatDuration(recordSeconds)}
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

              <div className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor="studio-live-preview-toggle"
                  className="hairline-border inline-flex cursor-pointer items-center gap-2 rounded-[4px] bg-[#f1faee] px-2.5 py-2 text-xs font-medium text-[#1a2332]"
                  title={t('studio.livePreviewToggleHint')}
                >
                  <input
                    id="studio-live-preview-toggle"
                    data-testid="live-preview-toggle"
                    type="checkbox"
                    role="switch"
                    checked={livePreviewEnabled}
                    disabled={isRecording}
                    onChange={(e) => setLivePreviewEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[#2d8b8b] disabled:opacity-50"
                  />
                  <span>{t('studio.livePreviewToggleLabel')}</span>
                </label>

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

            {isRecording && activeRecordingLimitSeconds !== null && (
              <div className="pt-1">
                <progress
                  className="studio-progress block h-2.5 w-full"
                  max={activeRecordingLimitSeconds}
                  value={Math.min(recordSeconds, activeRecordingLimitSeconds)}
                  aria-label={t('studio.recordingLimitProgressLabel')}
                  style={
                    {
                      '--progress-bar-fill':
                        activeRecordingLimitSeconds - recordSeconds <= 30 ? '#b8732a' : '#2d8b8b',
                    } as React.CSSProperties
                  }
                />
              </div>
            )}

            {/* Live Speech Preview Sheet */}
            {livePreviewEnabled &&
              (isRecording ||
                liveStatus === 'finalizing' ||
                liveFinalText ||
                liveInterimText ||
                liveError ||
                liveFallbackNotice) && (
                <div
                  data-testid="live-preview-sheet"
                  className="hairline-border mt-2 space-y-2 rounded-[8px] bg-[#f1faee] p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-heading font-semibold text-[#1a2332]">
                        {t('studio.livePreviewHeading')}
                      </span>
                      <span
                        data-testid="live-preview-engine-badge"
                        className="rounded-[4px] bg-[#243247] px-2 py-0.5 text-[11px] font-medium text-[#a8dadc]"
                      >
                        {formatLiveEngineBadge(liveEngine, t)}
                      </span>
                      {liveStatus === 'warming' && (
                        <span className="inline-flex items-center gap-1 text-[11px] text-[#4a5b6c]">
                          <Loader2 className="h-3 w-3 animate-spin text-[#2d8b8b]" aria-hidden="true" />
                          <span>{t('studio.livePreviewWarming')}</span>
                        </span>
                      )}
                      {liveStatus === 'finalizing' && (
                        <span className="inline-flex items-center gap-1 text-[11px] text-[#237171]">
                          <Loader2 className="h-3 w-3 animate-spin text-[#2d8b8b]" aria-hidden="true" />
                          <span>{t('studio.livePreviewFinalizing')}</span>
                        </span>
                      )}
                      {liveStatus === 'listening' && liveSpeechActive && (
                        <span className="inline-flex items-center gap-1 rounded-[4px] bg-[#2d8b8b]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#237171]">
                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#2d8b8b]" aria-hidden="true" />
                          <span>{t('studio.livePreviewSpeechActive')}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {liveFallbackNotice && (
                    <div
                      role="status"
                      aria-live="polite"
                      data-testid="live-preview-fallback-notice"
                      className="flex items-start justify-between gap-2 rounded-[4px] border border-[#b8732a]/35 bg-[#fdf5eb] px-2.5 py-1.5 text-[11px] text-[#8f5414]"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#b8732a]" aria-hidden="true" />
                        <span>{liveFallbackNotice}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setLiveFallbackNotice(null)}
                        aria-label={t('common.dismiss')}
                        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-[#8f5414] hover:bg-[#b8732a]/15"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  )}

                  {liveError && (
                    <div
                      role="alert"
                      data-testid="live-preview-error"
                      className="flex items-start gap-1.5 rounded-[4px] border border-[#b8732a]/35 bg-[#fdf5eb] px-2.5 py-1.5 text-[11px] text-[#8f5414]"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#b8732a]" aria-hidden="true" />
                      <span>{liveError}</span>
                    </div>
                  )}

                  <div
                    aria-live="polite"
                    className="min-h-[2.75rem] rounded-[4px] border border-[#1a2332]/10 bg-[#ffffff] px-3 py-2 font-body text-sm leading-relaxed text-[#1a2332]"
                  >
                    {liveFinalText || liveInterimText ? (
                      <>
                        {liveFinalText && (
                          <span data-testid="live-preview-final" className="text-[#1a2332]">
                            {liveFinalText}
                          </span>
                        )}
                        {liveFinalText && liveInterimText && ' '}
                        {liveInterimText && (
                          <span
                            data-testid="live-preview-interim"
                            className="italic text-[#4a5b6c]"
                          >
                            {liveInterimText}
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="text-xs text-[#4a5b6c]">
                        {liveStatus === 'warming'
                          ? t('studio.livePreviewWarming')
                          : t('studio.livePreviewListening')}
                      </span>
                    )}
                  </div>
                </div>
              )}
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
                      className={`py-3 transition-colors ${
                        isDragOver ? 'border-t-2 border-[#2d8b8b] bg-[#a8dadc]/15' : ''
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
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
                      </div>

                      {/* Inline Live Preview Transcript per clip */}
                      {(clip.live_transcript?.trim() || editingClipId === clip.clip_id) && (
                        <div className="ml-11 mt-2 rounded-[4px] border border-[#1a2332]/10 bg-[#f1faee]/70 px-3 py-2 text-xs">
                          {editingClipId === clip.clip_id ? (
                            <div className="space-y-2">
                              <label
                                htmlFor={`clip-transcript-${clip.clip_id}`}
                                className="block font-heading text-[11px] font-semibold text-[#1a2332]"
                              >
                                {t('studio.clipTranscriptLabel')}
                              </label>
                              <textarea
                                id={`clip-transcript-${clip.clip_id}`}
                                rows={2}
                                value={editingTranscriptText}
                                onChange={(e) => setEditingTranscriptText(e.target.value)}
                                className="hairline-border w-full rounded-[4px] bg-[#ffffff] p-2 font-body text-xs text-[#1a2332]"
                              />
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingClipId(null);
                                    setEditingTranscriptText('');
                                  }}
                                  className="hairline-border rounded-[4px] bg-[#ffffff] px-2.5 py-1 text-[11px] font-medium text-[#1a2332] hover:bg-[#f1faee]"
                                >
                                  {t('studio.cancelTranscriptBtn')}
                                </button>
                                <button
                                  type="button"
                                  disabled={savingTranscriptClipId === clip.clip_id}
                                  onClick={() => handleSaveClipTranscript(clip.clip_id)}
                                  className="inline-flex items-center gap-1 rounded-[4px] bg-[#2d8b8b] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#237171] disabled:opacity-50"
                                >
                                  <Save className="h-3 w-3" aria-hidden="true" />
                                  <span>{t('studio.saveTranscriptBtn')}</span>
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-start justify-between gap-2">
                              <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[#1a2332]">
                                <span className="mr-1.5 font-heading text-[10px] font-semibold uppercase tracking-wide text-[#237171]">
                                  {t('studio.clipTranscriptLabel')}:
                                </span>
                                {clip.live_transcript}
                              </p>
                              <button
                                type="button"
                                onClick={() => handleStartEditTranscript(clip)}
                                aria-label={t('studio.editTranscriptBtn')}
                                className="hairline-border inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-[#ffffff] px-2 py-0.5 text-[11px] font-medium text-[#1a2332] hover:bg-[#a8dadc]/25"
                              >
                                <Pencil className="h-3 w-3" aria-hidden="true" />
                                <span>{t('studio.editTranscriptBtn')}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-end gap-2.5 border-t border-[#1a2332]/10 pt-4">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor="stage1-provider-select"
                  className="text-xs font-medium text-[#4a5b6c]"
                >
                  {t('studio.providerOverrideLabel')}:
                </label>
                <select
                  id="stage1-provider-select"
                  data-testid="stage1-provider-select"
                  value={stage1ProviderOverride}
                  onChange={(e) =>
                    setStage1ProviderOverride(e.target.value as '' | ProviderOverride)
                  }
                  disabled={isRefining}
                  className="hairline-border rounded-[4px] bg-[#f1faee] px-2.5 py-2 text-xs font-medium text-[#1a2332]"
                >
                  <option value="">{t('studio.providerDefault')}</option>
                  <option value="local">{t('studio.providerLocal')}</option>
                  <option value="gemini">{t('studio.providerGemini')}</option>
                </select>
              </div>
              {hasAnyLiveTranscript ? (
                <>
                  <button
                    type="button"
                    data-testid="retranscribe-high-accuracy-btn"
                    onClick={() => handleRefine('high_accuracy')}
                    disabled={clips.length === 0 || isRefining}
                    className="hairline-border inline-flex items-center gap-1.5 rounded-[4px] bg-[#f1faee] px-4 py-2.5 text-xs font-medium text-[#1a2332] hover:bg-[#a8dadc]/30 disabled:opacity-50"
                  >
                    <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('studio.retranscribeHighAccuracyBtn')}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="polish-live-preview-btn"
                    onClick={() => handleRefine('live_preview')}
                    disabled={clips.length === 0 || isRefining}
                    className="inline-flex items-center gap-2 rounded-[4px] bg-[#2d8b8b] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#237171] disabled:opacity-50"
                  >
                    <Sparkles className="h-4 w-4" aria-hidden="true" />
                    <span>
                      {isRefining
                        ? refineProgressLabel ?? t('studio.refiningProgress')
                        : t('studio.polishLivePreviewBtn')}
                    </span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => handleRefine('high_accuracy')}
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
              )}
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
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        htmlFor="stage2-template-select"
                        className="block font-heading text-xs font-medium text-[#1a2332]"
                      >
                        {t('studio.templateLabel')}
                      </label>
                      <button
                        type="button"
                        onClick={() => setTemplateManagerOpen(true)}
                        data-testid="manage-templates-btn"
                        className="hairline-border inline-flex items-center gap-1 rounded-[4px] bg-[#ffffff] px-2 py-0.5 text-[11px] font-medium text-[#237171] hover:bg-[#a8dadc]/25"
                      >
                        <Settings2 className="h-3 w-3" aria-hidden="true" />
                        <span>{t('templateManager.manageBtn')}</span>
                      </button>
                    </div>
                    <select
                      id="stage2-template-select"
                      value={selectedTemplate}
                      onChange={(e) => setSelectedTemplate(e.target.value as TemplateId)}
                      className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-3 py-2 text-xs font-medium text-[#1a2332]"
                    >
                      {templates.map((tpl) => (
                        <option key={tpl.id} value={tpl.id}>
                          {templateDisplayName(tpl)}
                        </option>
                      ))}
                    </select>
                    {selectedTemplateObj && selectedTemplate !== 'custom' && selectedTemplateObj.description && (
                      <p className="mt-1 text-[11px] text-[#4a5b6c]">
                        {selectedTemplateObj.description}
                      </p>
                    )}
                  </div>

                  {selectedTemplate === 'custom' && (
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label
                          htmlFor="custom-outline-input"
                          className="block font-heading text-xs font-medium text-[#1a2332]"
                        >
                          {t('studio.customOutlineLabel')}
                        </label>
                        <button
                          type="button"
                          onClick={handleInsertCustomExample}
                          data-testid="insert-custom-example-btn"
                          className="hairline-border inline-flex items-center gap-1 rounded-[4px] bg-[#ffffff] px-2 py-0.5 text-[11px] font-medium text-[#237171] hover:bg-[#a8dadc]/25"
                        >
                          <Sparkles className="h-3 w-3" aria-hidden="true" />
                          <span>{t('studio.insertExampleBtn')}</span>
                        </button>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[#4a5b6c]">
                        {t('studio.customOutlineGuide')}
                      </p>
                      <textarea
                        id="custom-outline-input"
                        rows={5}
                        value={customOutline}
                        onChange={(e) => setCustomOutline(e.target.value)}
                        placeholder={t('studio.customOutlinePlaceholder')}
                        className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] p-2 font-body text-xs leading-relaxed text-[#1a2332]"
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

                    <div className="flex items-center gap-1.5">
                      <label
                        htmlFor="stage2-provider-select"
                        className="visually-hidden"
                      >
                        {t('studio.providerOverrideLabel')}
                      </label>
                      <select
                        id="stage2-provider-select"
                        data-testid="stage2-provider-select"
                        value={stage2ProviderOverride}
                        onChange={(e) =>
                          setStage2ProviderOverride(e.target.value as '' | ProviderOverride)
                        }
                        disabled={isStructuring}
                        aria-label={t('studio.providerOverrideLabel')}
                        className="hairline-border rounded-[4px] bg-[#ffffff] px-2.5 py-2 text-xs font-medium text-[#1a2332]"
                      >
                        <option value="">{t('studio.providerDefault')}</option>
                        <option value="local">{t('studio.providerLocal')}</option>
                        <option value="gemini">{t('studio.providerGemini')}</option>
                      </select>
                    </div>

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
                    {selectedTemplateObj
                      ? templateDisplayName(selectedTemplateObj)
                      : selectedTemplate}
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
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveStage('stage1')}
                    className="hairline-border rounded-[4px] bg-[#ffffff] px-3 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
                  >
                    {t('studio.backToStage1')}
                  </button>
                  <select
                    data-testid="stage2-provider-select-rerun"
                    value={stage2ProviderOverride}
                    onChange={(e) =>
                      setStage2ProviderOverride(e.target.value as '' | ProviderOverride)
                    }
                    disabled={isStructuring}
                    aria-label={t('studio.providerOverrideLabel')}
                    className="hairline-border rounded-[4px] bg-[#ffffff] px-2.5 py-2 text-xs font-medium text-[#1a2332]"
                  >
                    <option value="">{t('studio.providerDefault')}</option>
                    <option value="local">{t('studio.providerLocal')}</option>
                    <option value="gemini">{t('studio.providerGemini')}</option>
                  </select>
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
      <TemplateManagerModal
        isOpen={templateManagerOpen}
        templates={templates}
        onClose={() => setTemplateManagerOpen(false)}
        onTemplatesChanged={handleTemplatesChanged}
      />
    </div>
  );
};
