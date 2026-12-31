import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Cpu,
  FileAudio,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Save,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  resolveActiveModelLabel,
  runStage1Cleanup,
  runStage2Structure,
  transcribeAudioClips,
} from '../ai/router';
import { createLiveAudioTap, type LiveAudioTapHandle } from '../stt/liveAudioCapture';
import { SenseVoiceEngine } from '../stt/sensevoiceEngine';
import { createWebSpeechSession, type WebSpeechSessionHandle } from '../stt/webSpeechEngine';
import {
  clearStudioDraft,
  loadStudioDraft,
  saveNote,
  saveStudioDraft,
} from '../storage/notesDb';
import type {
  AudioClip,
  ExtensionSettings,
  Language,
  ModelStoreStatus,
  SavedNote,
  ScriptTemplate,
  StudioDraft,
} from '../types/extension';
import { AiProgressBar, type AiProgressStep } from './AiProgressBar';
import { ConfirmDialog } from './ConfirmDialog';
import { TemplateManagerDialog } from './TemplateManagerDialog';

export interface StudioViewProps {
  settings: ExtensionSettings;
  templates: ScriptTemplate[];
  modelStatus: ModelStoreStatus;
  onTemplatesChange: (templates: ScriptTemplate[], selectId?: string) => void;
  onNoteSaved: (note: SavedNote) => Promise<void>;
  onLaunchTeleprompter: (script: string, title: string, language: Language) => void;
  onOpenSettings: () => void;
}

const CLIP_WARNING_SECONDS = 14 * 60 + 30; // 14:30
const CLIP_AUTO_SPLIT_SECONDS = 15 * 60; // 15:00

const SAMPLE_IDEAS: Record<Language, string> = {
  en: `VoiceNoteTaker — An AI presentation studio for solo speakers.
- um okay so today I want to share three quick updates about our launch
- First, uh, setup time dropped by 45 percent thanks to zero-server Side Panel mode
- Second, like, all voice notes stay private in your browser even when you are offline
- Finally: try the floating teleprompter right under your webcam before Friday's talk`,
  ja: `VoiceNoteTaker — プレゼン発表者向けのAI音声ノートスタジオ
- えーと、今日はローンチに関する3つのアップデートを共有します
- まず、あのー、サーバー不要のサイドパネル構成で初期設定時間が45%短縮されました
- 次に、オフラインでもすべての台本がブラウザ内に安全に保存されます
- 最後に、金曜日の発表前にカメラ下のフローティング提詞機を試してみてください`,
  'zh-Hant': `VoiceNoteTaker — 專為簡報講者打造的 AI 語音工作室
- 嗯、那個，今天想跟大家分享三個關於這次發布的重點更新
- 首先，免後端的側邊欄模式讓首次設定時間縮短了 45%
- 第二，就算離線，所有筆記與講稿都只留在您的瀏覽器裡
- 最後，建議在週五演講前試試看鏡頭下方的懸浮提詞視窗`,
  'zh-Hans': `VoiceNoteTaker — 专为演讲者打造的 AI 语音工作室
- 嗯、那个，今天想跟大家分享三个关于这次发布的重点更新
- 首先，免后端的侧边栏模式让首次设置时间缩短了 45%
- 第二，就算离线，所有笔记与讲稿都只留在您的浏览器里
- 最后，建议在周五演讲前试试看摄像头下方的悬浮提词窗口`,
};

function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function makeEmptyDraft(language: Language): StudioDraft {
  return {
    id: `draft-${Date.now().toString(36)}`,
    title: '',
    language,
    rawTranscript: '',
    cleanedDraft: '',
    structuredScript: '',
    templateId: 'default_hook_middle_end',
    customOutline: '',
    tags: [],
    updatedAt: new Date().toISOString(),
  };
}

function openMicPermissionHelperTab(): void {
  try {
    if (typeof chrome !== 'undefined' && chrome.tabs?.create && chrome.runtime?.getURL) {
      void chrome.tabs.create({ url: chrome.runtime.getURL('permission.html') });
      return;
    }
  } catch {
    // Fall back below
  }
  window.open('./permission.html', '_blank', 'noopener,noreferrer');
}

async function checkMicPermissionState(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'> {
  try {
    if (!navigator.permissions?.query) return 'unknown';
    const status = await navigator.permissions.query({
      name: 'microphone' as PermissionName,
    });
    return status.state;
  } catch {
    return 'unknown';
  }
}

function choosePreferredAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'audio/webm';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

interface ProgressState {
  active: boolean;
  stageLabel: string;
  statusDetail: string;
  progress: number;
  steps: AiProgressStep[];
  activeStepIndex: number;
  streamedChars: number;
}

const IDLE_PROGRESS: ProgressState = {
  active: false,
  stageLabel: '',
  statusDetail: '',
  progress: 0,
  steps: [],
  activeStepIndex: 0,
  streamedChars: 0,
};

export const StudioView: React.FC<StudioViewProps> = ({
  settings,
  templates,
  modelStatus,
  onTemplatesChange,
  onNoteSaved,
  onLaunchTeleprompter,
  onOpenSettings,
}) => {
  const { t } = useI18n();
  const [draft, setDraft] = useState<StudioDraft>(() => makeEmptyDraft(settings.speakingLanguage));
  const [clips, setClips] = useState<AudioClip[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false);

  // Recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [livePreviewText, setLivePreviewText] = useState('');
  const [liveInterimText, setLiveInterimText] = useState('');
  const [activeSttLabel, setActiveSttLabel] = useState<'sensevoice' | 'webspeech'>('webspeech');
  const [micNeedsHelper, setMicNeedsHelper] = useState(false);
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);

  // Processing & notices
  const [isCleaning, setIsCleaning] = useState(false);
  const [isStructuring, setIsStructuring] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [stage1Progress, setStage1Progress] = useState<ProgressState>(IDLE_PROGRESS);
  const [stage2Progress, setStage2Progress] = useState<ProgressState>(IDLE_PROGRESS);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Confirm dialogs (no native alert/confirm)
  const [confirmAction, setConfirmAction] = useState<
    | { kind: 'reset_draft' }
    | { kind: 'clear_clips' }
    | { kind: 'delete_clip'; clip: AudioClip }
    | null
  >(null);

  // Refs for audio capture, STT, playback, and auto-split
  const streamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const recordingSecRef = useRef(0);
  const clipCounterRef = useRef(1);
  const autoSplitTriggeredRef = useRef(false);
  const currentClipTranscriptRef = useRef('');
  const currentClipInterimRef = useRef('');
  const audioTapRef = useRef<LiveAudioTapHandle | null>(null);
  const senseVoiceRef = useRef<SenseVoiceEngine | null>(null);
  const webSpeechRef = useRef<WebSpeechSessionHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const isRecordingRef = useRef(false);
  const shouldContinueSplitRef = useRef(false);

  const canUseSenseVoice =
    modelStatus.state === 'ready' && settings.sttEngine !== 'web_speech';
  const cloudByokReady =
    (settings.aiTier === 'gemini' && Boolean(settings.geminiApiKey.trim())) ||
    (settings.aiTier === 'openai' && Boolean(settings.openaiApiKey.trim()));

  // Hydrate persisted Studio draft from IndexedDB
  useEffect(() => {
    let active = true;
    void loadStudioDraft().then((saved) => {
      if (!active) return;
      if (saved) {
        setDraft(saved);
        setTagInput(saved.tags.join(', '));
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const stopAudioPreview = () => {
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    setPlayingClipId(null);
  };

  const cleanupRecordingResources = () => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    audioTapRef.current?.stop();
    audioTapRef.current = null;
    webSpeechRef.current?.stop();
    webSpeechRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((tr) => tr.stop());
      streamRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      cleanupRecordingResources();
      senseVoiceRef.current?.dispose();
      senseVoiceRef.current = null;
      stopAudioPreview();
    };
  }, []);

  const updateDraft = (updater: (prev: StudioDraft) => StudioDraft) => {
    setDraft((prev) => {
      const next = { ...updater(prev), updatedAt: new Date().toISOString() };
      void saveStudioDraft(next);
      return next;
    });
  };

  const finalizeCurrentClip = (blob: Blob | null, mimeType: string, durationSec: number) => {
    const transcript = [
      currentClipTranscriptRef.current.trim(),
      currentClipInterimRef.current.trim(),
    ]
      .filter(Boolean)
      .join(' ')
      .trim();

    if (!blob && !transcript) return;

    const clipNum = clipCounterRef.current;
    clipCounterRef.current += 1;

    const newClip: AudioClip = {
      id: `clip-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
      name: t('studio.clipDefaultName', { index: clipNum }),
      mimeType: mimeType || blob?.type || 'audio/webm',
      durationSec: Math.max(1, Math.round(durationSec)),
      sizeBytes: blob?.size ?? 0,
      createdAt: new Date().toISOString(),
      liveTranscript: transcript,
      blob: blob ?? undefined,
    };

    setClips((prev) => [...prev, newClip]);
    setStatusMessage(`${t('studio.clipAddedNotice')} (${newClip.name} · ${formatDuration(newClip.durationSec)})`);
  };

  const startSingleRecording = async (isAutoSplitContinuation = false) => {
    setErrorMessage(null);
    if (!isAutoSplitContinuation) {
      setStatusMessage(null);
    }
    setMicNeedsHelper(false);

    const permState = await checkMicPermissionState();
    if (permState === 'denied' || permState === 'prompt') {
      // Open helper tab gently on first run to avoid MV3 Side Panel permission popup bug
      setMicNeedsHelper(true);
      setErrorMessage(t('studio.micPermissionNeeded'));
      openMicPermissionHelperTab();
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setMicNeedsHelper(true);
      setErrorMessage(t('studio.micPermissionNeeded'));
      openMicPermissionHelperTab();
      return;
    }

    streamRef.current = stream;
    audioChunksRef.current = [];
    currentClipTranscriptRef.current = '';
    currentClipInterimRef.current = '';
    recordingSecRef.current = 0;
    autoSplitTriggeredRef.current = false;
    setLivePreviewText('');
    setLiveInterimText('');
    setRecordingSeconds(0);

    // Start live preview STT (SenseVoice WASM if cached, otherwise instant Web Speech fallback)
    if (canUseSenseVoice) {
      try {
        if (!senseVoiceRef.current) {
          senseVoiceRef.current = new SenseVoiceEngine();
        }
        await senseVoiceRef.current.init(draft.language);
        setActiveSttLabel('sensevoice');
        audioTapRef.current = createLiveAudioTap(stream, {
          mode: 'local-sensevoice',
          profile: 'studio',
          onChunk: (_wav, _meta, pcm16k) => {
            if (!senseVoiceRef.current?.isReady()) return;
            void senseVoiceRef.current
              .decodePcm(pcm16k, 16000)
              .then((res) => {
                if (!res.text) return;
                currentClipTranscriptRef.current = currentClipTranscriptRef.current
                  ? `${currentClipTranscriptRef.current.trim()} ${res.text}`
                  : res.text;
                setLivePreviewText(currentClipTranscriptRef.current);
              })
              .catch(() => {
                // Keep recording audio safely even if a single preview decode fails
              });
          },
        });
      } catch {
        setActiveSttLabel('webspeech');
        const ws = createWebSpeechSession({
          language: draft.language,
          onTranscript: (text, isFinal) => {
            if (isFinal) {
              currentClipInterimRef.current = '';
              setLiveInterimText('');
              currentClipTranscriptRef.current = currentClipTranscriptRef.current
                ? `${currentClipTranscriptRef.current.trim()} ${text}`
                : text;
              setLivePreviewText(currentClipTranscriptRef.current);
            } else {
              currentClipInterimRef.current = text;
              setLiveInterimText(text);
            }
          },
        });
        ws.start();
        webSpeechRef.current = ws;
      }
    } else {
      setActiveSttLabel('webspeech');
      const ws = createWebSpeechSession({
        language: draft.language,
        onTranscript: (text, isFinal) => {
          if (isFinal) {
            currentClipInterimRef.current = '';
            setLiveInterimText('');
            currentClipTranscriptRef.current = currentClipTranscriptRef.current
              ? `${currentClipTranscriptRef.current.trim()} ${text}`
              : text;
            setLivePreviewText(currentClipTranscriptRef.current);
          } else {
            currentClipInterimRef.current = text;
            setLiveInterimText(text);
          }
        },
      });
      ws.start();
      webSpeechRef.current = ws;
    }

    const mimeType = choosePreferredAudioMimeType();
    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32_000 })
      : new MediaRecorder(stream);

    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) {
        audioChunksRef.current.push(ev.data);
      }
    };

    recorder.onstop = () => {
      const capturedMime = recorder.mimeType || mimeType || 'audio/webm';
      const blob =
        audioChunksRef.current.length > 0
          ? new Blob(audioChunksRef.current, { type: capturedMime })
          : null;
      const elapsed = recordingSecRef.current;
      cleanupRecordingResources();
      finalizeCurrentClip(blob && blob.size > 0 ? blob : null, capturedMime, elapsed);

      if (shouldContinueSplitRef.current) {
        shouldContinueSplitRef.current = false;
        setStatusMessage(t('studio.clipAutoSplitNotice'));
        void startSingleRecording(true);
      } else {
        isRecordingRef.current = false;
        setIsRecording(false);
        setLivePreviewText('');
        setLiveInterimText('');
      }
    };

    mediaRecorderRef.current = recorder;
    recorder.start(500);
    isRecordingRef.current = true;
    setIsRecording(true);

    timerRef.current = window.setInterval(() => {
      recordingSecRef.current += 1;
      setRecordingSeconds(recordingSecRef.current);

      // Safe 15:00 auto-split cap to prevent MV3 Side Panel OOM
      if (
        recordingSecRef.current >= CLIP_AUTO_SPLIT_SECONDS &&
        !autoSplitTriggeredRef.current
      ) {
        autoSplitTriggeredRef.current = true;
        shouldContinueSplitRef.current = true;
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
          mediaRecorderRef.current.stop();
        }
      }
    }, 1000);
  };

  const handleStopRecording = () => {
    shouldContinueSplitRef.current = false;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current = null;
    } else {
      cleanupRecordingResources();
      finalizeCurrentClip(null, 'text/plain', recordingSecRef.current);
      isRecordingRef.current = false;
      setIsRecording(false);
      setLivePreviewText('');
      setLiveInterimText('');
    }
  };

  const handleUploadFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;

    const added: AudioClip[] = files.map((file) => ({
      id: `clip-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
      name: file.name,
      mimeType: file.type || 'audio/webm',
      durationSec: 0,
      sizeBytes: file.size,
      createdAt: new Date().toISOString(),
      liveTranscript: '',
      blob: file,
    }));
    setClips((prev) => [...prev, ...added]);
    setStatusMessage(t('studio.clipsUploadedNotice', { count: added.length }));
  };

  const handleTogglePlay = (clip: AudioClip) => {
    if (playingClipId === clip.id) {
      stopAudioPreview();
      return;
    }
    stopAudioPreview();
    if (!clip.blob) return;
    const url = URL.createObjectURL(clip.blob);
    audioUrlRef.current = url;
    const audio = new Audio(url);
    audioElRef.current = audio;
    audio.onended = () => stopAudioPreview();
    audio.onerror = () => stopAudioPreview();
    setPlayingClipId(clip.id);
    void audio.play().catch(() => stopAudioPreview());
  };

  const handleMoveClip = (idx: number, delta: -1 | 1) => {
    setClips((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleRunStage1 = async () => {
    const hasClips = clips.length > 0;
    const hasRaw = draft.rawTranscript.trim().length > 0;
    if (!hasClips && !hasRaw) {
      setErrorMessage(t('studio.emptyRawError'));
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setIsCleaning(true);

    const steps: AiProgressStep[] = hasClips && cloudByokReady
      ? [
          { id: 'transcribe', label: t('progress.stepTranscribe') },
          { id: 'combine', label: t('progress.stepCombine') },
          { id: 'polish', label: t('progress.stepPolish') },
        ]
      : [
          { id: 'analyze', label: t('progress.stepAnalyze') },
          { id: 'polish', label: t('progress.stepPolish') },
        ];

    setStage1Progress({
      active: true,
      stageLabel:
        clips.length > 1 ? t('progress.stage1MultiTitle') : t('progress.stage1Title'),
      statusDetail:
        clips.length > 1
          ? t('progress.combiningDetail', { count: clips.length })
          : t('progress.polishingDetail'),
      progress: 12,
      steps,
      activeStepIndex: 0,
      streamedChars: 0,
    });

    try {
      const parts: string[] = [];
      let untranscribedAudioCount = 0;

      if (hasClips) {
        if (cloudByokReady) {
          const sttCombined = await transcribeAudioClips(
            clips,
            draft.language,
            settings,
            (ev) => {
              setStage1Progress((prev) => ({
                ...prev,
                progress: ev.pct,
                statusDetail: ev.message,
                activeStepIndex: 0,
              }));
            },
          );
          if (sttCombined) parts.push(sttCombined);
        } else {
          for (const clip of clips) {
            if (clip.liveTranscript?.trim()) {
              parts.push(clip.liveTranscript.trim());
            } else if (clip.blob) {
              untranscribedAudioCount += 1;
            }
          }
        }
      }

      if (draft.rawTranscript.trim()) {
        parts.push(draft.rawTranscript.trim());
      }

      const combined = parts.join('\n\n').trim();
      if (!combined) {
        setErrorMessage(
          untranscribedAudioCount > 0
            ? t('studio.audioNeedsCloudHint')
            : t('studio.emptyRawError'),
        );
        return;
      }

      let streamed = '';
      const result = await runStage1Cleanup({
        rawTranscript: combined,
        language: draft.language,
        settings,
        onProgress: (ev) => {
          if (ev.token) {
            streamed += ev.token;
            setDraft((prev) => ({ ...prev, cleanedDraft: streamed }));
          }
          setStage1Progress((prev) => ({
            ...prev,
            progress: ev.pct,
            statusDetail: ev.message,
            activeStepIndex: steps.length - 1,
            streamedChars: ev.chars ?? streamed.length,
          }));
        },
      });

      updateDraft((prev) => ({
        ...prev,
        cleanedDraft: result.text || streamed || combined,
      }));
      const msgKey = clips.length > 1 ? 'studio.combinedVia' : 'studio.cleanedVia';
      setStatusMessage(
        `${t(msgKey, { engine: `${result.provider}:${result.model}` })}${
          untranscribedAudioCount > 0 ? ` (${t('studio.audioNeedsCloudHint')})` : ''
        }`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsCleaning(false);
      setStage1Progress(IDLE_PROGRESS);
    }
  };

  const handleRunStage2 = async () => {
    const clipFallback = clips
      .map((c) => c.liveTranscript?.trim() || '')
      .filter(Boolean)
      .join('\n\n');
    const sourceText =
      draft.cleanedDraft.trim() || draft.rawTranscript.trim() || clipFallback;
    if (!sourceText) {
      setErrorMessage(t('studio.emptyCleanedError'));
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setIsStructuring(true);

    const selectedTpl = templates.find((tpl) => tpl.id === draft.templateId);
    const steps: AiProgressStep[] = [
      { id: 'analyze', label: t('progress.stepAnalyze') },
      { id: 'template', label: t('progress.stepTemplate') },
      { id: 'spoken', label: t('progress.stepSpoken') },
    ];

    setStage2Progress({
      active: true,
      stageLabel: t('progress.stage2Title'),
      statusDetail: t('progress.applyingTemplate', { name: selectedTpl?.name || draft.templateId }),
      progress: 14,
      steps,
      activeStepIndex: 1,
      streamedChars: 0,
    });

    try {
      let streamed = '';
      const result = await runStage2Structure({
        cleanedDraft: sourceText,
        templateId: draft.templateId,
        customOutline: draft.templateId === 'custom' ? draft.customOutline : '',
        language: draft.language,
        settings,
        onProgress: (ev) => {
          if (ev.token) {
            streamed += ev.token;
            setDraft((prev) => ({ ...prev, structuredScript: streamed }));
          }
          setStage2Progress((prev) => ({
            ...prev,
            progress: ev.pct,
            statusDetail: ev.message,
            activeStepIndex: ev.token ? 2 : 1,
            streamedChars: ev.chars ?? streamed.length,
          }));
        },
      });

      updateDraft((prev) => ({
        ...prev,
        cleanedDraft: prev.cleanedDraft.trim() ? prev.cleanedDraft : sourceText,
        structuredScript: result.text || streamed,
        title: prev.title.trim() || selectedTpl?.name || 'Presentation Script',
      }));
      setStatusMessage(
        t('studio.structuredVia', { engine: `${result.provider}:${result.model}` }),
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsStructuring(false);
      setStage2Progress(IDLE_PROGRESS);
    }
  };

  const handleSaveNote = async () => {
    const finalScript =
      draft.structuredScript.trim() || draft.cleanedDraft.trim() || draft.rawTranscript.trim();
    if (!finalScript) {
      setErrorMessage(t('studio.emptyScriptError'));
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setIsSaving(true);
    try {
      const tags = tagInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await saveNote({
        title: draft.title.trim() || 'Untitled Presentation Script',
        finalScript,
        language: draft.language,
        templateUsed: draft.templateId,
        tags,
      });
      await onNoteSaved(saved);
      setStatusMessage(t('studio.savedSuccess', { title: saved.title }));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSaving(false);
    }
  };

  const handleConfirmDialog = async () => {
    if (!confirmAction) return;
    if (confirmAction.kind === 'reset_draft') {
      stopAudioPreview();
      setClips([]);
      setTagInput('');
      setStatusMessage(null);
      setErrorMessage(null);
      await clearStudioDraft();
      setDraft(makeEmptyDraft(settings.speakingLanguage));
    } else if (confirmAction.kind === 'clear_clips') {
      stopAudioPreview();
      setClips([]);
    } else if (confirmAction.kind === 'delete_clip') {
      if (playingClipId === confirmAction.clip.id) stopAudioPreview();
      setClips((prev) => prev.filter((c) => c.id !== confirmAction.clip.id));
    }
    setConfirmAction(null);
  };

  const isWarningCap = isRecording && recordingSeconds >= CLIP_WARNING_SECONDS;
  const recordingPct = Math.min(100, Math.round((recordingSeconds / CLIP_AUTO_SPLIT_SECONDS) * 100));
  const finalCandidate =
    draft.structuredScript.trim() || draft.cleanedDraft.trim() || draft.rawTranscript.trim();
  const activeTemplate = templates.find((tpl) => tpl.id === draft.templateId);

  return (
    <div className="space-y-3 p-3">
      {/* Studio Heading Strip */}
      <div className="flex items-center justify-between gap-2 rounded-[8px] border border-[#1a2332]/12 bg-white px-3 py-2">
        <div className="min-w-0">
          <h2 className="truncate font-heading text-xs font-bold text-[#1a2332]">
            {t('studio.title')}
          </h2>
          <p className="truncate text-[10px] text-[#4a5b6c]">{resolveActiveModelLabel(settings)}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <select
            aria-label={t('studio.speakingLanguage')}
            value={draft.language}
            onChange={(e) => updateDraft((prev) => ({ ...prev, language: e.target.value as Language }))}
            className="rounded-[5px] border border-[#1a2332]/20 bg-[#f1faee]/60 px-2 py-1 text-[11px] font-medium text-[#1a2332]"
          >
            <option value="en">EN</option>
            <option value="ja">JA</option>
            <option value="zh-Hant">繁中</option>
            <option value="zh-Hans">简中</option>
          </select>

          <button
            type="button"
            onClick={() => setConfirmAction({ kind: 'reset_draft' })}
            title={t('studio.resetDraft')}
            aria-label={t('studio.resetDraft')}
            className="rounded-[5px] border border-[#1a2332]/15 p-1.5 text-[#4a5b6c] transition hover:bg-[#f1faee] hover:text-[#1a2332]"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Gentle Offline Voice Suggestion Banner */}
      {modelStatus.state !== 'ready' && !isRecording && (
        <div className="flex items-center justify-between gap-2 rounded-[7px] border border-[#2d8b8b]/25 bg-[#f1faee] px-2.5 py-2 text-[10.5px] text-[#237171]">
          <span className="flex min-w-0 items-center gap-1.5">
            <Cpu className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('studio.sttOffBanner')}</span>
          </span>
          <button
            type="button"
            onClick={onOpenSettings}
            className="shrink-0 whitespace-nowrap rounded-[5px] bg-[#2d8b8b] px-2 py-1 text-[10px] font-semibold text-white hover:bg-[#237171]"
          >
            {t('studio.enableOfflineBtn')}
          </button>
        </div>
      )}

      {/* Alerts */}
      {statusMessage && (
        <div className="flex items-start gap-2 rounded-[7px] border border-[#2d8b8b]/30 bg-white px-2.5 py-2 text-[11px] text-[#237171]">
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{statusMessage}</span>
        </div>
      )}
      {errorMessage && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[7px] border border-[#c93b3b]/30 bg-[#c93b3b]/8 px-2.5 py-2 text-[11px] text-[#9c2828]">
          <span>{errorMessage}</span>
          {micNeedsHelper && (
            <button
              type="button"
              onClick={openMicPermissionHelperTab}
              className="rounded-[5px] bg-[#c93b3b] px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-[#a82e2e]"
            >
              {t('studio.micOpenHelperBtn')}
            </button>
          )}
        </div>
      )}

      {/* STEP 1: Capture Voice Clips & Rough Ideas */}
      <section className="space-y-2.5 rounded-[8px] border border-[#1a2332]/12 bg-white p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {isRecording ? (
            <button
              type="button"
              onClick={handleStopRecording}
              className="inline-flex items-center gap-1.5 rounded-[6px] bg-[#c93b3b] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#a82e2e]"
            >
              <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              <span>{t('studio.stopBtn')}</span>
              <span className="font-mono tabular-nums">{formatDuration(recordingSeconds)}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void startSingleRecording(false)}
              className="inline-flex items-center gap-1.5 rounded-[6px] bg-[#2d8b8b] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#237171]"
            >
              <Mic className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {clips.length > 0 ? t('studio.recordAnotherBtn') : t('studio.recordBtn')}
              </span>
            </button>
          )}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="audio/*,.webm,.wav,.mp3,.m4a"
            className="hidden"
            onChange={handleUploadFiles}
          />
          <button
            type="button"
            disabled={isRecording}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1 rounded-[6px] border border-[#1a2332]/20 bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#1a2332] hover:bg-[#f1faee] disabled:opacity-50"
          >
            <Upload className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
            <span>{t('studio.uploadAudioBtn')}</span>
          </button>

          <button
            type="button"
            disabled={isRecording}
            onClick={() =>
              updateDraft((prev) => ({
                ...prev,
                rawTranscript: SAMPLE_IDEAS[prev.language] || SAMPLE_IDEAS.en,
              }))
            }
            className="ml-auto rounded-[5px] border border-[#1a2332]/15 px-2 py-1 text-[10px] font-medium text-[#4a5b6c] hover:bg-[#f1faee] hover:text-[#1a2332]"
          >
            {t('studio.loadSampleBtn')}
          </button>
        </div>

        {/* Live recording status bar + 15:00 cap progress */}
        {isRecording && (
          <div className="space-y-1.5 rounded-[7px] border border-[#c93b3b]/25 bg-[#fdf5f5] p-2.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="flex items-center gap-1.5 font-semibold text-[#9c2828]">
                <span className="live-dot h-2 w-2 rounded-full bg-[#c93b3b]" aria-hidden="true" />
                <span>{t('studio.recordingLive')}</span>
                <span className="font-normal text-[#4a5b6c]">
                  ({activeSttLabel === 'sensevoice' ? t('studio.sttSenseVoice') : t('studio.sttWebSpeech')})
                </span>
              </span>
              <span className="font-mono text-[10px] tabular-nums text-[#4a5b6c]">
                {formatDuration(recordingSeconds)} / 15:00
              </span>
            </div>
            <progress
              className={`studio-progress block h-1.5 w-full ${
                isWarningCap ? 'studio-progress-danger' : ''
              }`}
              max={100}
              value={recordingPct}
              aria-label={t('studio.clipLimitLabel')}
            />
            {isWarningCap && (
              <p className="flex items-center gap-1 text-[10.5px] font-medium text-[#9c2828]">
                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t('studio.clipWarningBanner')}</span>
              </p>
            )}
            {(livePreviewText || liveInterimText) && (
              <p className="rounded bg-white/90 px-2 py-1 text-[11px] leading-relaxed text-[#1a2332]">
                {livePreviewText}
                {liveInterimText && (
                  <span className="text-[#4a5b6c] italic">
                    {livePreviewText ? ' ' : ''}
                    {liveInterimText}
                  </span>
                )}
              </p>
            )}
          </div>
        )}

        {/* Multi-clip Queue */}
        {clips.length > 0 && (
          <div className="space-y-1.5 rounded-[7px] border border-[#1a2332]/10 bg-[#f1faee]/45 p-2">
            <div className="flex items-center justify-between text-[10.5px]">
              <span className="flex items-center gap-1 font-semibold text-[#1a2332]">
                <FileAudio className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
                <span>{t('studio.clipsQueueTitle', { count: clips.length })}</span>
              </span>
              <button
                type="button"
                onClick={() => setConfirmAction({ kind: 'clear_clips' })}
                className="text-[10px] font-medium text-[#c93b3b] hover:underline"
              >
                {t('studio.clearClipsBtn')}
              </button>
            </div>

            {clips.map((clip, idx) => (
              <div
                key={clip.id}
                className="space-y-1.5 rounded-[6px] border border-[#1a2332]/10 bg-white p-2"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {clip.blob && (
                      <button
                        type="button"
                        onClick={() => handleTogglePlay(clip)}
                        aria-label={
                          playingClipId === clip.id ? t('studio.pauseClip') : t('studio.playClip')
                        }
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#2d8b8b]/12 text-[#237171] hover:bg-[#2d8b8b]/25"
                      >
                        {playingClipId === clip.id ? (
                          <Pause className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <Play className="h-3 w-3" aria-hidden="true" />
                        )}
                      </button>
                    )}
                    <span className="truncate text-[11px] font-semibold text-[#1a2332]">
                      {clip.name}
                    </span>
                    {clip.durationSec > 0 && (
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-[#4a5b6c]">
                        {formatDuration(clip.durationSec)}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => handleMoveClip(idx, -1)}
                      aria-label={t('studio.moveClipUp')}
                      className="rounded p-1 text-[#4a5b6c] hover:bg-[#f1faee] disabled:opacity-30"
                    >
                      <ArrowUp className="h-3 w-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === clips.length - 1}
                      onClick={() => handleMoveClip(idx, 1)}
                      aria-label={t('studio.moveClipDown')}
                      className="rounded p-1 text-[#4a5b6c] hover:bg-[#f1faee] disabled:opacity-30"
                    >
                      <ArrowDown className="h-3 w-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmAction({ kind: 'delete_clip', clip })}
                      aria-label={t('studio.deleteClip')}
                      className="rounded p-1 text-[#c93b3b] hover:bg-[#c93b3b]/10"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <textarea
                  rows={2}
                  value={clip.liveTranscript || ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    setClips((prev) =>
                      prev.map((c) => (c.id === clip.id ? { ...c, liveTranscript: val } : c)),
                    );
                  }}
                  placeholder={t('studio.clipTranscriptPlaceholder')}
                  className="w-full rounded-[5px] border border-[#1a2332]/15 bg-[#f1faee]/35 px-2 py-1 text-[11px] text-[#1a2332]"
                />
              </div>
            ))}
          </div>
        )}

        {/* Rough Notes / Extra Context */}
        <label className="block space-y-1">
          <span className="text-[11px] font-semibold text-[#1a2332]">
            {t('studio.rawIdeasLabel')}
          </span>
          <textarea
            rows={4}
            value={draft.rawTranscript}
            onChange={(e) => updateDraft((prev) => ({ ...prev, rawTranscript: e.target.value }))}
            placeholder={t('studio.rawIdeasPlaceholder')}
            className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/35 p-2 text-xs leading-relaxed text-[#1a2332]"
          />
        </label>

        <button
          type="button"
          disabled={isCleaning || isRecording}
          onClick={() => void handleRunStage1()}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-[6px] bg-[#1a2332] px-3 py-2 text-xs font-semibold text-[#f1faee] transition hover:bg-[#243247] disabled:opacity-45"
        >
          <Sparkles className="h-3.5 w-3.5 text-[#a8dadc]" aria-hidden="true" />
          <span>
            {clips.length > 1
              ? t('studio.stage1CombineBtn', { count: clips.length })
              : t('studio.stage1Btn')}
          </span>
        </button>

        <AiProgressBar {...stage1Progress} compact />
      </section>

      {/* STEP 2: Stage 1 Cleaned Draft (Editable) */}
      <section className="space-y-2 rounded-[8px] border border-[#1a2332]/12 bg-white p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-heading text-xs font-bold text-[#1a2332]">
            {t('studio.stage1Heading')}
          </h3>
          <span className="rounded-[4px] bg-[#f1faee] px-1.5 py-0.5 text-[10px] font-semibold text-[#237171]">
            {t('studio.stage1EditableBadge')}
          </span>
        </div>

        <textarea
          rows={4}
          value={draft.cleanedDraft}
          onChange={(e) => updateDraft((prev) => ({ ...prev, cleanedDraft: e.target.value }))}
          placeholder={t('studio.stage1Placeholder')}
          className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/35 p-2 text-xs leading-relaxed text-[#1a2332]"
        />
      </section>

      {/* STEP 3: Stage 2 Template Structuring & Save */}
      <section className="space-y-2.5 rounded-[8px] border border-[#1a2332]/12 bg-white p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-heading text-xs font-bold text-[#1a2332]">
            {t('studio.stage2Heading')}
          </h3>
          <button
            type="button"
            onClick={() => setTemplateDialogOpen(true)}
            className="inline-flex items-center gap-1 rounded-[5px] border border-[#1a2332]/20 px-2 py-1 text-[10px] font-medium text-[#1a2332] hover:bg-[#f1faee]"
          >
            <Sliders className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
            <span>{t('studio.manageTemplatesBtn')}</span>
          </button>
        </div>

        <label className="block space-y-1">
          <span className="text-[11px] font-semibold text-[#1a2332]">
            {t('studio.templateLabel')}
          </span>
          <select
            value={draft.templateId}
            onChange={(e) => updateDraft((prev) => ({ ...prev, templateId: e.target.value }))}
            className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/50 px-2.5 py-1.5 text-xs font-medium text-[#1a2332]"
          >
            {templates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {tpl.name}
              </option>
            ))}
          </select>
          {activeTemplate?.description && (
            <span className="block text-[10px] leading-snug text-[#4a5b6c]">
              {activeTemplate.description}
            </span>
          )}
        </label>

        {draft.templateId === 'custom' && (
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-[#1a2332]">
                {t('studio.customOutlineLabel')}
              </span>
              <button
                type="button"
                onClick={() =>
                  updateDraft((prev) => ({
                    ...prev,
                    customOutline: t('studio.customOutlinePlaceholder'),
                  }))
                }
                className="text-[10px] font-medium text-[#237171] hover:underline"
              >
                {t('studio.insertExampleBtn')}
              </button>
            </div>
            <textarea
              rows={3}
              value={draft.customOutline}
              onChange={(e) => updateDraft((prev) => ({ ...prev, customOutline: e.target.value }))}
              placeholder={t('studio.customOutlinePlaceholder')}
              className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/35 p-2 font-mono text-[11px] text-[#1a2332]"
            />
          </div>
        )}

        <button
          type="button"
          disabled={isStructuring || isRecording}
          onClick={() => void handleRunStage2()}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-[6px] bg-[#2d8b8b] px-3 py-2 text-xs font-semibold text-white transition hover:bg-[#237171] disabled:opacity-45"
        >
          <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('studio.stage2Btn')}</span>
        </button>

        <AiProgressBar {...stage2Progress} compact />

        <div className="space-y-2 border-t border-[#1a2332]/10 pt-2.5">
          <input
            type="text"
            aria-label={t('studio.titleLabel')}
            value={draft.title}
            onChange={(e) => updateDraft((prev) => ({ ...prev, title: e.target.value }))}
            placeholder={t('studio.titlePlaceholder')}
            className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/40 px-2.5 py-1.5 text-xs font-semibold text-[#1a2332]"
          />

          <textarea
            rows={6}
            value={draft.structuredScript}
            onChange={(e) => updateDraft((prev) => ({ ...prev, structuredScript: e.target.value }))}
            placeholder={t('studio.structuredPlaceholder')}
            className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/30 p-2 text-xs leading-relaxed text-[#1a2332]"
          />

          <input
            type="text"
            aria-label={t('studio.tagsLabel')}
            value={tagInput}
            onChange={(e) => {
              setTagInput(e.target.value);
              const parsed = e.target.value
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
              updateDraft((prev) => ({ ...prev, tags: parsed }));
            }}
            placeholder={t('studio.tagsPlaceholder')}
            className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/35 px-2.5 py-1.5 text-[11px] text-[#1a2332]"
          />

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={isSaving || !finalCandidate}
              onClick={() => void handleSaveNote()}
              className="inline-flex items-center justify-center gap-1.5 rounded-[6px] bg-[#1a2332] px-3 py-2 text-xs font-semibold text-[#f1faee] transition hover:bg-[#243247] disabled:opacity-45"
            >
              <Save className="h-3.5 w-3.5 text-[#a8dadc]" aria-hidden="true" />
              <span>{t('studio.saveNoteBtn')}</span>
            </button>
            <button
              type="button"
              disabled={!finalCandidate}
              onClick={() =>
                onLaunchTeleprompter(
                  finalCandidate,
                  draft.title.trim() || 'Presentation Script',
                  draft.language,
                )
              }
              className="inline-flex items-center justify-center gap-1.5 rounded-[6px] bg-[#2d8b8b] px-3 py-2 text-xs font-semibold text-white transition hover:bg-[#237171] disabled:opacity-45"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('studio.openTeleprompterBtn')}</span>
            </button>
          </div>
        </div>
      </section>

      <TemplateManagerDialog
        open={templateDialogOpen}
        templates={templates}
        selectedTemplateId={draft.templateId}
        onClose={() => setTemplateDialogOpen(false)}
        onChanged={(nextList, selectId) => {
          onTemplatesChange(nextList, selectId);
          if (selectId) {
            updateDraft((prev) => ({ ...prev, templateId: selectId }));
          }
        }}
      />

      <ConfirmDialog
        open={confirmAction !== null}
        title={
          confirmAction?.kind === 'reset_draft'
            ? t('studio.resetConfirmTitle')
            : confirmAction?.kind === 'clear_clips'
              ? t('studio.clearClipsConfirmTitle')
              : t('studio.deleteClipConfirmTitle')
        }
        body={
          confirmAction?.kind === 'reset_draft'
            ? t('studio.resetConfirmBody')
            : confirmAction?.kind === 'clear_clips'
              ? t('studio.clearClipsConfirmBody')
              : t('studio.deleteClipConfirmBody')
        }
        detail={confirmAction?.kind === 'delete_clip' ? confirmAction.clip.name : undefined}
        confirmLabel={
          confirmAction?.kind === 'reset_draft' ? t('common.reset') : t('common.delete')
        }
        cancelLabel={t('common.cancel')}
        danger
        closeAriaLabel={t('common.close')}
        onConfirm={() => void handleConfirmDialog()}
        onCancel={() => setConfirmAction(null)}
      />
    </div>
  );
};
