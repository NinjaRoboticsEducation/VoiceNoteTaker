import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Cpu,
  Edit3,
  EyeOff,
  FlipHorizontal2,
  Info,
  Mic,
  MicOff,
  PictureInPicture2,
  RotateCcw,
  ShieldCheck,
  Undo2,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { createLiveAudioTap, type LiveAudioTapHandle } from '../stt/liveAudioCapture';
import { SenseVoiceEngine } from '../stt/sensevoiceEngine';
import { createWebSpeechSession, type WebSpeechSessionHandle } from '../stt/webSpeechEngine';
import { ForgivingTeleprompterMatcher, parseScriptSegments } from '../teleprompter/matcher';
import {
  isDocumentPipSupported,
  openTeleprompterPipWindow,
  type PipSession,
} from '../teleprompter/pipManager';
import type {
  ExtensionSettings,
  Language,
  ModelStoreStatus,
  SavedNote,
  SttEngineChoice,
  TeleprompterTheme,
  TrackingMode,
  TrackingState,
} from '../types/extension';
import { PipTeleprompterView } from './PipTeleprompterView';

export interface TeleprompterViewProps {
  notes: SavedNote[];
  settings: ExtensionSettings;
  modelStatus: ModelStoreStatus;
  initialScript?: string;
  initialTitle?: string;
  initialLanguage?: Language;
  onUpdateSettings: (patch: Partial<ExtensionSettings>) => void;
  onOpenOfflineSettings: () => void;
}

const THEME_STAGE_CLASSES: Record<TeleprompterTheme, string> = {
  navy: 'tp-theme-navy',
  contrast: 'tp-theme-contrast',
  warm: 'tp-theme-warm',
  seafoam: 'tp-theme-seafoam',
};

const THEME_ACTIVE_LINE_CLASSES: Record<TeleprompterTheme, string> = {
  navy: 'border-[#a8dadc] bg-[#243247] text-white',
  contrast: 'border-white bg-[#182230] text-white',
  warm: 'border-[#f5c78b] bg-[#36312c] text-[#fff8eb]',
  seafoam: 'border-[#89f0e4] bg-[#1b3c42] text-[#f1fffe]',
};

const THEME_ACCENT_TEXT: Record<TeleprompterTheme, string> = {
  navy: 'text-[#a8dadc]',
  contrast: 'text-[#7ce0e0]',
  warm: 'text-[#f5c78b]',
  seafoam: 'text-[#89f0e4]',
};

function renderProgressHighlighted(
  sentence: string,
  progress: number,
  isListening: boolean,
  accentClass: string,
): React.ReactNode {
  if (!isListening || progress <= 0.05 || progress >= 0.98) {
    return sentence;
  }
  const splitIdx = Math.min(sentence.length, Math.max(1, Math.round(sentence.length * progress)));
  let boundary = splitIdx;
  if (/[a-zA-Z0-9]/.test(sentence[boundary] || '')) {
    const nextSpace = sentence.indexOf(' ', boundary);
    if (nextSpace !== -1 && nextSpace - boundary <= 10) {
      boundary = nextSpace;
    }
  }
  return (
    <>
      <span className={accentClass}>{sentence.slice(0, boundary)}</span>
      <span>{sentence.slice(boundary)}</span>
    </>
  );
}

function openMicPermissionHelperTab(): void {
  try {
    if (typeof chrome !== 'undefined' && chrome.tabs?.create && chrome.runtime?.getURL) {
      void chrome.tabs.create({ url: chrome.runtime.getURL('permission.html') });
      return;
    }
  } catch {
    // ignore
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

export const TeleprompterView: React.FC<TeleprompterViewProps> = ({
  notes,
  settings,
  modelStatus,
  initialScript,
  initialTitle,
  initialLanguage,
  onUpdateSettings,
  onOpenOfflineSettings,
}) => {
  const { t } = useI18n();
  const defaultNote = notes[0] ?? null;

  const [selectedNoteId, setSelectedNoteId] = useState<string>(
    initialScript ? '__custom__' : defaultNote?.id || '__custom__',
  );
  const [scriptTitle, setScriptTitle] = useState<string>(
    initialTitle || defaultNote?.title || 'Rehearsal Script',
  );
  const [scriptText, setScriptText] = useState<string>(
    initialScript || defaultNote?.finalScript || '',
  );
  const [language, setLanguage] = useState<Language>(
    initialLanguage || defaultNote?.language || settings.speakingLanguage,
  );
  const [showEditor, setShowEditor] = useState(false);

  // Display controls (persisted through settings where appropriate)
  const [theme, setTheme] = useState<TeleprompterTheme>(settings.teleprompterTheme);
  const [fontSize, setFontSize] = useState<number>(settings.teleprompterFontSize || 20);
  const [mirrored, setMirrored] = useState<boolean>(settings.teleprompterMirror);
  const [scrollOffsetPct, setScrollOffsetPct] = useState<number>(24);
  const [trackingMode, setTrackingMode] = useState<TrackingMode>(settings.teleprompterTrackingMode);
  const [autoScroll, setAutoScroll] = useState<boolean>(false);
  const [autoScrollWpm, setAutoScrollWpm] = useState<number>(120);

  // Matcher state
  const segments = useMemo(
    () => parseScriptSegments(scriptText, language),
    [scriptText, language],
  );
  const segmentTexts = useMemo(() => segments.map((s) => s.text), [segments]);
  const speakableMask = useMemo(() => segments.map((s) => s.speakable), [segments]);
  const matchTexts = useMemo(() => segments.map((s) => s.matchText), [segments]);
  const speakableCount = useMemo(
    () => segments.filter((s) => s.speakable).length,
    [segments],
  );
  const annotationCount = segments.length - speakableCount;

  const matcherRef = useRef<ForgivingTeleprompterMatcher | null>(null);
  const [currentIndex, setCurrentIndex] = useState(() => {
    const first = segments.find((s) => s.speakable);
    return first ? first.index : 0;
  });
  const [intraProgress, setIntraProgress] = useState(0);
  const [trackingState, setTrackingState] = useState<TrackingState>('tracking');
  const [jumpEpoch, setJumpEpoch] = useState(0);
  const [undoInfo, setUndoInfo] = useState<{ from: number; to: number } | null>(null);
  const [deltaBadge, setDeltaBadge] = useState<number | null>(null);
  const [heardText, setHeardText] = useState('');
  const [confidence, setConfidence] = useState(1);

  // STT state
  const [isListening, setIsListening] = useState(false);
  const [sttChoice, setSttChoice] = useState<SttEngineChoice>(settings.sttEngine);
  const [sttNotice, setSttNotice] = useState<string | null>(null);

  // Document PiP state
  const [pipSession, setPipSession] = useState<PipSession | null>(null);
  const [pipNotice, setPipNotice] = useState<string | null>(null);

  // Refs
  const stageScrollRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const streamRef = useRef<MediaStream | null>(null);
  const audioTapRef = useRef<LiveAudioTapHandle | null>(null);
  const senseVoiceRef = useRef<SenseVoiceEngine | null>(null);
  const webSpeechRef = useRef<WebSpeechSessionHandle | null>(null);
  const manualCooldownUntilRef = useRef<number>(0);

  // Sync incoming payload from Studio or Notes Wiki
  useEffect(() => {
    if (initialScript) {
      setSelectedNoteId('__custom__');
      setScriptText(initialScript);
      if (initialTitle) setScriptTitle(initialTitle);
      if (initialLanguage) setLanguage(initialLanguage);
    }
  }, [initialScript, initialTitle, initialLanguage]);

  // Hydrate first note once notes finish loading if editor is blank
  useEffect(() => {
    if (!scriptText && notes.length > 0 && !initialScript) {
      setSelectedNoteId(notes[0].id);
      setScriptText(notes[0].finalScript);
      setScriptTitle(notes[0].title);
      setLanguage(notes[0].language);
    }
  }, [notes, scriptText, initialScript]);

  // Rebuild ForgivingTeleprompterMatcher whenever segments or language change
  useEffect(() => {
    const matcher = new ForgivingTeleprompterMatcher(segmentTexts, {
      language,
      trackingMode,
      speakableMask,
      matchTexts,
    });
    matcherRef.current = matcher;
    lineRefs.current = {};
    const startIdx = matcher.currentIndex;
    setCurrentIndex(startIdx);
    setIntraProgress(0);
    setTrackingState('tracking');
    setJumpEpoch(matcher.jumpEpoch);
    setUndoInfo(null);
    setDeltaBadge(null);
    setHeardText('');
    setConfidence(1);
    setAutoScroll(false);
  }, [segmentTexts, speakableMask, matchTexts, language]);

  useEffect(() => {
    matcherRef.current?.setTrackingMode(trackingMode);
  }, [trackingMode]);

  useEffect(() => {
    webSpeechRef.current?.setLanguage(language);
    senseVoiceRef.current?.setLanguage(language);
  }, [language]);

  // Scroll active line to configured anchor offset
  useEffect(() => {
    const container = stageScrollRef.current;
    const el = lineRefs.current[currentIndex];
    if (container && el) {
      const targetTop = Math.max(0, el.offsetTop - container.clientHeight * (scrollOffsetPct / 100));
      container.scrollTo({ top: targetTop, behavior: 'smooth' });
    }
  }, [currentIndex, scrollOffsetPct]);

  // Speakable-only timed Auto-Scroll fallback (when voice tracking is off)
  useEffect(() => {
    if (!autoScroll || isListening || segments.length === 0) return;
    const speakables = segments.filter((s) => s.speakable).map((s) => s.index);
    if (speakables.length <= 1) return;
    const msPerLine = Math.max(1200, Math.round((60 / autoScrollWpm) * 14 * 1000));
    const timer = window.setInterval(() => {
      const matcher = matcherRef.current;
      if (!matcher) return;
      const curPos = speakables.indexOf(matcher.currentIndex);
      if (curPos === -1 || curPos + 1 >= speakables.length) {
        setAutoScroll(false);
        return;
      }
      const nextIdx = speakables[curPos + 1];
      const cue = matcher.jump(nextIdx, { epoch: matcher.jumpEpoch + 1 });
      setCurrentIndex(cue.current_index);
      setIntraProgress(0);
      setTrackingState(cue.tracking_state);
      setJumpEpoch(cue.jump_epoch);
    }, msPerLine);
    return () => window.clearInterval(timer);
  }, [autoScroll, autoScrollWpm, isListening, segments]);

  const stopTracking = useCallback(() => {
    audioTapRef.current?.stop();
    audioTapRef.current = null;
    webSpeechRef.current?.stop();
    webSpeechRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((tr) => tr.stop());
      streamRef.current = null;
    }
    setIsListening(false);
  }, []);

  useEffect(() => {
    return () => {
      stopTracking();
      senseVoiceRef.current?.dispose();
      senseVoiceRef.current = null;
      pipSession?.close();
    };
  }, [stopTracking, pipSession]);

  const handleJump = useCallback((targetIdx: number) => {
    const matcher = matcherRef.current;
    if (!matcher || segmentTexts.length === 0) return;
    manualCooldownUntilRef.current = performance.now() + 1500;
    const prevIdx = matcher.currentIndex;
    const cue = matcher.jump(targetIdx, { epoch: matcher.jumpEpoch + 1 });
    if (prevIdx !== cue.current_index) {
      setUndoInfo({ from: prevIdx, to: cue.current_index });
    }
    setCurrentIndex(cue.current_index);
    setIntraProgress(0);
    setTrackingState(cue.tracking_state);
    setJumpEpoch(cue.jump_epoch);
    setConfidence(cue.confidence);
  }, [segmentTexts.length]);

  const handleUndoJump = useCallback(() => {
    if (!undoInfo || !matcherRef.current) return;
    manualCooldownUntilRef.current = performance.now() + 1500;
    const backTo = undoInfo.from;
    setUndoInfo(null);
    const cue = matcherRef.current.jump(backTo, { epoch: matcherRef.current.jumpEpoch + 1 });
    setCurrentIndex(cue.current_index);
    setIntraProgress(0);
    setTrackingState(cue.tracking_state);
    setJumpEpoch(cue.jump_epoch);
  }, [undoInfo]);

  const stepSpeakable = useCallback(
    (delta: -1 | 1) => {
      const speakables = segments.filter((s) => s.speakable).map((s) => s.index);
      if (speakables.length === 0) return;
      const curPos = speakables.indexOf(currentIndex);
      if (curPos === -1) {
        handleJump(speakables[0]);
        return;
      }
      const nextPos = Math.max(0, Math.min(speakables.length - 1, curPos + delta));
      handleJump(speakables[nextPos]);
    },
    [segments, currentIndex, handleJump],
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'ArrowDown' || e.code === 'Space' || e.key === ' ') {
        e.preventDefault();
        stepSpeakable(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        stepSpeakable(-1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stepSpeakable]);

  const handleTranscript = useCallback((text: string, isFinal: boolean) => {
    const matcher = matcherRef.current;
    if (!matcher) return;
    if (performance.now() < manualCooldownUntilRef.current) {
      return;
    }
    setHeardText(text);
    const prevIdx = matcher.currentIndex;
    const cue = matcher.processTranscript(text, isFinal);
    if (cue.jumped_from !== null && cue.jumped_from !== cue.current_index) {
      setUndoInfo({ from: cue.jumped_from, to: cue.current_index });
      setDeltaBadge(cue.current_index - cue.jumped_from);
    } else if (cue.current_index !== prevIdx && Math.abs(cue.current_index - prevIdx) >= 2) {
      setDeltaBadge(cue.current_index - prevIdx);
    }
    setCurrentIndex(cue.current_index);
    setIntraProgress(cue.intra_sentence_progress);
    setTrackingState(cue.tracking_state);
    setJumpEpoch(cue.jump_epoch);
    setConfidence(cue.confidence);
  }, []);

  const startTracking = async () => {
    setSttNotice(null);
    setAutoScroll(false);
    const wantsSenseVoice =
      modelStatus.state === 'ready' && sttChoice !== 'web_speech';

    if (wantsSenseVoice) {
      const permState = await checkMicPermissionState();
      if (permState === 'denied' || permState === 'prompt') {
        setSttNotice(t('teleprompter.micPermissionNeeded'));
        openMicPermissionHelperTab();
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        streamRef.current = stream;
        if (!senseVoiceRef.current) {
          senseVoiceRef.current = new SenseVoiceEngine();
        }
        await senseVoiceRef.current.init(language);
        audioTapRef.current = createLiveAudioTap(stream, {
          mode: 'local-sensevoice',
          profile: 'teleprompter-sliding',
          onChunk: (_wav, _meta, pcm16k) => {
            if (!senseVoiceRef.current?.isReady()) return;
            void senseVoiceRef.current
              .decodePcm(pcm16k, 16000)
              .then((res) => {
                if (res.text) handleTranscript(res.text, true);
              })
              .catch(() => {});
          },
        });
        setIsListening(true);
        return;
      } catch {
        stopTracking();
        setSttNotice(t('teleprompter.offlineFallbackNotice'));
      }
    } else if (modelStatus.state !== 'ready' && sttChoice === 'sensevoice_wasm') {
      setSttNotice(t('teleprompter.offlineFallbackNotice'));
    }

    // Instant zero-download Web Speech API tracking
    const permState = await checkMicPermissionState();
    if (permState === 'denied' || permState === 'prompt') {
      setSttNotice(t('teleprompter.micPermissionNeeded'));
      openMicPermissionHelperTab();
      return;
    }

    const ws = createWebSpeechSession({
      language,
      onTranscript: (text, isFinal) => handleTranscript(text, isFinal),
      onStatusChange: (status) => {
        if (status === 'error') setIsListening(false);
      },
      onError: (code) => {
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setSttNotice(t('teleprompter.micPermissionNeeded'));
          openMicPermissionHelperTab();
        }
      },
    });
    webSpeechRef.current = ws;
    ws.start();
    setIsListening(true);
  };

  const toggleTracking = () => {
    if (isListening) {
      stopTracking();
    } else {
      void startTracking();
    }
  };

  const togglePip = async () => {
    setPipNotice(null);
    if (pipSession) {
      pipSession.close();
      setPipSession(null);
      return;
    }
    if (!isDocumentPipSupported()) {
      setPipNotice(t('teleprompter.pipUnsupportedNotice'));
      return;
    }
    try {
      const session = await openTeleprompterPipWindow({
        title: scriptTitle ? `${scriptTitle} — ${t('app.name')}` : t('pip.windowTitle'),
        width: 520,
        height: 220,
        onClose: () => setPipSession(null),
      });
      if (!session) {
        setPipNotice(t('teleprompter.pipUnsupportedNotice'));
        return;
      }
      setPipSession(session);
    } catch (err) {
      setPipNotice(
        t('teleprompter.pipFailedNotice', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };

  const handleSelectNote = (id: string) => {
    setSelectedNoteId(id);
    if (id === '__custom__') return;
    const found = notes.find((n) => n.id === id);
    if (found) {
      setScriptTitle(found.title);
      setScriptText(found.finalScript);
      setLanguage(found.language);
    }
  };

  const speakableList = useMemo(
    () => segments.filter((s) => s.speakable),
    [segments],
  );
  const currentSpeakablePos = Math.max(
    0,
    speakableList.findIndex((s) => s.index === currentIndex),
  );
  const currentLine = segments[currentIndex]?.text ?? '';
  const nextSpeakableLine = speakableList[currentSpeakablePos + 1]?.text ?? '';

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      {/* Control Card */}
      <div className="space-y-2 rounded-[8px] border border-[#1a2332]/12 bg-white p-2.5">
        <div className="flex items-center gap-1.5">
          <select
            aria-label={t('teleprompter.selectScript')}
            value={selectedNoteId}
            onChange={(e) => handleSelectNote(e.target.value)}
            className="min-w-0 flex-1 truncate rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/60 px-2 py-1.5 text-xs font-semibold text-[#1a2332]"
          >
            {notes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.title} ({n.language})
              </option>
            ))}
            <option value="__custom__">{t('teleprompter.customScriptOption')}</option>
          </select>

          <button
            type="button"
            onClick={() => setShowEditor((v) => !v)}
            title={t('teleprompter.editScript')}
            aria-label={t('teleprompter.editScript')}
            className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] border ${
              showEditor
                ? 'border-[#2d8b8b] bg-[#f1faee] text-[#237171]'
                : 'border-[#1a2332]/15 bg-white text-[#4a5b6c] hover:bg-[#f1faee]'
            }`}
          >
            <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Tracking + Pop Out PiP */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={toggleTracking}
            className={`inline-flex items-center gap-1.5 rounded-[6px] px-3 py-1.5 text-xs font-semibold text-white transition ${
              isListening
                ? 'bg-[#c93b3b] hover:bg-[#a82e2e]'
                : 'bg-[#2d8b8b] hover:bg-[#237171]'
            }`}
          >
            {isListening ? (
              <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Mic className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>
              {isListening ? t('teleprompter.stopTracking') : t('teleprompter.startTracking')}
            </span>
          </button>

          <button
            type="button"
            onClick={() => void togglePip()}
            className={`ml-auto inline-flex items-center gap-1.5 rounded-[6px] px-2.5 py-1.5 text-[11px] font-semibold transition ${
              pipSession
                ? 'bg-[#2d8b8b] text-white hover:bg-[#237171]'
                : 'bg-[#1a2332] text-[#f1faee] hover:bg-[#243247]'
            }`}
          >
            {pipSession ? (
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <PictureInPicture2 className="h-3.5 w-3.5 text-[#a8dadc]" aria-hidden="true" />
            )}
            <span>
              {pipSession ? t('teleprompter.closePopOutBtn') : t('teleprompter.popOutBtn')}
            </span>
          </button>
        </div>

        {/* Mode, Language, Theme & Controls */}
        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
          <div className="inline-flex overflow-hidden rounded-[5px] border border-[#1a2332]/15 bg-[#f1faee]/60">
            <button
              type="button"
              onClick={() => {
                setTrackingMode('presentation');
                onUpdateSettings({ teleprompterTrackingMode: 'presentation' });
              }}
              className={`px-2 py-1 font-semibold ${
                trackingMode === 'presentation'
                  ? 'bg-[#1a2332] text-white'
                  : 'text-[#4a5b6c] hover:text-[#1a2332]'
              }`}
            >
              {t('teleprompter.modePresentation')}
            </button>
            <button
              type="button"
              onClick={() => {
                setTrackingMode('strict_lock');
                onUpdateSettings({ teleprompterTrackingMode: 'strict_lock' });
              }}
              className={`px-2 py-1 font-semibold ${
                trackingMode === 'strict_lock'
                  ? 'bg-[#1a2332] text-white'
                  : 'text-[#4a5b6c] hover:text-[#1a2332]'
              }`}
            >
              {t('teleprompter.modeStrict')}
            </button>
          </div>

          <select
            aria-label={t('studio.speakingLanguage')}
            value={language}
            onChange={(e) => setLanguage(e.target.value as Language)}
            className="rounded-[5px] border border-[#1a2332]/15 bg-white px-1.5 py-1 font-medium text-[#1a2332]"
          >
            <option value="en">EN</option>
            <option value="ja">JA</option>
            <option value="zh-Hant">繁中</option>
            <option value="zh-Hans">简中</option>
          </select>

          <select
            aria-label={t('teleprompter.themeLabel')}
            value={theme}
            onChange={(e) => {
              const next = e.target.value as TeleprompterTheme;
              setTheme(next);
              onUpdateSettings({ teleprompterTheme: next });
            }}
            className="rounded-[5px] border border-[#1a2332]/15 bg-white px-1.5 py-1 font-medium text-[#1a2332]"
          >
            <option value="navy">{t('teleprompter.themeNavy')}</option>
            <option value="contrast">{t('teleprompter.themeContrast')}</option>
            <option value="warm">{t('teleprompter.themeWarm')}</option>
            <option value="seafoam">{t('teleprompter.themeSeafoam')}</option>
          </select>

          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                const next = Math.max(16, fontSize - 2);
                setFontSize(next);
                onUpdateSettings({ teleprompterFontSize: next });
              }}
              className="rounded-[4px] border border-[#1a2332]/15 px-1.5 py-0.5 font-semibold text-[#1a2332] hover:bg-[#f1faee]"
            >
              A-
            </button>
            <button
              type="button"
              onClick={() => {
                const next = Math.min(44, fontSize + 2);
                setFontSize(next);
                onUpdateSettings({ teleprompterFontSize: next });
              }}
              className="rounded-[4px] border border-[#1a2332]/15 px-1.5 py-0.5 font-semibold text-[#1a2332] hover:bg-[#f1faee]"
            >
              A+
            </button>
            <button
              type="button"
              onClick={() => {
                const next = !mirrored;
                setMirrored(next);
                onUpdateSettings({ teleprompterMirror: next });
              }}
              title={t('teleprompter.mirror')}
              aria-label={t('teleprompter.mirror')}
              className={`rounded-[4px] border p-1 ${
                mirrored
                  ? 'border-[#2d8b8b] bg-[#f1faee] text-[#237171]'
                  : 'border-[#1a2332]/15 text-[#4a5b6c]'
              }`}
            >
              <FlipHorizontal2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Scroll Offset, Auto-Scroll Fallback & STT Selector */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#1a2332]/8 pt-1.5 text-[10px] text-[#4a5b6c]">
          <label className="flex items-center gap-1.5">
            <span>{t('teleprompter.scrollOffset')}</span>
            <input
              type="range"
              min={8}
              max={48}
              step={2}
              value={scrollOffsetPct}
              onChange={(e) => setScrollOffsetPct(Number(e.target.value))}
              className="h-1.5 w-16 accent-[#2d8b8b]"
            />
            <span className="font-mono tabular-nums">{scrollOffsetPct}%</span>
          </label>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                if (isListening) stopTracking();
                setAutoScroll((v) => !v);
              }}
              className={`rounded-[4px] border px-1.5 py-0.5 font-semibold transition ${
                autoScroll && !isListening
                  ? 'border-[#2d8b8b] bg-[#2d8b8b] text-white'
                  : 'border-[#1a2332]/15 bg-white text-[#4a5b6c] hover:bg-[#f1faee]'
              }`}
            >
              {t('teleprompter.autoScroll')}
            </button>
            {autoScroll && !isListening && (
              <select
                aria-label={t('teleprompter.autoScrollWpm')}
                value={autoScrollWpm}
                onChange={(e) => setAutoScrollWpm(Number(e.target.value))}
                className="rounded-[4px] border border-[#1a2332]/15 bg-white px-1 py-0.5 font-mono text-[10px] text-[#1a2332]"
              >
                <option value={90}>90 WPM</option>
                <option value={120}>120 WPM</option>
                <option value={150}>150 WPM</option>
                <option value={180}>180 WPM</option>
              </select>
            )}
          </div>

          <label className="flex items-center gap-1">
            <Cpu className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
            <select
              aria-label={t('teleprompter.sttEngineLabel')}
              value={sttChoice}
              onChange={(e) => {
                const next = e.target.value as SttEngineChoice;
                setSttChoice(next);
                onUpdateSettings({ sttEngine: next });
              }}
              className="rounded-[4px] border border-[#1a2332]/15 bg-white px-1.5 py-0.5 text-[10px] font-medium text-[#1a2332]"
            >
              <option value="auto">
                {modelStatus.state === 'ready'
                  ? t('teleprompter.sttSenseVoice')
                  : t('teleprompter.sttWebSpeech')}
              </option>
              <option value="sensevoice_wasm">{t('teleprompter.sttSenseVoice')}</option>
              <option value="web_speech">{t('teleprompter.sttWebSpeech')}</option>
            </select>
          </label>
        </div>

        {showEditor && (
          <textarea
            rows={5}
            value={scriptText}
            onChange={(e) => {
              setSelectedNoteId('__custom__');
              setScriptText(e.target.value);
            }}
            placeholder={t('teleprompter.pastePlaceholder')}
            className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/40 p-2 text-xs leading-relaxed text-[#1a2332]"
          />
        )}
      </div>

      {/* Notices */}
      {pipNotice && (
        <div className="flex items-start gap-2 rounded-[7px] border border-[#b8732a]/35 bg-[#fdf5eb] px-2.5 py-1.5 text-[10.5px] text-[#8f5414]">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{pipNotice}</span>
        </div>
      )}
      {sttNotice && (
        <div className="flex items-center justify-between gap-2 rounded-[7px] border border-[#b8732a]/35 bg-[#fdf5eb] px-2.5 py-1.5 text-[10.5px] text-[#8f5414]">
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{sttNotice}</span>
          </span>
          {modelStatus.state !== 'ready' && (
            <button
              type="button"
              onClick={onOpenOfflineSettings}
              className="shrink-0 font-semibold underline"
            >
              {t('teleprompter.downloadOfflineLink')}
            </button>
          )}
        </div>
      )}
      {pipSession && (
        <div className="flex items-center justify-between gap-2 rounded-[7px] border border-[#2d8b8b]/30 bg-[#f1faee] px-2.5 py-1.5 text-[10.5px] text-[#237171]">
          <span className="flex items-center gap-1.5 font-medium">
            <PictureInPicture2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t('teleprompter.pipActiveBanner')}</span>
          </span>
          <button
            type="button"
            onClick={() => {
              pipSession.close();
              setPipSession(null);
            }}
            className="shrink-0 rounded bg-[#2d8b8b] px-2 py-0.5 text-[10px] font-semibold text-white"
          >
            {t('common.close')}
          </button>
        </div>
      )}

      {/* Tracking Status & Undo Jump Bar */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-[7px] border border-[#1a2332]/12 bg-white px-2.5 py-1.5 text-[10.5px]">
        <div className="flex flex-wrap items-center gap-1.5">
          {trackingState === 'tracking' ? (
            <span className="inline-flex items-center gap-1 font-semibold text-[#237171]">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              {t('teleprompter.stateTracking')}
            </span>
          ) : (
            <span className="rounded bg-[#fdf5eb] px-1.5 py-0.5 font-semibold text-[#8f5414]">
              {trackingState === 'relocking'
                ? t('teleprompter.stateRelocking')
                : t('teleprompter.stateOffScript')}
            </span>
          )}
          <span className="font-mono text-[10px] tabular-nums text-[#4a5b6c]">
            {speakableCount > 0 ? `${currentSpeakablePos + 1}/${speakableCount}` : '0/0'} · e#{jumpEpoch}
            {confidence < 1 ? ` · ${Math.round(confidence * 100)}%` : ''}
          </span>
          {deltaBadge !== null && Math.abs(deltaBadge) >= 2 && (
            <span className="rounded bg-[#a8dadc]/40 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#237171]">
              {deltaBadge > 0
                ? t('teleprompter.caughtUpBadge', { count: deltaBadge })
                : t('teleprompter.steppedBackBadge', { count: Math.abs(deltaBadge) })}
            </span>
          )}
          {annotationCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded bg-[#f1faee] px-1.5 py-0.5 text-[10px] text-[#4a5b6c]">
              {isListening ? (
                <EyeOff className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
              ) : (
                <Bookmark className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
              )}
              <span>
                {isListening
                  ? t('teleprompter.skippingAnnotations', { count: annotationCount })
                  : t('teleprompter.annotationsCount', { count: annotationCount })}
              </span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {undoInfo && (
            <button
              type="button"
              onClick={handleUndoJump}
              className="inline-flex items-center gap-1 rounded-[4px] border border-[#2d8b8b]/40 bg-[#f1faee] px-1.5 py-0.5 text-[10px] font-semibold text-[#237171] hover:bg-[#a8dadc]/40"
            >
              <Undo2 className="h-3 w-3" aria-hidden="true" />
              <span>{t('teleprompter.undoJump')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => handleJump(speakableList[0]?.index ?? 0)}
            title={t('teleprompter.restart')}
            aria-label={t('teleprompter.restart')}
            className="rounded-[4px] border border-[#1a2332]/15 p-1 text-[#4a5b6c] hover:bg-[#f1faee]"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => stepSpeakable(-1)}
            aria-label={t('teleprompter.prevCue')}
            className="rounded-[4px] border border-[#1a2332]/15 p-1 text-[#1a2332] hover:bg-[#f1faee]"
          >
            <ChevronUp className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => stepSpeakable(1)}
            aria-label={t('teleprompter.nextCue')}
            className="rounded-[4px] border border-[#1a2332]/15 p-1 text-[#1a2332] hover:bg-[#f1faee]"
          >
            <ChevronDown className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Main Script Scroll Stage */}
      <div
        ref={stageScrollRef}
        className={`relative min-h-0 flex-1 overflow-y-auto rounded-[10px] border p-3 ${THEME_STAGE_CLASSES[theme]}`}
      >
        {segments.length === 0 ? (
          <p className="py-12 text-center text-xs opacity-70">{t('teleprompter.emptyScript')}</p>
        ) : (
          <div className={`space-y-2 ${mirrored ? '-scale-x-100' : ''}`}>
            {segments.map((seg) => {
              if (!seg.speakable) {
                const isHeading = seg.kind === 'heading';
                return (
                  <div
                    key={seg.index}
                    className={`flex items-center gap-1.5 rounded-[5px] border border-dashed px-2.5 py-1 text-[10.5px] ${
                      isHeading
                        ? 'border-[#a8dadc]/30 bg-white/5 font-heading font-semibold uppercase tracking-wide text-[#a8dadc]/90'
                        : 'border-[#f5c78b]/30 bg-[#b8732a]/12 italic text-[#f5c78b]/90'
                    }`}
                  >
                    {isHeading ? (
                      <Bookmark className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
                    ) : (
                      <Info className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{seg.text}</span>
                    <span className="shrink-0 text-[9px] not-italic opacity-70">
                      {isHeading ? t('teleprompter.headingTag') : t('teleprompter.cueTag')}
                    </span>
                  </div>
                );
              }

              const isCurrent = seg.index === currentIndex;
              const isPast = seg.index < currentIndex;
              const displayFontSize = isCurrent
                ? fontSize
                : Math.max(13, Math.round(fontSize * 0.8));

              return (
                <button
                  key={seg.index}
                  ref={(el) => {
                    lineRefs.current[seg.index] = el;
                  }}
                  type="button"
                  onClick={() => handleJump(seg.index)}
                  style={{ fontSize: `${displayFontSize}px` }}
                  className={`block w-full rounded-[7px] border-l-[3px] px-3 py-2 text-left transition ${
                    isCurrent
                      ? `${THEME_ACTIVE_LINE_CLASSES[theme]} font-heading font-semibold leading-snug shadow-sm`
                      : isPast
                        ? 'border-transparent leading-relaxed opacity-40 hover:opacity-75'
                        : 'border-transparent leading-relaxed opacity-75 hover:bg-white/5 hover:opacity-100'
                  }`}
                >
                  {isCurrent
                    ? renderProgressHighlighted(
                        seg.text,
                        intraProgress,
                        isListening,
                        THEME_ACCENT_TEXT[theme],
                      )
                    : seg.text}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Heard / Keyboard Strip */}
      <div className="rounded-[6px] border border-[#1a2332]/10 bg-white px-2.5 py-1.5 text-[10.5px] text-[#4a5b6c]">
        <p className="truncate">
          {heardText
            ? `${t('teleprompter.heardLabel')}: "${heardText}"`
            : t('teleprompter.keyboardHint')}
        </p>
      </div>

      {/* Synchronized Document Picture-in-Picture Portal */}
      {pipSession &&
        createPortal(
          <PipTeleprompterView
            currentLine={currentLine}
            nextLine={nextSpeakableLine}
            currentIndex={currentSpeakablePos}
            totalLines={speakableCount}
            fontSize={Math.max(18, fontSize)}
            scrollOffsetPct={scrollOffsetPct}
            mirrored={mirrored}
            theme={theme}
            isListening={isListening}
            trackingState={trackingState}
            intraProgress={intraProgress}
            onPrev={() => stepSpeakable(-1)}
            onNext={() => stepSpeakable(1)}
            onToggleListening={toggleTracking}
            onToggleMirror={() => {
              const next = !mirrored;
              setMirrored(next);
              onUpdateSettings({ teleprompterMirror: next });
            }}
            onFontSizeDelta={(delta) => {
              const next = Math.max(18, Math.min(44, fontSize + delta));
              setFontSize(next);
              onUpdateSettings({ teleprompterFontSize: next });
            }}
            onClose={() => {
              pipSession.close();
              setPipSession(null);
            }}
          />,
          pipSession.container,
        )}
    </div>
  );
};
