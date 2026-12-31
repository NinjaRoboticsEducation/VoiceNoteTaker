import React, { useEffect, useState } from 'react';
import { Check, Loader2, Sparkles } from 'lucide-react';

export interface AiProgressStep {
  id: string;
  label: string;
}

export interface AiProgressBarProps {
  active: boolean;
  stageLabel: string;
  statusDetail?: string;
  /** Explicit progress 0-100; while active, smoothly glides toward softCap so users see live momentum. */
  progress: number;
  /** Maximum percentage the smooth ticker may glide toward before explicit completion. */
  softCap?: number;
  steps?: AiProgressStep[];
  activeStepIndex?: number;
  streamedChars?: number;
  compact?: boolean;
}

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export const AiProgressBar: React.FC<AiProgressBarProps> = ({
  active,
  stageLabel,
  statusDetail,
  progress,
  softCap = 92,
  steps,
  activeStepIndex = 0,
  streamedChars = 0,
  compact = true,
}) => {
  const [elapsedSec, setElapsedSec] = useState(0);
  const [displayProgress, setDisplayProgress] = useState(progress);

  useEffect(() => {
    if (!active) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedSec(0);
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [active]);

  useEffect(() => {
    if (!active) {
      setDisplayProgress(progress);
      return;
    }
    setDisplayProgress((prev) => (progress > prev ? progress : prev));
  }, [progress, active]);

  useEffect(() => {
    if (!active) return;
    const cap = Math.max(progress, Math.min(96, softCap));
    const id = window.setInterval(() => {
      setDisplayProgress((prev) => {
        if (prev >= cap) return prev;
        const remaining = cap - prev;
        const delta = Math.max(0.6, remaining * 0.08);
        return Math.min(cap, Number((prev + delta).toFixed(1)));
      });
    }, 450);
    return () => window.clearInterval(id);
  }, [active, progress, softCap]);

  if (!active) return null;

  const pctRounded = Math.min(100, Math.max(0, Math.round(displayProgress)));

  return (
    <div
      role="status"
      aria-live="polite"
      className={`rounded-[7px] border border-[#2d8b8b]/30 bg-[#f1faee]/95 ${
        compact ? 'space-y-2 p-2.5' : 'space-y-2.5 p-3'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#2d8b8b]" aria-hidden="true" />
          <span className="truncate font-heading text-xs font-semibold text-[#1a2332]">
            {stageLabel}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums text-[#237171]">
          {streamedChars > 0 && (
            <span className="inline-flex items-center gap-1 rounded bg-white/90 px-1.5 py-0.5 text-[10px] text-[#4a5b6c]">
              <Sparkles className="h-2.5 w-2.5 text-[#2d8b8b]" aria-hidden="true" />
              {streamedChars}
            </span>
          )}
          <span className="font-semibold">{pctRounded}%</span>
          <span className="text-[#4a5b6c]">{formatElapsed(elapsedSec)}</span>
        </div>
      </div>

      <progress
        className="studio-progress block h-2 w-full"
        max={100}
        value={pctRounded}
        aria-label={stageLabel}
      />

      {statusDetail && (
        <p className="truncate text-[11px] text-[#4a5b6c]">{statusDetail}</p>
      )}

      {steps && steps.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {steps.map((step, idx) => {
            const isDone = idx < activeStepIndex;
            const isCurrent = idx === activeStepIndex;
            return (
              <span
                key={step.id}
                className={`inline-flex items-center gap-1 rounded-[4px] border px-1.5 py-0.5 text-[10px] font-medium transition ${
                  isDone
                    ? 'border-[#2d8b8b]/30 bg-[#2d8b8b]/12 text-[#237171]'
                    : isCurrent
                      ? 'border-[#1a2332]/30 bg-[#1a2332] text-[#f1faee]'
                      : 'border-[#1a2332]/12 bg-white/80 text-[#4a5b6c]/75'
                }`}
              >
                {isDone && <Check className="h-2.5 w-2.5" aria-hidden="true" />}
                <span>{step.label}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
};
