import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  FlipHorizontal2,
  Loader2,
  Mic,
  MicOff,
  RotateCcw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { apiClient } from '@/api/client';
import { useI18n } from '@/i18n';
import type {
  AIMode,
  SpeakingLanguage,
  TeleprompterOpenTarget,
  TeleprompterSentence,
  TeleprompterWsMessage,
} from '@/types/api';
import {
  createLiveAudioTap,
  type LiveAudioMode,
  type LiveAudioTapHandle,
} from '@/utils/liveAudioCapture';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function toBcp47(lang: SpeakingLanguage): string {
  switch (lang) {
    case 'ja':
      return 'ja-JP';
    case 'zh-Hant':
      return 'zh-TW';
    case 'zh-Hans':
      return 'zh-CN';
    case 'en':
    default:
      return 'en-US';
  }
}

interface TeleprompterViewProps {
  target: TeleprompterOpenTarget | null;
  aiMode?: AIMode;
  teleprompterProvider?: 'local' | 'gemini';
  availableNotes?: { id: string; title: string; date: string; language: SpeakingLanguage }[];
  onSelectNoteForPrompter?: (noteId: string) => void;
  onExit: () => void;
}

type PromptTheme = 'navy' | 'contrast' | 'warm' | 'seafoam';
type TrackingState = 'tracking' | 'off_script' | 'relocking';
type TrackingMode = 'presentation' | 'strict_lock';

const YAML_FRONTMATTER_RE = /^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/;
const HR_LINE_RE = /^(?:---|\*\*\*|___)\s*$/;
const MD_HEADING_RE = /^#{1,6}\s+(.+)$/;
const BOLD_ONLY_RE = /^(?:\*\*([^*\r\n]+?)\*\*|__([^_\r\n]+?)__)$/;
const WHOLE_LINE_CUE_RE =
  /^(?:\[[^[\]\r\n]+\]|\([^()\r\n]+\)|【[^【】\r\n]+】|（[^（）\r\n]+）)$/;
const CUE_PREFIX_RE =
  /^(?:cue|hint|tip|note|visual|slide|b-?roll|stage\s+direction|tone|delivery|pacing)\s*[:：]|^(?:提示|備註|备注|演出|ヒント|メモ|スライド)\s*[:：]/i;
const STRUCTURAL_LABEL_RE =
  /^(?:(?:section|part|slide|chapter|act|scene)\s+[0-9]+(?:\.[0-9]+)?\s*[:：\-–—・]|第\s*[0-9０-９一二三四五六七八九十百]+\s*[章節节段幕回部編编]\s*[:：\-–—・]|(?:パート|スライド)\s*[0-9０-９一二三四五六七八九十]+\s*[:：\-–—・])/i;
const INLINE_CUE_RE =
  /\[[^[\]\r\n]{1,60}\]|【[^【】\r\n]{1,60}】|\([^()\r\n]{1,40}\)|（[^（）\r\n]{1,40}）/g;
const INLINE_BOLD_STAR_RE = /\*\*([^*\r\n]+?)\*\*/g;
const INLINE_BOLD_UNDER_RE = /__([^_\r\n]+?)__/g;
const LIST_PREFIX_RE = /^(?:[-*+]|\d+\.)\s+/;
const HAS_WORD_TOKEN_RE = /[a-z0-9\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]/i;
const SENT_END_RE = /([.!?。！？]+)(["”’')）」』】]*)/g;

function splitProseSentences(proseLine: string): string[] {
  const parts: string[] = [];
  let start = 0;
  const length = proseLine.length;
  SENT_END_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SENT_END_RE.exec(proseLine)) !== null) {
    const punct = m[1];
    const end = m.index + m[0].length;
    const isCjkEnd = /[。！？]/.test(punct);
    const hasWsOrEof = end >= length || /\s/.test(proseLine[end]);
    if (!isCjkEnd && !hasWsOrEof) {
      continue;
    }
    const chunk = proseLine.slice(start, end).trim();
    if (chunk) parts.push(chunk);
    start = end;
  }
  const tail = proseLine.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function stripInlineBold(text: string): string {
  return text.replace(INLINE_BOLD_STAR_RE, '$1').replace(INLINE_BOLD_UNDER_RE, '$1');
}

function stripInlineCues(text: string): string {
  return text
    .replace(INLINE_CUE_RE, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/\s+([,.!?;:。！？、；：])/g, '$1');
}

function splitSentencesLocal(text: string): TeleprompterSentence[] {
  const body = text.replace(YAML_FRONTMATTER_RE, '').trim();
  if (!body) return [];

  const rawItems: Array<{ text: string; kind: 'spoken' | 'heading' | 'cue'; speakable: boolean }> =
    [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || HR_LINE_RE.test(line)) continue;

    const mdHeading = MD_HEADING_RE.exec(line);
    if (mdHeading) {
      const inner = mdHeading[1].trim();
      const boldWrap = BOLD_ONLY_RE.exec(inner);
      const headingText = stripInlineBold(boldWrap ? (boldWrap[1] ?? boldWrap[2] ?? inner) : inner).trim();
      if (headingText) {
        rawItems.push({ text: headingText, kind: 'heading', speakable: false });
      }
      continue;
    }

    if (line.startsWith('>')) {
      const noteText = line.replace(/^>\s*/, '').trim();
      if (noteText) {
        rawItems.push({ text: noteText, kind: 'cue', speakable: false });
      }
      continue;
    }

    if (WHOLE_LINE_CUE_RE.test(line) || CUE_PREFIX_RE.test(line)) {
      rawItems.push({ text: line, kind: 'cue', speakable: false });
      continue;
    }

    const boldMatch = BOLD_ONLY_RE.exec(line);
    if (boldMatch) {
      const titleText = (boldMatch[1] ?? boldMatch[2] ?? '').trim();
      if (titleText) {
        rawItems.push({ text: titleText, kind: 'heading', speakable: false });
      }
      continue;
    }

    const strippedBullet = line.replace(LIST_PREFIX_RE, '').trim();
    if (
      strippedBullet.length <= 60 &&
      STRUCTURAL_LABEL_RE.test(strippedBullet) &&
      !/[.!?。！？].+\S/.test(strippedBullet)
    ) {
      rawItems.push({ text: stripInlineBold(strippedBullet), kind: 'heading', speakable: false });
      continue;
    }

    const proseLine = stripInlineBold(strippedBullet);
    if (!proseLine) continue;
    const parts = splitProseSentences(proseLine);
    for (const part of parts) {
      const sent = part.trim();
      if (!sent) continue;
      if (WHOLE_LINE_CUE_RE.test(sent) || CUE_PREFIX_RE.test(sent)) {
        rawItems.push({ text: sent, kind: 'cue', speakable: false });
        continue;
      }
      const matchText = stripInlineCues(sent);
      if (!matchText || !HAS_WORD_TOKEN_RE.test(matchText)) {
        rawItems.push({ text: sent, kind: 'cue', speakable: false });
        continue;
      }
      rawItems.push({ text: sent, kind: 'spoken', speakable: true });
    }
  }

  if (rawItems.length === 0) return [];
  const hasSpeakable = rawItems.some((item) => item.speakable);
  return rawItems.map((item, index) => ({
    index,
    text: item.text,
    kind: item.kind,
    speakable: hasSpeakable ? item.speakable : true,
  }));
}

function isSpeakableSentence(seg: TeleprompterSentence | undefined): boolean {
  if (!seg) return false;
  if (typeof seg.speakable === 'boolean') return seg.speakable;
  return seg.kind !== 'heading' && seg.kind !== 'cue';
}

function getFirstSpeakableIndex(items: TeleprompterSentence[]): number {
  const found = items.findIndex((s) => isSpeakableSentence(s));
  return found >= 0 ? found : 0;
}

function snapToSpeakableIndex(items: TeleprompterSentence[], idx: number): number {
  if (items.length === 0) return 0;
  const clamped = Math.max(0, Math.min(items.length - 1, idx));
  for (let i = clamped; i < items.length; i++) {
    if (isSpeakableSentence(items[i])) return i;
  }
  for (let i = clamped - 1; i >= 0; i--) {
    if (isSpeakableSentence(items[i])) return i;
  }
  return clamped;
}

function getNextSpeakableIndex(items: TeleprompterSentence[], fromIdx: number): number {
  if (items.length === 0) return 0;
  for (let i = Math.max(0, fromIdx + 1); i < items.length; i++) {
    if (isSpeakableSentence(items[i])) return i;
  }
  return snapToSpeakableIndex(items, fromIdx);
}

function getPrevSpeakableIndex(items: TeleprompterSentence[], fromIdx: number): number {
  if (items.length === 0) return 0;
  for (let i = Math.min(items.length - 1, fromIdx - 1); i >= 0; i--) {
    if (isSpeakableSentence(items[i])) return i;
  }
  return snapToSpeakableIndex(items, fromIdx);
}

function toLiveAudioMode(engine: string): LiveAudioMode | null {
  const norm = engine.toLowerCase();
  if (norm.includes('gemini')) return 'gemini-live';
  if (norm.includes('sensevoice')) return 'local-sensevoice';
  if (norm.includes('whisper')) return 'local-whisper-tiny';
  return null;
}

function formatTrackerEngineLabel(
  engine: string,
  t: (key: string) => string,
): string {
  const norm = engine.toLowerCase();
  if (norm.includes('gemini')) return t('teleprompter.engineGeminiLive');
  if (norm.includes('speech')) return t('teleprompter.engineWebSpeech');
  if (norm.includes('sensevoice')) return t('teleprompter.engineLocalSenseVoice');
  return t('teleprompter.engineLocalWhisper');
}

export const TeleprompterView: React.FC<TeleprompterViewProps> = ({
  target,
  aiMode = 'local',
  teleprompterProvider,
  availableNotes = [],
  onSelectNoteForPrompter,
  onExit,
}) => {
  const { t } = useI18n();

  const webSpeechSupported = useMemo(() => Boolean(getSpeechRecognitionCtor()), []);
  const preferCloudLive =
    aiMode === 'cloud' || (aiMode === 'hybrid' && teleprompterProvider === 'gemini');

  const initialLocalSentences = useMemo(
    () => (target ? splitSentencesLocal(target.script) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const initialFirstSpeakable = useMemo(
    () => getFirstSpeakableIndex(initialLocalSentences),
    [initialLocalSentences],
  );
  const [sentences, setSentences] = useState<TeleprompterSentence[]>(initialLocalSentences);
  const [currentIndex, setCurrentIndex] = useState(initialFirstSpeakable);
  const [nextIndex, setNextIndex] = useState(() =>
    getNextSpeakableIndex(initialLocalSentences, initialFirstSpeakable),
  );
  const [showAnnotationsWhileTracking, setShowAnnotationsWhileTracking] = useState(false);
  const [engineName, setEngineName] = useState(
    preferCloudLive ? 'gemini_live' : 'local-sensevoice',
  );
  // Default Local mode to offline whisper-tiny (privacy-safe); Web Speech API is explicit opt-in
  const [localInputMode, setLocalInputMode] = useState<'speech_api' | 'whisper_pcm'>('whisper_pcm');
  const [heardText, setHeardText] = useState('');
  const [interimHeardText, setInterimHeardText] = useState('');
  const [trackerStatus, setTrackerStatus] = useState<'idle' | 'warming' | 'listening' | 'error'>(
    'idle',
  );
  const [trackerStatusMessage, setTrackerStatusMessage] = useState<string | null>(null);
  const [trackerError, setTrackerError] = useState<string | null>(null);
  const [isSpeechDetected, setIsSpeechDetected] = useState(false);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [isListening, setIsListening] = useState(false);
  const [trackingState, setTrackingState] = useState<TrackingState>('tracking');
  const [trackingMode, setTrackingMode] = useState<TrackingMode>('presentation');
  const [undoJumpTarget, setUndoJumpTarget] = useState<{
    fromIndex: number;
    toIndex: number;
  } | null>(null);
  const [directionPill, setDirectionPill] = useState<{
    delta: number;
  } | null>(null);
  const [intraProgress, setIntraProgress] = useState(0);
  const [showControls, setShowControls] = useState(true);

  // Readability controls
  const [fontSizePx, setFontSizePx] = useState(44);
  const [lineSpacing, setLineSpacing] = useState(1.65);
  const [columnWidthPct, setColumnWidthPct] = useState(70);
  const [theme, setTheme] = useState<PromptTheme>('navy');
  const [mirrorFlip, setMirrorFlip] = useState(false);
  const [autoScroll, setAutoScroll] = useState(false);
  const [autoScrollWpm, setAutoScrollWpm] = useState(120);

  const wsRef = useRef<WebSocket | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const isListeningRef = useRef(false);
  const usingSpeechApiRef = useRef(false);
  const tapRef = useRef<LiveAudioTapHandle | null>(null);
  const activeModeRef = useRef<LiveAudioMode>(
    preferCloudLive ? 'gemini-live' : 'local-sensevoice',
  );
  const lastLevelUpdateRef = useRef(0);
  const trackerStatusRef = useRef<'idle' | 'warming' | 'listening' | 'error'>('idle');
  const lastTranscriptSentRef = useRef('');
  const lastTranscriptTimeRef = useRef(0);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const activeLineRef = useRef<HTMLButtonElement | null>(null);
  const autoScrollTimerRef = useRef<number | null>(null);
  const jumpEpochRef = useRef(0);
  const undoTimerRef = useRef<number | null>(null);
  const directionTimerRef = useRef<number | null>(null);
  const manualCooldownUntilRef = useRef(0);

  const clearUndoJump = useCallback(() => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setUndoJumpTarget(null);
  }, []);

  const showDirectionPill = useCallback((delta: number) => {
    if (delta === 0) return;
    if (directionTimerRef.current !== null) {
      window.clearTimeout(directionTimerRef.current);
    }
    setDirectionPill({ delta });
    directionTimerRef.current = window.setTimeout(() => {
      directionTimerRef.current = null;
      setDirectionPill(null);
    }, 1500);
  }, []);

  const language: SpeakingLanguage = target?.language ?? 'en';

  // Prepare teleprompter session on mount/target change
  useEffect(() => {
    if (!target || !target.script.trim()) return;
    const localSplit = splitSentencesLocal(target.script);
    const localStart = getFirstSpeakableIndex(localSplit);
    setSentences(localSplit);
    setCurrentIndex(localStart);
    setNextIndex(getNextSpeakableIndex(localSplit, localStart));
    setHeardText('');
    setInterimHeardText('');
    setFallbackNotice(null);
    setTrackerError(null);
    setTrackerStatus('idle');
    setTrackerStatusMessage(null);
    setTrackingState('tracking');
    clearUndoJump();
    jumpEpochRef.current = 0;

    let cancelled = false;
    apiClient
      .prepareTeleprompter({
        text: target.script,
        language: target.language,
        source_id: target.note_id,
      })
      .then((res) => {
        if (cancelled) return;
        if (Array.isArray(res.sentences) && res.sentences.length > 0) {
          setSentences(res.sentences);
          const apiStart =
            typeof res.initial_index === 'number'
              ? snapToSpeakableIndex(res.sentences, res.initial_index)
              : getFirstSpeakableIndex(res.sentences);
          setCurrentIndex(apiStart);
          setNextIndex(getNextSpeakableIndex(res.sentences, apiStart));
        }
        if (res.engine) setEngineName(res.engine);
      })
      .catch(() => {
        // Keep local sentence segmentation smoothly if backend unavailable
      });

    return () => {
      cancelled = true;
      apiClient.stopTeleprompter().catch(() => {});
    };
  }, [clearUndoJump, target]);

  const stopSpeechRecognition = useCallback(() => {
    usingSpeechApiRef.current = false;
    if (recognitionRef.current) {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        // ignore
      }
    }
  }, []);

  const stopPcmStreaming = useCallback((shouldFlush = false) => {
    if (tapRef.current) {
      const tap = tapRef.current;
      tapRef.current = null;
      if (shouldFlush) {
        tap.flush();
      }
      tap.stop();
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((tr) => tr.stop());
      mediaStreamRef.current = null;
    }
    setIsSpeechDetected(false);
  }, []);

  const stopVoiceTracking = useCallback(
    (preserveError = false) => {
      isListeningRef.current = false;
      setIsListening(false);
      setIsSpeechDetected(false);
      stopSpeechRecognition();
      stopPcmStreaming(true);
      if (!preserveError) {
        setTrackerStatus('idle');
        setTrackerStatusMessage(null);
      }
      if (wsRef.current) {
        const ws = wsRef.current;
        wsRef.current = null;
        try {
          ws.onclose = null;
          ws.onerror = null;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'stop' }));
          }
          ws.close();
        } catch {
          // ignore
        }
      }
    },
    [stopPcmStreaming, stopSpeechRecognition],
  );

  useEffect(() => {
    trackerStatusRef.current = trackerStatus;
  }, [trackerStatus]);

  useEffect(() => {
    return () => {
      stopVoiceTracking();
      if (autoScrollTimerRef.current) window.clearInterval(autoScrollTimerRef.current);
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      if (directionTimerRef.current !== null) window.clearTimeout(directionTimerRef.current);
    };
  }, [stopVoiceTracking]);

  const startPcmStreaming = useCallback(
    async (ws: WebSocket, initialMode: LiveAudioMode) => {
      if (tapRef.current) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        setTrackerError(t('teleprompter.micDenied'));
        setTrackerStatus('error');
        return;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      if (wsRef.current !== ws || !isListeningRef.current) {
        stream.getTracks().forEach((tr) => tr.stop());
        return;
      }
      mediaStreamRef.current = stream;
      activeModeRef.current = initialMode;

      const tap = createLiveAudioTap(stream, {
        mode: initialMode,
        profile: initialMode === 'gemini-live' ? 'teleprompter' : 'teleprompter-sliding',
        onChunk: (wavBuffer) => {
          if (wsRef.current === ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 256_000) {
            ws.send(wavBuffer);
          }
        },
        onPauseFlush: () => {
          if (
            wsRef.current === ws &&
            ws.readyState === WebSocket.OPEN &&
            activeModeRef.current === 'gemini-live'
          ) {
            ws.send(JSON.stringify({ type: 'flush' }));
          }
        },
        onLevel: (_rms, _threshold, isSpeech) => {
          const now = Date.now();
          if (now - lastLevelUpdateRef.current >= 120) {
            lastLevelUpdateRef.current = now;
            setIsSpeechDetected(isSpeech);
          }
        },
      });
      tapRef.current = tap;
    },
    [t],
  );

  const startSpeechApi = useCallback(
    (ws: WebSocket): boolean => {
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) return false;
      try {
        const rec = new Ctor();
        rec.continuous = true;
        rec.interimResults = true;
        rec.lang = toBcp47(language);
        usingSpeechApiRef.current = true;
        lastTranscriptSentRef.current = '';
        lastTranscriptTimeRef.current = 0;

        rec.onresult = (event) => {
          if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
          const startIdx = Math.max(0, event.resultIndex);
          const parts: string[] = [];
          let anyFinal = false;
          for (let i = startIdx; i < event.results.length; i++) {
            const alt = event.results[i]?.[0]?.transcript;
            if (alt) parts.push(alt);
            if (event.results[i]?.isFinal) anyFinal = true;
          }
          const combined = parts.join(' ').trim();
          if (!combined) return;
          if (anyFinal) {
            setHeardText(combined);
            setInterimHeardText('');
          } else {
            setInterimHeardText(combined);
          }
          setEngineName('web_speech_api');
          setTrackerStatus('listening');

          const now = Date.now();
          if (
            combined !== lastTranscriptSentRef.current &&
            now - lastTranscriptTimeRef.current >= 140
          ) {
            lastTranscriptSentRef.current = combined;
            lastTranscriptTimeRef.current = now;
            ws.send(JSON.stringify({ type: 'transcript', text: combined }));
          }
        };

        rec.onerror = (event) => {
          const fatalErrors = new Set([
            'not-allowed',
            'service-not-allowed',
            'network',
            'audio-capture',
            'language-not-supported',
          ]);
          if (fatalErrors.has(event.error) && usingSpeechApiRef.current) {
            stopSpeechRecognition();
            setFallbackNotice(t('teleprompter.webSpeechFallbackNotice'));
            setLocalInputMode('whisper_pcm');
            setEngineName('local_whisper_tiny');
            if (wsRef.current === ws && isListeningRef.current) {
              startPcmStreaming(ws, 'local-whisper-tiny').catch(() => {
                setTrackerError(t('teleprompter.micDenied'));
                setTrackerStatus('error');
              });
            }
          }
        };

        rec.onend = () => {
          if (
            usingSpeechApiRef.current &&
            isListeningRef.current &&
            wsRef.current === ws &&
            recognitionRef.current === rec
          ) {
            try {
              rec.start();
            } catch {
              // ignore restart race
            }
          }
        };

        recognitionRef.current = rec;
        rec.start();
        setEngineName('web_speech_api');
        setTrackerStatus('listening');
        return true;
      } catch {
        stopSpeechRecognition();
        return false;
      }
    },
    [language, startPcmStreaming, stopSpeechRecognition, t],
  );

  const startVoiceTracking = async () => {
    if (sentences.length === 0) return;
    stopVoiceTracking();
    setFallbackNotice(null);
    setTrackerError(null);
    setHeardText('');
    setInterimHeardText('');
    setTrackerStatus('warming');
    setTrackerStatusMessage(null);
    setTrackingState('tracking');
    clearUndoJump();
    try {
      const ws = new WebSocket(apiClient.getTeleprompterWsUrl());
      wsRef.current = ws;
      isListeningRef.current = true;

      ws.onopen = () => {
        const startIdx = snapToSpeakableIndex(sentences, currentIndex);
        ws.send(
          JSON.stringify({
            type: 'init',
            sentences: sentences.map((s) => ({
              index: s.index,
              text: s.text,
              kind: s.kind ?? 'spoken',
              speakable: isSpeakableSentence(s),
            })),
            language,
            current_index: startIdx,
            tracking_mode: trackingMode,
          }),
        );
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as TeleprompterWsMessage;
          if (msg.type === 'cue') {
            if (typeof msg.jump_epoch === 'number' && msg.jump_epoch < jumpEpochRef.current) {
              return;
            }
            if (typeof msg.jump_epoch === 'number') {
              jumpEpochRef.current = Math.max(jumpEpochRef.current, msg.jump_epoch);
            }
            // Honor 500ms manual click/key jump cooldown so manual override never fights tracking
            const inManualCooldown = Date.now() < manualCooldownUntilRef.current;
            if (!inManualCooldown) {
              setCurrentIndex(msg.current_index);
              setNextIndex(msg.next_index);
              if (typeof msg.intra_sentence_progress === 'number') {
                setIntraProgress(Math.max(0, Math.min(1, msg.intra_sentence_progress)));
              }
            }
            setTrackingState(
              msg.tracking_state ?? (msg.off_script ? 'off_script' : 'tracking'),
            );
            if (msg.tracking_mode === 'presentation' || msg.tracking_mode === 'strict_lock') {
              setTrackingMode(msg.tracking_mode);
            }
            if (
              !inManualCooldown &&
              typeof msg.jumped_from === 'number' &&
              msg.jumped_from !== msg.current_index
            ) {
              const delta = msg.current_index - msg.jumped_from;
              showDirectionPill(delta);
              if (undoTimerRef.current !== null) {
                window.clearTimeout(undoTimerRef.current);
              }
              setUndoJumpTarget({
                fromIndex: msg.jumped_from,
                toIndex: msg.current_index,
              });
              undoTimerRef.current = window.setTimeout(() => {
                undoTimerRef.current = null;
                setUndoJumpTarget(null);
              }, 6000);
            }
            if (msg.tracker_engine) {
              setEngineName(msg.tracker_engine);
              const nextMode = toLiveAudioMode(msg.tracker_engine);
              if (nextMode) {
                activeModeRef.current = nextMode;
                tapRef.current?.setMode(nextMode);
              }
            }
            setTrackerStatus('listening');
            setTrackerError(null);
            if (msg.heard_text) {
              if (msg.is_final === false) {
                setInterimHeardText(msg.heard_text);
              } else {
                setHeardText(msg.heard_text);
                setInterimHeardText('');
              }
            }
          } else if (msg.type === 'status') {
            if (msg.tracking_mode === 'presentation' || msg.tracking_mode === 'strict_lock') {
              setTrackingMode(msg.tracking_mode);
            }
            if (msg.engine) {
              setEngineName(msg.engine);
              const nextMode = toLiveAudioMode(msg.engine);
              if (nextMode) {
                activeModeRef.current = nextMode;
                tapRef.current?.setMode(nextMode);
              }
            }
            if (msg.message) setTrackerStatusMessage(msg.message);
            if (
              msg.state === 'warming' ||
              msg.state === 'warming_up' ||
              msg.state === 'loading' ||
              msg.state === 'starting'
            ) {
              setTrackerStatus('warming');
            } else if (msg.state === 'listening' || msg.state === 'ready') {
              setTrackerStatus('listening');
              setTrackerError(null);
            } else if (msg.state === 'error') {
              setTrackerStatus('error');
              if (msg.message) setTrackerError(msg.message);
            }
          } else if (msg.type === 'notice') {
            setFallbackNotice(msg.message || t('teleprompter.cloudFallbackNotice'));
            if (
              msg.code === 'cloud_fallback_local' ||
              msg.code === 'stt_fallback_whisper_tiny'
            ) {
              const fallbackEng = msg.engine;
              const fallbackMode: LiveAudioMode =
                fallbackEng && fallbackEng.toLowerCase().includes('whisper')
                  ? 'local-whisper-tiny'
                  : 'local-sensevoice';
              activeModeRef.current = fallbackMode;
              tapRef.current?.setMode(fallbackMode);
              setEngineName(fallbackEng || fallbackMode);
            }
          } else if (msg.type === 'error') {
            setTrackerError(msg.message || t('teleprompter.wsError'));
            setTrackerStatus('error');
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onerror = () => {
        if (wsRef.current === ws) {
          setTrackerError(t('teleprompter.wsError'));
          setTrackerStatus('error');
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          stopVoiceTracking(trackerStatusRef.current === 'error');
        }
      };

      setIsListening(true);

      const useSpeechApi =
        !preferCloudLive && webSpeechSupported && localInputMode === 'speech_api';

      if (useSpeechApi) {
        const started = startSpeechApi(ws);
        if (!started) {
          setFallbackNotice(t('teleprompter.webSpeechFallbackNotice'));
          setLocalInputMode('whisper_pcm');
          setEngineName('local-sensevoice');
          await startPcmStreaming(ws, 'local-sensevoice');
        }
      } else {
        const initialMode: LiveAudioMode = preferCloudLive ? 'gemini-live' : 'local-sensevoice';
        activeModeRef.current = initialMode;
        setEngineName(preferCloudLive ? 'gemini_live' : 'local-sensevoice');
        await startPcmStreaming(ws, initialMode);
      }
    } catch {
      setTrackerError(t('teleprompter.micDenied'));
      setTrackerStatus('error');
      stopVoiceTracking(true);
    }
  };

  const handleToggleLocalInputMode = (mode: 'speech_api' | 'whisper_pcm') => {
    if (mode === localInputMode) return;
    setLocalInputMode(mode);
    setFallbackNotice(null);
    setTrackerError(null);
    const ws = wsRef.current;
    if (isListeningRef.current && ws && ws.readyState === WebSocket.OPEN) {
      if (mode === 'speech_api') {
        stopPcmStreaming(false);
        const started = startSpeechApi(ws);
        if (!started) {
          setFallbackNotice(t('teleprompter.webSpeechFallbackNotice'));
          setLocalInputMode('whisper_pcm');
          setEngineName('local-sensevoice');
          startPcmStreaming(ws, 'local-sensevoice').catch(() => {
            setTrackerError(t('teleprompter.micDenied'));
            setTrackerStatus('error');
          });
        }
      } else {
        stopSpeechRecognition();
        setEngineName('local-sensevoice');
        activeModeRef.current = 'local-sensevoice';
        startPcmStreaming(ws, 'local-sensevoice').catch(() => {
          setTrackerError(t('teleprompter.micDenied'));
          setTrackerStatus('error');
        });
      }
    }
  };

  const handleToggleTrackingMode = useCallback((mode: TrackingMode) => {
    setTrackingMode(mode);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'set_tracking_mode', mode }));
    }
  }, []);

  const jumpToLine = useCallback(
    (idx: number) => {
      const targetIdx = snapToSpeakableIndex(sentences, idx);
      jumpEpochRef.current += 1;
      manualCooldownUntilRef.current = Date.now() + 500;
      clearUndoJump();
      setIntraProgress(0);
      setTrackingState('tracking');
      setCurrentIndex(targetIdx);
      setNextIndex(getNextSpeakableIndex(sentences, targetIdx));
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({ type: 'jump', index: targetIdx, epoch: jumpEpochRef.current }),
        );
      }
    },
    [clearUndoJump, sentences],
  );

  // Keyboard shortcuts: Space/ArrowDown/ArrowRight -> next speakable, ArrowUp/ArrowLeft -> prev speakable,
  // Home -> first speakable, Z/Backspace -> undo auto-jump, Escape -> exit
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        stopVoiceTracking();
        onExit();
      } else if (
        undoJumpTarget &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.key === 'z' || e.key === 'Z' || e.key === 'Backspace')
      ) {
        e.preventDefault();
        jumpToLine(undoJumpTarget.fromIndex);
      } else if (e.key === 'Home') {
        e.preventDefault();
        jumpToLine(getFirstSpeakableIndex(sentences));
      } else if (e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        jumpToLine(getNextSpeakableIndex(sentences, currentIndex));
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault();
        jumpToLine(getPrevSpeakableIndex(sentences, currentIndex));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentIndex, jumpToLine, onExit, sentences, stopVoiceTracking, undoJumpTarget]);

  // Smooth scroll to keep next cue centered in eye-line
  useEffect(() => {
    activeLineRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  }, [currentIndex, nextIndex]);

  // Optional gentle auto-scroll fallback (strictly across speakable sentences)
  useEffect(() => {
    if (autoScrollTimerRef.current) {
      window.clearInterval(autoScrollTimerRef.current);
      autoScrollTimerRef.current = null;
    }
    if (!autoScroll || sentences.length === 0) return;
    const msPerLine = Math.max(1200, Math.round((60 / autoScrollWpm) * 14 * 1000));
    autoScrollTimerRef.current = window.setInterval(() => {
      setCurrentIndex((prev) => {
        const next = getNextSpeakableIndex(sentences, prev);
        setNextIndex(getNextSpeakableIndex(sentences, next));
        return next;
      });
    }, msPerLine);
    return () => {
      if (autoScrollTimerRef.current) window.clearInterval(autoScrollTimerRef.current);
    };
  }, [autoScroll, autoScrollWpm, sentences]);

  const themeStyles = useMemo(() => {
    switch (theme) {
      case 'contrast':
        return {
          bg: 'bg-[#090c10]',
          bar: 'bg-[#141a22]',
          spoken: 'text-white/35',
          currentBg: 'bg-[#a8dadc]/20 border-l-4 border-[#a8dadc]',
          currentText: 'text-white',
          currentBadge: 'text-[#a8dadc]',
          nextBg: 'bg-white/5',
          nextText: 'text-white/85',
          nextBadge: 'text-white/55',
        };
      case 'warm':
        return {
          bg: 'bg-[#1f242c]',
          bar: 'bg-[#2a313c]',
          spoken: 'text-[#fdf5eb]/35',
          currentBg: 'bg-[#f6d3a5]/15 border-l-4 border-[#f6d3a5]',
          currentText: 'text-[#fffaf0]',
          currentBadge: 'text-[#f6d3a5]',
          nextBg: 'bg-white/5',
          nextText: 'text-[#fdf5eb]/85',
          nextBadge: 'text-[#fdf5eb]/55',
        };
      case 'seafoam':
        return {
          bg: 'bg-[#132630]',
          bar: 'bg-[#1c3542]',
          spoken: 'text-[#a8dadc]/35',
          currentBg: 'bg-[#2d8b8b]/30 border-l-4 border-[#a8dadc]',
          currentText: 'text-white',
          currentBadge: 'text-[#a8dadc]',
          nextBg: 'bg-white/5',
          nextText: 'text-[#e3f6f7]/85',
          nextBadge: 'text-[#a8dadc]/60',
        };
      case 'navy':
      default:
        return {
          bg: 'bg-[#1a2332]',
          bar: 'bg-[#243247]',
          spoken: 'text-[#f1faee]/35',
          currentBg: 'bg-[#a8dadc]/16 border-l-4 border-[#a8dadc]',
          currentText: 'text-[#ffffff]',
          currentBadge: 'text-[#a8dadc]',
          nextBg: 'bg-white/5',
          nextText: 'text-[#f1faee]/85',
          nextBadge: 'text-[#a8dadc]/60',
        };
    }
  }, [theme]);

  if (!target || sentences.length === 0) {
    return (
      <div className="flex min-h-[calc(100vh-3.5rem)] flex-col items-center justify-center bg-[#1a2332] p-6 text-center text-[#f1faee]">
        <p className="text-base">{t('teleprompter.noScript')}</p>
        {availableNotes.length > 0 && onSelectNoteForPrompter && (
          <div className="mt-5 w-full max-w-md space-y-2 text-left">
            {availableNotes.slice(0, 5).map((n) => (
              <button
                key={n.id}
                type="button"
                onClick={() => onSelectNoteForPrompter(n.id)}
                className="flex w-full items-center justify-between rounded-[4px] border border-white/15 bg-[#243247] px-3.5 py-2.5 text-xs text-white hover:bg-[#2d8b8b]"
              >
                <span className="font-medium">{n.title}</span>
                <span className="tabular-nums text-[#a8dadc]">
                  {n.date.slice(0, 10)} · {n.language}
                </span>
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          onClick={onExit}
          className="mt-5 rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-sm font-medium text-white hover:bg-[#237171]"
        >
          {t('teleprompter.exitBtn')}
        </button>
      </div>
    );
  }

  return (
    <div
      className={`fixed inset-0 z-50 flex flex-col ${themeStyles.bg} text-[#f1faee]`}
      role="region"
      aria-label={t('teleprompter.title')}
    >
      {/* Top Teleprompter Bar */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-white/10 ${themeStyles.bar} px-4 py-2.5`}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-heading text-sm font-semibold text-white">{target.title}</span>
          <span
            className={`inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 text-xs font-medium ${
              isListening
                ? 'bg-[#2d8b8b] text-white'
                : 'bg-[#1a2332]/70 text-[#a8dadc]'
            }`}
          >
            {isListening && trackerStatus === 'warming' ? (
              <Loader2 className="h-3 w-3 animate-spin text-[#a8dadc]" aria-hidden="true" />
            ) : (
              <span
                className={`h-2 w-2 rounded-full ${
                  isListening
                    ? isSpeechDetected
                      ? 'bg-[#f1faee]'
                      : 'animate-pulse bg-[#a8dadc]'
                    : 'bg-[#a8dadc]/50'
                }`}
                aria-hidden="true"
              />
            )}
            <span>
              {isListening
                ? trackerStatus === 'warming'
                  ? trackerStatusMessage || t('teleprompter.warmingUp')
                  : t('teleprompter.listeningActive')
                : t('teleprompter.manualMode')}
            </span>
          </span>
          {isListening && (
            <span
              role="status"
              aria-live="polite"
              data-testid="teleprompter-tracking-state"
              className={`inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                trackingState === 'off_script'
                  ? 'border-[#b8732a]/60 bg-[#b8732a]/20 text-[#f6d3a5]'
                  : trackingState === 'relocking'
                    ? 'border-[#a8dadc]/50 bg-[#2d8b8b]/25 text-[#d4f1f2]'
                    : 'border-[#2d8b8b]/60 bg-[#1a2332]/70 text-[#a8dadc]'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  trackingState === 'off_script'
                    ? 'bg-[#f6d3a5]'
                    : trackingState === 'relocking'
                      ? 'animate-pulse bg-[#a8dadc]'
                      : 'bg-emerald-400'
                }`}
                aria-hidden="true"
              />
              <span>
                {trackingState === 'off_script'
                  ? t('teleprompter.stateOffScript')
                  : trackingState === 'relocking'
                    ? t('teleprompter.stateRelocking')
                    : t('teleprompter.stateTracking')}
              </span>
            </span>
          )}
          <span
            data-testid="teleprompter-engine-badge"
            className="hidden rounded-[4px] border border-white/15 bg-[#1a2332]/60 px-2 py-0.5 text-[11px] font-medium text-[#a8dadc] md:inline"
          >
            {t('teleprompter.trackerBackend')}: {formatTrackerEngineLabel(engineName, t)}
          </span>
          {!preferCloudLive && webSpeechSupported && (
            <div
              role="group"
              aria-label={t('teleprompter.inputModeLabel')}
              data-testid="teleprompter-input-mode-toggle"
              className="inline-flex rounded-[4px] border border-white/15 bg-[#1a2332]/80 p-0.5 text-[10px]"
            >
              <button
                type="button"
                aria-pressed={localInputMode === 'whisper_pcm'}
                onClick={() => handleToggleLocalInputMode('whisper_pcm')}
                className={`rounded-[3px] px-2 py-0.5 font-medium transition-colors ${
                  localInputMode === 'whisper_pcm'
                    ? 'bg-[#2d8b8b] text-white'
                    : 'text-[#a8dadc]/80 hover:text-white'
                }`}
              >
                {t('teleprompter.modeWhisperPcm')}
              </button>
              <button
                type="button"
                aria-pressed={localInputMode === 'speech_api'}
                onClick={() => handleToggleLocalInputMode('speech_api')}
                className={`rounded-[3px] px-2 py-0.5 font-medium transition-colors ${
                  localInputMode === 'speech_api'
                    ? 'bg-[#2d8b8b] text-white'
                    : 'text-[#a8dadc]/80 hover:text-white'
                }`}
              >
                {t('teleprompter.modeSpeechApi')}
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isListening ? (
            <button
              type="button"
              onClick={startVoiceTracking}
              className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#237171]"
            >
              <Mic className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('teleprompter.startListening')}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => stopVoiceTracking()}
              className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#c93b3b] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#a92f2f]"
            >
              <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('teleprompter.stopListening')}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => jumpToLine(getFirstSpeakableIndex(sentences))}
            className="inline-flex items-center gap-1 rounded-[4px] border border-white/15 px-2.5 py-1.5 text-xs font-medium text-[#f1faee] hover:bg-white/10"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">{t('teleprompter.resetCursor')}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowControls((v) => !v)}
            aria-expanded={showControls}
            className="inline-flex items-center gap-1.5 rounded-[4px] border border-white/15 px-2.5 py-1.5 text-xs font-medium text-[#f1faee] hover:bg-white/10"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('teleprompter.controlsToggle')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              stopVoiceTracking();
              onExit();
            }}
            className="inline-flex items-center gap-1.5 rounded-[4px] border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/20"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('teleprompter.exitBtn')}</span>
          </button>
        </div>
      </div>

      {/* Live Heard Snippet, Direction Pill, Undo Jump Pill, Inline Error & Dismissible Fallback Notice Strip */}
      {(heardText ||
        interimHeardText ||
        directionPill ||
        undoJumpTarget ||
        fallbackNotice ||
        trackerError) && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 border-b border-white/10 ${themeStyles.bar} px-4 py-1.5 text-xs`}
        >
          <div className="min-w-0 flex-1 truncate text-[#a8dadc]">
            {(heardText || interimHeardText) && (
              <span data-testid="teleprompter-heard-text">
                <span className="font-semibold text-white/80">
                  {t('teleprompter.heardPrefix')}:
                </span>{' '}
                {heardText && <span className="text-[#f1faee]">{heardText}</span>}
                {heardText && interimHeardText && ' '}
                {interimHeardText && (
                  <span className="italic text-[#a8dadc]/85">{interimHeardText}</span>
                )}
              </span>
            )}
            {!heardText && !interimHeardText && isSpeechDetected && (
              <span className="text-[#a8dadc]/85">{t('teleprompter.speechDetected')}</span>
            )}
          </div>
          {directionPill && (
            <div
              role="status"
              aria-live="polite"
              data-testid="teleprompter-direction-pill"
              className="inline-flex items-center gap-1 rounded-[4px] border border-[#a8dadc]/50 bg-[#2d8b8b]/40 px-2.5 py-0.5 text-[11px] font-medium text-white transition-opacity"
            >
              <span>
                {directionPill.delta > 0
                  ? t('teleprompter.caughtUpPill', { count: directionPill.delta })
                  : t('teleprompter.steppedBackPill', { count: Math.abs(directionPill.delta) })}
              </span>
            </div>
          )}
          {undoJumpTarget && (
            <div
              role="status"
              aria-live="polite"
              data-testid="teleprompter-undo-jump"
              className="inline-flex items-center gap-2 rounded-[4px] border border-[#a8dadc]/50 bg-[#2d8b8b]/30 px-2.5 py-0.5 text-[11px] font-medium text-[#f1faee]"
            >
              <span>
                {t('teleprompter.jumpedToLineNotice').replace(
                  '{to}',
                  String(undoJumpTarget.toIndex + 1),
                )}
              </span>
              <button
                type="button"
                onClick={() => jumpToLine(undoJumpTarget.fromIndex)}
                className="inline-flex items-center gap-1 rounded-[3px] bg-[#a8dadc] px-2 py-0.5 text-[11px] font-semibold text-[#1a2332] hover:bg-white"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>{t('teleprompter.undoJumpBtn')}</span>
              </button>
              <button
                type="button"
                onClick={clearUndoJump}
                aria-label={t('common.dismiss')}
                className="inline-flex h-4 w-4 items-center justify-center rounded-[3px] text-[#f1faee] hover:bg-white/15"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          )}
          {trackerError && (
            <div
              role="alert"
              data-testid="teleprompter-error-pill"
              className="inline-flex items-center gap-1.5 rounded-[4px] border border-[#c93b3b]/50 bg-[#c93b3b]/20 px-2.5 py-0.5 text-[11px] font-medium text-[#f1faee]"
            >
              <AlertTriangle className="h-3 w-3 shrink-0 text-[#f6d3a5]" aria-hidden="true" />
              <span>{trackerError}</span>
              <button
                type="button"
                onClick={() => setTrackerError(null)}
                aria-label={t('common.dismiss')}
                className="inline-flex h-4 w-4 items-center justify-center rounded-[3px] text-[#f1faee] hover:bg-white/15"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          )}
          {fallbackNotice && (
            <div
              role="status"
              aria-live="polite"
              data-testid="teleprompter-notice-pill"
              className="inline-flex items-center gap-1.5 rounded-[4px] border border-[#b8732a]/50 bg-[#fdf5eb] px-2.5 py-0.5 text-[11px] font-medium text-[#8f5414]"
            >
              <AlertTriangle className="h-3 w-3 shrink-0 text-[#b8732a]" aria-hidden="true" />
              <span>{fallbackNotice}</span>
              <button
                type="button"
                onClick={() => setFallbackNotice(null)}
                aria-label={t('common.dismiss')}
                className="inline-flex h-4 w-4 items-center justify-center rounded-[3px] text-[#8f5414] hover:bg-[#b8732a]/15"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Collapsible Readability Toolbar */}
      {showControls && (
        <div
          className={`grid grid-cols-2 gap-3 border-b border-white/10 ${themeStyles.bar} px-4 py-3 text-xs sm:grid-cols-3 lg:grid-cols-6`}
        >
          <div>
            <label htmlFor="tp-font-size" className="flex justify-between text-[#a8dadc]">
              <span>{t('teleprompter.fontSize')}</span>
              <span className="tabular-nums">{fontSizePx}px</span>
            </label>
            <input
              id="tp-font-size"
              type="range"
              min={36}
              max={72}
              value={fontSizePx}
              onChange={(e) => setFontSizePx(Number(e.target.value))}
              className="mt-1 w-full accent-[#2d8b8b]"
            />
          </div>

          <div>
            <label htmlFor="tp-line-spacing" className="flex justify-between text-[#a8dadc]">
              <span>{t('teleprompter.lineSpacing')}</span>
              <span className="tabular-nums">{lineSpacing.toFixed(2)}</span>
            </label>
            <input
              id="tp-line-spacing"
              type="range"
              min={1.45}
              max={2.0}
              step={0.05}
              value={lineSpacing}
              onChange={(e) => setLineSpacing(Number(e.target.value))}
              className="mt-1 w-full accent-[#2d8b8b]"
            />
          </div>

          <div>
            <label htmlFor="tp-column-width" className="flex justify-between text-[#a8dadc]">
              <span>{t('teleprompter.columnWidth')}</span>
              <span className="tabular-nums">{columnWidthPct}%</span>
            </label>
            <input
              id="tp-column-width"
              type="range"
              min={45}
              max={90}
              step={5}
              value={columnWidthPct}
              onChange={(e) => setColumnWidthPct(Number(e.target.value))}
              className="mt-1 w-full accent-[#2d8b8b]"
            />
          </div>

          <div>
            <label htmlFor="tp-color-theme" className="block text-[#a8dadc]">
              {t('teleprompter.colorTheme')}
            </label>
            <select
              id="tp-color-theme"
              value={theme}
              onChange={(e) => setTheme(e.target.value as PromptTheme)}
              className="mt-1 w-full rounded-[4px] border border-white/15 bg-[#1a2332] px-2 py-1 text-xs text-white"
            >
              <option value="navy">{t('teleprompter.themeNavy')}</option>
              <option value="contrast">{t('teleprompter.themeHighContrast')}</option>
              <option value="warm">{t('teleprompter.themeWarm')}</option>
              <option value="seafoam">{t('teleprompter.themeSeafoam')}</option>
            </select>
          </div>

          <div className="flex items-center">
            <button
              type="button"
              onClick={() => setMirrorFlip((v) => !v)}
              aria-pressed={mirrorFlip}
              className={`inline-flex w-full items-center justify-center gap-1.5 rounded-[4px] border px-2.5 py-2 text-xs font-medium ${
                mirrorFlip
                  ? 'border-[#a8dadc] bg-[#2d8b8b] text-white'
                  : 'border-white/15 bg-[#1a2332]/60 text-[#f1faee]'
              }`}
            >
              <FlipHorizontal2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('teleprompter.mirrorFlip')}</span>
            </button>
          </div>

          <div className="flex flex-col justify-center">
            <label className="flex items-center gap-1.5 text-[#f1faee]">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
                className="accent-[#2d8b8b]"
              />
              <span>{t('teleprompter.autoScroll')}</span>
            </label>
            {autoScroll && (
              <input
                aria-label={t('teleprompter.autoScrollSpeed')}
                type="range"
                min={60}
                max={220}
                step={10}
                value={autoScrollWpm}
                onChange={(e) => setAutoScrollWpm(Number(e.target.value))}
                className="mt-1 w-full accent-[#2d8b8b]"
              />
            )}
          </div>
          <div className="col-span-2 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2.5 sm:col-span-3 lg:col-span-6">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[#a8dadc]">{t('teleprompter.trackingModeLabel')}</span>
              <div
                role="group"
                aria-label={t('teleprompter.trackingModeLabel')}
                data-testid="teleprompter-tracking-mode-toggle"
                className="inline-flex rounded-[4px] border border-white/15 bg-[#1a2332]/80 p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  aria-pressed={trackingMode === 'presentation'}
                  onClick={() => handleToggleTrackingMode('presentation')}
                  className={`rounded-[3px] px-2.5 py-0.5 font-medium transition-colors ${
                    trackingMode === 'presentation'
                      ? 'bg-[#2d8b8b] text-white'
                      : 'text-[#a8dadc]/80 hover:text-white'
                  }`}
                >
                  {t('teleprompter.modePresentationSafe')}
                </button>
                <button
                  type="button"
                  aria-pressed={trackingMode === 'strict_lock'}
                  onClick={() => handleToggleTrackingMode('strict_lock')}
                  className={`rounded-[3px] px-2.5 py-0.5 font-medium transition-colors ${
                    trackingMode === 'strict_lock'
                      ? 'bg-[#2d8b8b] text-white'
                      : 'text-[#a8dadc]/80 hover:text-white'
                  }`}
                >
                  {t('teleprompter.modeStrictLock')}
                </button>
              </div>
            </div>
            <span className="text-[11px] text-[#a8dadc]/75">
              {t('teleprompter.trackingModeHint')}
            </span>
            <label
              className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#f1faee]"
              data-testid="teleprompter-show-annotations-toggle"
            >
              <input
                type="checkbox"
                checked={showAnnotationsWhileTracking}
                onChange={(e) => setShowAnnotationsWhileTracking(e.target.checked)}
                className="accent-[#2d8b8b]"
              />
              <span>{t('teleprompter.showAnnotationsWhileTracking')}</span>
            </label>
          </div>
        </div>
      )}

      {/* Main Centered Teleprompter Script */}
      <div className="flex-1 overflow-y-auto px-4 py-10 sm:py-14">
        <div
          className="mx-auto space-y-4 transition-all"
          style={{
            width: `${columnWidthPct}%`,
            maxWidth: '100%',
            transform: mirrorFlip ? 'scaleX(-1)' : undefined,
          }}
        >
          {sentences.map((s, idx) => {
            const speakable = isSpeakableSentence(s);
            if (!speakable) {
              if (isListening && !showAnnotationsWhileTracking) {
                return null;
              }
              if (s.kind === 'cue') {
                return (
                  <div
                    key={s.index}
                    data-testid="teleprompter-cue-item"
                    aria-label={`${t('teleprompter.cueAriaLabel')}: ${s.text}`}
                    className="px-4 py-1"
                  >
                    <span className="inline-block rounded-full border border-white/10 bg-white/5 px-3 py-1 text-xs italic text-[#a8dadc]/70">
                      {s.text}
                    </span>
                  </div>
                );
              }
              return (
                <button
                  key={s.index}
                  type="button"
                  data-testid="teleprompter-heading-item"
                  aria-label={`${t('teleprompter.headingAriaLabel')}: ${s.text}`}
                  onClick={() => jumpToLine(idx)}
                  className="mt-6 flex w-full items-center gap-3 border-b border-white/10 px-4 pb-1.5 pt-2 text-left transition-colors first:mt-0 hover:border-[#a8dadc]/40"
                >
                  <span className="font-heading text-xs font-semibold uppercase tracking-widest text-[#a8dadc]/75">
                    {s.text}
                  </span>
                </button>
              );
            }

            const isSpoken = idx < currentIndex;
            const isCurrent = idx === currentIndex;
            const isNextCue = idx === nextIndex && nextIndex !== currentIndex;

            return (
              <button
                key={s.index}
                ref={isCurrent ? activeLineRef : null}
                type="button"
                data-testid="teleprompter-spoken-item"
                onClick={() => jumpToLine(idx)}
                style={{
                  fontSize: `${fontSizePx}px`,
                  lineHeight: lineSpacing,
                }}
                className={`block w-full rounded-[8px] px-4 py-3 text-left font-body transition-all ${
                  isCurrent
                    ? `${themeStyles.currentBg} ${themeStyles.currentText} font-medium`
                    : isNextCue
                      ? `${themeStyles.nextBg} ${themeStyles.nextText}`
                      : isSpoken
                        ? themeStyles.spoken
                        : 'text-[#f1faee]/60 hover:bg-white/5'
                }`}
              >
                {isCurrent && (
                  <span
                    className={`mb-1 block font-heading text-xs font-semibold uppercase tracking-wider ${themeStyles.currentBadge}`}
                  >
                    {t('teleprompter.speakingNowBadge')}
                  </span>
                )}
                {isNextCue && (
                  <span
                    className={`mb-1 block font-heading text-xs font-medium uppercase tracking-wider ${themeStyles.nextBadge}`}
                  >
                    {t('teleprompter.nextCueBadge')}
                  </span>
                )}
                <span>{s.text}</span>
                {isCurrent && intraProgress > 0 && s.text.length >= 45 && (
                  <span
                    aria-hidden="true"
                    className="mt-2 block h-1 w-full overflow-hidden rounded-full bg-white/10"
                  >
                    <span
                      className="block h-full rounded-full bg-[#a8dadc]/75 transition-all duration-300"
                      style={{ width: `${Math.round(intraProgress * 100)}%` }}
                    />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Bottom Keyboard Shortcut Bar */}
      <div className="border-t border-white/10 bg-[#1a2332] px-4 py-2 text-center text-xs text-[#a8dadc]/80">
        {t('teleprompter.keyboardHint')}
      </div>
    </div>
  );
};
