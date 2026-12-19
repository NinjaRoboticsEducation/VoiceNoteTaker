import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  FlipHorizontal2,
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

function splitSentencesLocal(text: string): TeleprompterSentence[] {
  const cleaned = text.replace(/^---[\s\S]*?---\s*/m, '').trim();
  if (!cleaned) return [];
  const rawParts = cleaned
    .split(/(?<=[.!?。！？])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith('#'));
  if (rawParts.length === 0) {
    return cleaned
      .split(/\n+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((t, index) => ({ index, text: t }));
  }
  return rawParts.map((t, index) => ({ index, text: t }));
}

function downsampleTo16k(input: Float32Array, inputSampleRate: number): Float32Array {
  const targetRate = 16000;
  if (inputSampleRate === targetRate) {
    return input;
  }
  const ratio = inputSampleRate / targetRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const result = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(input.length - 1, left + 1);
    const frac = pos - left;
    result[i] = input[left] * (1 - frac) + input[right] * frac;
  }
  return result;
}

function encodeWav16kMono(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 16000, true); // sample rate
  view.setUint32(28, 16000 * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return buffer;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / samples.length);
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

  const [sentences, setSentences] = useState<TeleprompterSentence[]>(() =>
    target ? splitSentencesLocal(target.script) : [],
  );
  const [currentIndex, setCurrentIndex] = useState(0);
  const [nextIndex, setNextIndex] = useState(1);
  const [engineName, setEngineName] = useState(
    preferCloudLive ? 'gemini_live' : 'local_whisper_tiny',
  );
  const [localInputMode, setLocalInputMode] = useState<'speech_api' | 'whisper_pcm'>(() =>
    webSpeechSupported ? 'speech_api' : 'whisper_pcm',
  );
  const [heardText, setHeardText] = useState('');
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [isListening, setIsListening] = useState(false);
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
  const pcmActiveRef = useRef(false);
  const lastTranscriptSentRef = useRef('');
  const lastTranscriptTimeRef = useRef(0);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorNodeRef = useRef<ScriptProcessorNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const activeLineRef = useRef<HTMLButtonElement | null>(null);
  const autoScrollTimerRef = useRef<number | null>(null);

  const language: SpeakingLanguage = target?.language ?? 'en';

  // Prepare teleprompter session on mount/target change
  useEffect(() => {
    if (!target || !target.script.trim()) return;
    const localSplit = splitSentencesLocal(target.script);
    setSentences(localSplit);
    setCurrentIndex(0);
    setNextIndex(localSplit.length > 1 ? 1 : 0);
    setHeardText('');
    setFallbackNotice(null);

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
          setNextIndex(res.sentences.length > 1 ? 1 : 0);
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
  }, [target]);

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

  const stopPcmStreaming = useCallback(() => {
    pcmActiveRef.current = false;
    if (processorNodeRef.current) {
      processorNodeRef.current.onaudioprocess = null;
      try {
        processorNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      processorNodeRef.current = null;
    }
    if (gainNodeRef.current) {
      try {
        gainNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      gainNodeRef.current = null;
    }
    if (sourceNodeRef.current) {
      try {
        sourceNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      sourceNodeRef.current = null;
    }
    if (audioCtxRef.current) {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      ctx.close().catch(() => {});
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((tr) => tr.stop());
      mediaStreamRef.current = null;
    }
  }, []);

  const stopVoiceTracking = useCallback(() => {
    isListeningRef.current = false;
    setIsListening(false);
    stopSpeechRecognition();
    stopPcmStreaming();
    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      try {
        ws.onclose = null;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stop' }));
        }
        ws.close();
      } catch {
        // ignore
      }
    }
  }, [stopPcmStreaming, stopSpeechRecognition]);

  useEffect(() => {
    return () => {
      stopVoiceTracking();
      if (autoScrollTimerRef.current) window.clearInterval(autoScrollTimerRef.current);
    };
  }, [stopVoiceTracking]);

  const startPcmStreaming = useCallback(
    async (ws: WebSocket) => {
      if (pcmActiveRef.current) return;
      if (!navigator.mediaDevices?.getUserMedia) return;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;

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

      const audioCtx = new AudioCtx();
      audioCtxRef.current = audioCtx;
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      const source = audioCtx.createMediaStreamSource(stream);
      sourceNodeRef.current = source;

      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processorNodeRef.current = processor;

      // Route through zero-gain node so audio graph runs without mic echo
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      gainNodeRef.current = silentGain;

      const WINDOW_SAMPLES = 32000; // 2.0s rolling window @ 16 kHz
      const HOP_SAMPLES = 12000; // send every 0.75s @ 16 kHz
      const SILENCE_RMS = 0.008;
      let ring = new Float32Array(0);
      let sinceLastSend = 0;

      processor.onaudioprocess = (ev) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const raw = ev.inputBuffer.getChannelData(0);
        const chunk = downsampleTo16k(raw, audioCtx.sampleRate);
        const merged = new Float32Array(Math.min(WINDOW_SAMPLES, ring.length + chunk.length));
        const keepFromRing = Math.max(0, merged.length - chunk.length);
        if (keepFromRing > 0) {
          merged.set(ring.subarray(ring.length - keepFromRing), 0);
        }
        const copyChunkStart = Math.max(0, chunk.length - merged.length);
        merged.set(chunk.subarray(copyChunkStart), keepFromRing);
        ring = merged;
        sinceLastSend += chunk.length;

        if (sinceLastSend >= HOP_SAMPLES && ring.length >= HOP_SAMPLES) {
          sinceLastSend = 0;
          const tail = ring.subarray(Math.max(0, ring.length - HOP_SAMPLES));
          if (computeRms(tail) >= SILENCE_RMS && ws.bufferedAmount < 256_000) {
            ws.send(encodeWav16kMono(ring));
          }
        }
      };

      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);
      pcmActiveRef.current = true;
    },
    [],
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
          for (let i = startIdx; i < event.results.length; i++) {
            const alt = event.results[i]?.[0]?.transcript;
            if (alt) parts.push(alt);
          }
          const combined = parts.join(' ').trim();
          if (!combined) return;
          setHeardText(combined);
          setEngineName('web_speech_api');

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
              startPcmStreaming(ws).catch(() => {});
            }
          }
        };

        rec.onend = () => {
          // Keep continuous session alive while actively tracking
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
    setHeardText('');
    try {
      const ws = new WebSocket(apiClient.getTeleprompterWsUrl());
      wsRef.current = ws;
      isListeningRef.current = true;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'init',
            sentences: sentences.map((s) => s.text),
            language,
            current_index: currentIndex,
          }),
        );
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as TeleprompterWsMessage;
          if (msg.type === 'cue') {
            setCurrentIndex(msg.current_index);
            setNextIndex(msg.next_index);
            if (msg.heard_text) setHeardText(msg.heard_text);
            if (msg.tracker_engine) setEngineName(msg.tracker_engine);
          } else if (msg.type === 'notice') {
            setFallbackNotice(msg.message || t('teleprompter.cloudFallbackNotice'));
            if (msg.code === 'cloud_fallback_local') {
              setEngineName('local_whisper_tiny');
            }
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onerror = () => {
        // Fall back gracefully to manual/keyboard control without freezing
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          stopVoiceTracking();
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
          setEngineName('local_whisper_tiny');
          await startPcmStreaming(ws);
        }
      } else {
        setEngineName(preferCloudLive ? 'gemini_live' : 'local_whisper_tiny');
        await startPcmStreaming(ws);
      }
    } catch {
      stopVoiceTracking();
    }
  };

  const handleToggleLocalInputMode = (mode: 'speech_api' | 'whisper_pcm') => {
    if (mode === localInputMode) return;
    setLocalInputMode(mode);
    setFallbackNotice(null);
    const ws = wsRef.current;
    if (isListeningRef.current && ws && ws.readyState === WebSocket.OPEN) {
      if (mode === 'speech_api') {
        stopPcmStreaming();
        const started = startSpeechApi(ws);
        if (!started) {
          setFallbackNotice(t('teleprompter.webSpeechFallbackNotice'));
          setLocalInputMode('whisper_pcm');
          setEngineName('local_whisper_tiny');
          startPcmStreaming(ws).catch(() => {});
        }
      } else {
        stopSpeechRecognition();
        setEngineName('local_whisper_tiny');
        startPcmStreaming(ws).catch(() => {});
      }
    }
  };

  const jumpToLine = useCallback(
    (idx: number) => {
      const clamped = Math.max(0, Math.min(sentences.length - 1, idx));
      setCurrentIndex(clamped);
      setNextIndex(Math.min(sentences.length - 1, clamped + 1));
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'jump', index: clamped }));
      }
    },
    [sentences.length],
  );

  // Keyboard shortcuts: Space/ArrowDown -> next, ArrowUp -> previous, Escape -> exit
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        stopVoiceTracking();
        onExit();
      } else if (e.key === ' ' || e.key === 'ArrowDown') {
        e.preventDefault();
        jumpToLine(currentIndex + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        jumpToLine(currentIndex - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentIndex, jumpToLine, onExit, stopVoiceTracking]);

  // Smooth scroll to keep next cue centered in eye-line
  useEffect(() => {
    activeLineRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  }, [currentIndex, nextIndex]);

  // Optional gentle auto-scroll fallback
  useEffect(() => {
    if (autoScrollTimerRef.current) {
      window.clearInterval(autoScrollTimerRef.current);
      autoScrollTimerRef.current = null;
    }
    if (!autoScroll || sentences.length === 0) return;
    const msPerLine = Math.max(1200, Math.round((60 / autoScrollWpm) * 14 * 1000));
    autoScrollTimerRef.current = window.setInterval(() => {
      setCurrentIndex((prev) => {
        const next = Math.min(sentences.length - 1, prev + 1);
        setNextIndex(Math.min(sentences.length - 1, next + 1));
        return next;
      });
    }, msPerLine);
    return () => {
      if (autoScrollTimerRef.current) window.clearInterval(autoScrollTimerRef.current);
    };
  }, [autoScroll, autoScrollWpm, sentences.length]);

  const themeStyles = useMemo(() => {
    switch (theme) {
      case 'contrast':
        return {
          bg: 'bg-[#090c10]',
          bar: 'bg-[#141a22]',
          spoken: 'text-white/35',
          current: 'text-white',
          nextBg: 'bg-[#a8dadc]/20 border-l-4 border-[#a8dadc]',
          nextText: 'text-white',
        };
      case 'warm':
        return {
          bg: 'bg-[#1f242c]',
          bar: 'bg-[#2a313c]',
          spoken: 'text-[#fdf5eb]/35',
          current: 'text-[#fdf5eb]',
          nextBg: 'bg-[#f6d3a5]/15 border-l-4 border-[#f6d3a5]',
          nextText: 'text-[#fffaf0]',
        };
      case 'seafoam':
        return {
          bg: 'bg-[#132630]',
          bar: 'bg-[#1c3542]',
          spoken: 'text-[#a8dadc]/35',
          current: 'text-[#e3f6f7]',
          nextBg: 'bg-[#2d8b8b]/30 border-l-4 border-[#a8dadc]',
          nextText: 'text-white',
        };
      case 'navy':
      default:
        return {
          bg: 'bg-[#1a2332]',
          bar: 'bg-[#243247]',
          spoken: 'text-[#f1faee]/35',
          current: 'text-[#f1faee]',
          nextBg: 'bg-[#a8dadc]/16 border-l-4 border-[#a8dadc]',
          nextText: 'text-[#ffffff]',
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
            <span
              className={`h-2 w-2 rounded-full ${
                isListening ? 'animate-pulse bg-[#a8dadc]' : 'bg-[#a8dadc]/50'
              }`}
              aria-hidden="true"
            />
            <span>
              {isListening ? t('teleprompter.listeningActive') : t('teleprompter.manualMode')}
            </span>
          </span>
          <span
            data-testid="teleprompter-engine-badge"
            className="hidden rounded-[4px] border border-white/15 bg-[#1a2332]/60 px-2 py-0.5 text-[11px] font-medium text-[#a8dadc] md:inline"
          >
            {t('teleprompter.trackerBackend')}: {engineName}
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
              onClick={stopVoiceTracking}
              className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#c93b3b] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#a92f2f]"
            >
              <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('teleprompter.stopListening')}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => jumpToLine(0)}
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

      {/* Live Heard Snippet & Dismissible Fallback Notice Strip */}
      {(heardText || fallbackNotice) && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 border-b border-white/10 ${themeStyles.bar} px-4 py-1.5 text-xs`}
        >
          <div className="min-w-0 flex-1 truncate text-[#a8dadc]">
            {heardText && (
              <span data-testid="teleprompter-heard-text">
                <span className="font-semibold text-white/80">
                  {t('teleprompter.heardPrefix')}:
                </span>{' '}
                <span className="italic text-[#f1faee]/90">{heardText}</span>
              </span>
            )}
          </div>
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
            const isSpoken = idx < currentIndex;
            const isCurrent = idx === currentIndex;
            const isNextCue = idx === nextIndex && nextIndex !== currentIndex;

            return (
              <button
                key={s.index}
                ref={isNextCue || (isCurrent && nextIndex === currentIndex) ? activeLineRef : null}
                type="button"
                onClick={() => jumpToLine(idx)}
                style={{
                  fontSize: `${fontSizePx}px`,
                  lineHeight: lineSpacing,
                }}
                className={`block w-full rounded-[8px] px-4 py-3 text-left font-body transition-all ${
                  isNextCue
                    ? `${themeStyles.nextBg} ${themeStyles.nextText} font-medium`
                    : isCurrent
                      ? `${themeStyles.current} bg-white/5`
                      : isSpoken
                        ? themeStyles.spoken
                        : 'text-[#f1faee]/75 hover:bg-white/5'
                }`}
              >
                {isNextCue && (
                  <span className="mb-1 block font-heading text-xs font-semibold uppercase tracking-wider text-[#a8dadc]">
                    {t('teleprompter.nextCueBadge')}
                  </span>
                )}
                <span>{s.text}</span>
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
