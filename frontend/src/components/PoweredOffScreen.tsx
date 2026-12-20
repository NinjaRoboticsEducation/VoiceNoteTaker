import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  Power,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { apiClient } from '@/api/client';
import { useI18n } from '@/i18n';
import type { ShutdownResponse } from '@/types/api';

interface PoweredOffScreenProps {
  shutdownInfo: ShutdownResponse | null;
  onReconnected: () => void;
}

const RELAUNCH_CMD = './start.sh';

export const PoweredOffScreen: React.FC<PoweredOffScreenProps> = ({
  shutdownInfo,
  onReconnected,
}) => {
  const { t } = useI18n();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [isChecking, setIsChecking] = useState(false);
  const [reconnectMsg, setReconnectMsg] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyCommand = async () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(RELAUNCH_CMD);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
    copyTimerRef.current = window.setTimeout(() => setCopyState('idle'), 2000);
  };

  const handleReconnect = async () => {
    setIsChecking(true);
    setReconnectMsg(null);
    try {
      await apiClient.getHealth();
      onReconnected();
    } catch {
      setReconnectMsg(t('powerOff.stillOfflineMessage'));
    } finally {
      setIsChecking(false);
    }
  };

  const stopped = (shutdownInfo?.stopping_services ?? []).map((item, idx) =>
    typeof item === 'string'
      ? { key: `${item}-${idx}`, text: item }
      : { key: `${item.id}-${idx}`, text: item.label || item.id },
  );
  const untouched = (shutdownInfo?.untouched_shared_services ?? []).map((item, idx) =>
    typeof item === 'string'
      ? { key: `${item}-${idx}`, text: item }
      : {
          key: `${item.id}-${idx}`,
          text: item.url ? `${item.label} (${item.url})` : item.label || item.id,
        },
  );

  return (
    <div
      data-testid="powered-off-screen"
      className="flex min-h-screen items-center justify-center bg-[#1a2332] px-4 py-10 text-[#f1faee]"
    >
      <div className="w-full max-w-xl space-y-6 rounded-[8px] border border-white/15 bg-[#243247] p-6 shadow-2xl sm:p-8">
        <div className="flex flex-col items-center text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-[8px] border border-[#a8dadc]/25 bg-[#1a2332] text-[#a8dadc]">
            <Power className="h-6 w-6" aria-hidden="true" />
          </span>
          <h1 className="mt-4 font-heading text-2xl font-semibold text-white">
            {t('powerOff.screenTitle')}
          </h1>
          <p className="mt-2 max-w-md text-sm text-[#f1faee]/80">
            {t('powerOff.screenSubtitle')}
          </p>
        </div>

        {(stopped.length > 0 || untouched.length > 0) && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {stopped.length > 0 && (
              <div className="rounded-[8px] border border-white/10 bg-[#1a2332]/70 p-3.5">
                <h2 className="font-heading text-xs font-semibold text-[#f1faee]">
                  {t('powerOff.stoppedListHeading')}
                </h2>
                <ul className="mt-2 space-y-1 text-xs text-[#f1faee]/75">
                  {stopped.map((item) => (
                    <li key={item.key} className="font-mono text-[11px]">
                      • {item.text}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {untouched.length > 0 && (
              <div className="rounded-[8px] border border-[#2d8b8b]/40 bg-[#2d8b8b]/15 p-3.5">
                <h2 className="font-heading text-xs font-semibold text-[#a8dadc]">
                  {t('powerOff.untouchedListHeading')}
                </h2>
                <ul className="mt-2 space-y-1 text-xs text-[#f1faee]/85">
                  {untouched.map((item) => (
                    <li key={item.key} className="font-mono text-[11px]">
                      • {item.text}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="flex items-start gap-2.5 rounded-[8px] border border-[#a8dadc]/25 bg-[#1a2332]/60 p-3.5 text-xs text-[#f1faee]/85">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#a8dadc]" aria-hidden="true" />
          <p>{t('powerOff.mcpSafePoweredOff')}</p>
        </div>

        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[#a8dadc]">
            <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('powerOff.relaunchLabel')}</span>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-[4px] border border-white/15 bg-[#1a2332] px-3 py-2">
            <code className="font-mono text-xs text-[#f1faee]">{RELAUNCH_CMD}</code>
            <button
              type="button"
              onClick={handleCopyCommand}
              className="inline-flex items-center gap-1 rounded-[4px] border border-white/15 bg-[#243247] px-2.5 py-1 text-[11px] font-medium text-[#f1faee] hover:bg-[#2d8b8b] hover:text-white"
            >
              {copyState === 'copied' ? (
                <Check className="h-3 w-3 text-[#a8dadc]" aria-hidden="true" />
              ) : (
                <Copy className="h-3 w-3" aria-hidden="true" />
              )}
              <span>
                {copyState === 'copied'
                  ? t('noteDetail.copied')
                  : copyState === 'failed'
                    ? t('noteDetail.copyFailed')
                    : t('powerOff.copyCmdBtn')}
              </span>
            </button>
          </div>
        </div>

        {reconnectMsg && (
          <p role="status" className="text-center text-xs text-[#f6d3a5]">
            {reconnectMsg}
          </p>
        )}

        <div className="flex justify-center pt-1">
          <button
            type="button"
            data-testid="reconnect-btn"
            onClick={() => void handleReconnect()}
            disabled={isChecking}
            className="inline-flex items-center gap-2 rounded-[4px] bg-[#2d8b8b] px-5 py-2.5 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-60"
          >
            {isChecking ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
            )}
            <span>{isChecking ? t('powerOff.reconnectingBtn') : t('powerOff.reconnectBtn')}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
