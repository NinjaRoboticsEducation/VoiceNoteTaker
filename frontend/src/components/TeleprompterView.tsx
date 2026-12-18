import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  SpeakingLanguage,
  TeleprompterCueMessage,
  TeleprompterOpenTarget,
  TeleprompterSentence,
} from '@/types/api';

interface TeleprompterViewProps {
  target: TeleprompterOpenTarget | null;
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

export const TeleprompterView: React.FC<TeleprompterViewProps> = ({
  target,
  availableNotes = [],
  onSelectNoteForPrompter,
  onExit,
}) => {
  const { t } = useI18n();

  const [sentences, setSentences] = useState<TeleprompterSentence[]>(() =>
    target ? splitSentencesLocal(target.script) : [],
  );
  const [currentIndex, setCurrentIndex] = useState(0);
  const [nextIndex, setNextIndex] = useState(1);
  const [engineName, setEngineName] = useState('local_whisper_tiny');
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
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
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

  const stopVoiceTracking = useCallback(() => {
    setIsListening(false);
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    recorderRef.current = null;
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((tr) => tr.stop());
      mediaStreamRef.current = null;
    }
    if (wsRef.current) {
      try {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'stop' }));
        }
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      stopVoiceTracking();
      if (autoScrollTimerRef.current) window.clearInterval(autoScrollTimerRef.current);
    };
  }, [stopVoiceTracking]);

  const startVoiceTracking = async () => {
    if (sentences.length === 0) return;
    stopVoiceTracking();
    try {
      const ws = new WebSocket(apiClient.getTeleprompterWsUrl());
      wsRef.current = ws;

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
          const msg = JSON.parse(String(event.data)) as TeleprompterCueMessage;
          if (msg.type === 'cue') {
            setCurrentIndex(msg.current_index);
            setNextIndex(msg.next_index);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onerror = () => {
        // Fall back gracefully to manual/keyboard control without freezing
      };

      if (navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined') {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaStreamRef.current = stream;
        const recorder = new MediaRecorder(stream);
        recorderRef.current = recorder;
        recorder.ondataavailable = (ev) => {
          if (ev.data.size > 0 && ws.readyState === WebSocket.OPEN) {
            ws.send(ev.data);
          }
        };
        recorder.start(400);
      }
      setIsListening(true);
    } catch {
      setIsListening(false);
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
        <div className="flex items-center gap-3">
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
          <span className="hidden text-[11px] text-[#a8dadc]/80 md:inline">
            {t('teleprompter.trackerBackend')}: {engineName}
          </span>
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
