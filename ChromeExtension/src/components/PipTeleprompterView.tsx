import React from 'react';
import { ChevronDown, ChevronUp, FlipHorizontal2, Mic, MicOff, X } from 'lucide-react';
import { useI18n } from '../i18n';

export type TeleprompterThemeId = 'navy' | 'contrast' | 'warm' | 'seafoam';

export interface PipTeleprompterViewProps {
  currentLine: string;
  nextLine: string;
  currentIndex: number;
  totalLines: number;
  fontSize: number;
  scrollOffsetPct: number;
  mirrored: boolean;
  theme: TeleprompterThemeId;
  isListening: boolean;
  trackingState: 'tracking' | 'off_script' | 'relocking';
  intraProgress: number;
  onPrev: () => void;
  onNext: () => void;
  onToggleListening: () => void;
  onToggleMirror: () => void;
  onFontSizeDelta: (delta: number) => void;
  onClose: () => void;
}

const THEME_CLASSES: Record<TeleprompterThemeId, string> = {
  navy: 'tp-theme-navy',
  contrast: 'tp-theme-contrast',
  warm: 'tp-theme-warm',
  seafoam: 'tp-theme-seafoam',
};

const ACTIVE_ACCENT: Record<TeleprompterThemeId, string> = {
  navy: 'text-[#a8dadc]',
  contrast: 'text-[#7ce0e0]',
  warm: 'text-[#f5c78b]',
  seafoam: 'text-[#89f0e4]',
};

function renderHighlighted(
  text: string,
  progress: number,
  isListening: boolean,
  accentClass: string,
): React.ReactNode {
  if (!isListening || progress <= 0.05 || progress >= 0.98) {
    return text;
  }
  const splitIdx = Math.min(text.length, Math.max(1, Math.round(text.length * progress)));
  let boundary = splitIdx;
  if (/[a-zA-Z0-9]/.test(text[boundary] || '')) {
    const nextSpace = text.indexOf(' ', boundary);
    if (nextSpace !== -1 && nextSpace - boundary <= 10) {
      boundary = nextSpace;
    }
  }
  return (
    <>
      <span className={accentClass}>{text.slice(0, boundary)}</span>
      <span>{text.slice(boundary)}</span>
    </>
  );
}

export const PipTeleprompterView: React.FC<PipTeleprompterViewProps> = ({
  currentLine,
  nextLine,
  currentIndex,
  totalLines,
  fontSize,
  scrollOffsetPct,
  mirrored,
  theme,
  isListening,
  trackingState,
  intraProgress,
  onPrev,
  onNext,
  onToggleListening,
  onToggleMirror,
  onFontSizeDelta,
  onClose,
}) => {
  const { t } = useI18n();
  const safeTopPad = Math.max(4, Math.min(48, scrollOffsetPct));

  return (
    <div
      className={`flex h-full w-full flex-col justify-between overflow-hidden ${THEME_CLASSES[theme]}`}
    >
      {/* Compact top bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-black/25 px-3 py-1.5 text-[11px]">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 font-semibold ${
              trackingState === 'tracking' ? 'text-[#a8dadc]' : 'text-[#f5c78b]'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isListening
                  ? trackingState === 'tracking'
                    ? 'live-dot bg-[#a8dadc]'
                    : 'bg-[#f5c78b]'
                  : 'bg-white/40'
              }`}
              aria-hidden="true"
            />
            <span className="font-mono tabular-nums">
              {totalLines > 0 ? `${currentIndex + 1}/${totalLines}` : '0/0'}
            </span>
          </span>
          <span className="hidden truncate opacity-70 sm:inline">{t('pip.underCameraHint')}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onToggleListening}
            className={`inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 font-semibold text-white transition ${
              isListening
                ? 'bg-[#c93b3b] hover:bg-[#a82e2e]'
                : 'bg-[#2d8b8b] hover:bg-[#237171]'
            }`}
          >
            {isListening ? (
              <MicOff className="h-3 w-3" aria-hidden="true" />
            ) : (
              <Mic className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{isListening ? t('pip.pause') : t('pip.resume')}</span>
          </button>

          <button
            type="button"
            onClick={() => onFontSizeDelta(-2)}
            aria-label={`${t('teleprompter.fontSize')} -`}
            className="rounded-[4px] border border-white/15 px-1.5 py-0.5 hover:bg-white/10"
          >
            A-
          </button>
          <button
            type="button"
            onClick={() => onFontSizeDelta(2)}
            aria-label={`${t('teleprompter.fontSize')} +`}
            className="rounded-[4px] border border-white/15 px-1.5 py-0.5 hover:bg-white/10"
          >
            A+
          </button>
          <button
            type="button"
            onClick={onToggleMirror}
            title={t('pip.mirror')}
            aria-label={t('pip.mirror')}
            className={`rounded-[4px] border p-1 ${
              mirrored ? 'border-[#a8dadc] bg-[#2d8b8b]/40' : 'border-white/15 hover:bg-white/10'
            }`}
          >
            <FlipHorizontal2 className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onPrev}
            aria-label={t('pip.prev')}
            className="rounded-[4px] border border-white/15 p-1 hover:bg-white/10"
          >
            <ChevronUp className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onNext}
            aria-label={t('pip.next')}
            className="rounded-[4px] border border-white/15 p-1 hover:bg-white/10"
          >
            <ChevronDown className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('pip.close')}
            className="rounded-[4px] border border-white/15 p-1 hover:bg-white/10"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Centered active cue + peek of next line */}
      <div
        className={`flex min-h-0 flex-1 flex-col justify-start overflow-y-auto px-5 pb-3 ${
          mirrored ? '-scale-x-100' : ''
        }`}
        style={{ paddingTop: `${safeTopPad}px` }}
      >
        <p
          className="font-heading font-semibold leading-snug tracking-tight"
          style={{ fontSize: `${fontSize}px` }}
        >
          {currentLine
            ? renderHighlighted(currentLine, intraProgress, isListening, ACTIVE_ACCENT[theme])
            : t('pip.emptyLine')}
        </p>
        {nextLine && (
          <p
            className="mt-2 leading-snug opacity-55"
            style={{ fontSize: `${Math.max(14, Math.round(fontSize * 0.72))}px` }}
          >
            {nextLine}
          </p>
        )}
      </div>
    </div>
  );
};
