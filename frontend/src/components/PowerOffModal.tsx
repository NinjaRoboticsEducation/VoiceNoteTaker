import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Loader2,
  Power,
  Server,
  ShieldCheck,
  X,
} from 'lucide-react';
import { apiClient } from '@/api/client';
import { useI18n } from '@/i18n';
import type { SystemServicesStatus } from '@/types/api';

interface PowerOffModalProps {
  isOpen: boolean;
  isShuttingDown: boolean;
  shutdownError: string | null;
  onClose: () => void;
  onConfirmShutdown: () => void;
}

export const PowerOffModal: React.FC<PowerOffModalProps> = ({
  isOpen,
  isShuttingDown,
  shutdownError,
  onClose,
  onConfirmShutdown,
}) => {
  const { t } = useI18n();
  const [services, setServices] = useState<SystemServicesStatus | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastFocusedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    lastFocusedRef.current = document.activeElement as HTMLElement | null;
    setServices(null);
    setLoadError(null);
    setIsLoading(true);

    let active = true;
    apiClient
      .getSystemServices()
      .then((data) => {
        if (!active) return;
        setServices(data);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : 'Could not load services');
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    const focusTimer = window.setTimeout(() => {
      cancelBtnRef.current?.focus();
    }, 0);

    return () => {
      active = false;
      window.clearTimeout(focusTimer);
      lastFocusedRef.current?.focus?.();
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isShuttingDown) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isShuttingDown, onClose]);

  if (!isOpen) return null;

  const hasActiveJobs = Boolean(
    services &&
      (services.active_jobs.downloads_running > 0 ||
        services.active_jobs.teleprompter_active),
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0f1722]/75 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isShuttingDown) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="power-off-modal-title"
        data-testid="power-off-modal"
        className="w-full max-w-lg overflow-hidden rounded-[8px] border border-white/15 bg-[#ffffff] shadow-2xl"
      >
        <div className="flex items-center justify-between gap-3 bg-[#1a2332] px-5 py-4 text-[#f1faee]">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-[4px] bg-[#b84a39]/25 text-[#ffb4a2]">
              <Power className="h-4 w-4" aria-hidden="true" />
            </span>
            <div>
              <h2
                id="power-off-modal-title"
                className="font-heading text-base font-semibold text-white"
              >
                {t('powerOff.modalTitle')}
              </h2>
              <p className="text-[11px] text-[#a8dadc]">{t('powerOff.modalSubtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isShuttingDown}
            aria-label={t('common.close')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-[4px] text-[#f1faee]/75 hover:bg-[#243247] hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          {isLoading ? (
            <div className="hairline-border flex items-center gap-2 rounded-[8px] bg-[#f1faee] px-4 py-3 text-xs text-[#4a5b6c]">
              <Loader2 className="h-4 w-4 animate-spin text-[#2d8b8b]" aria-hidden="true" />
              <span>{t('powerOff.loadingServices')}</span>
            </div>
          ) : loadError ? (
            <div
              role="alert"
              className="rounded-[8px] border border-[#b8732a]/35 bg-[#fdf5eb] px-4 py-3 text-xs text-[#8f5414]"
            >
              {t('powerOff.loadError', { error: loadError })}
            </div>
          ) : (
            <>
              <div className="space-y-2">
                <h3 className="flex items-center gap-1.5 font-heading text-xs font-semibold text-[#1a2332]">
                  <Server className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
                  <span>{t('powerOff.ownedServicesHeading')}</span>
                </h3>
                {services && services.owned_services.length > 0 ? (
                  <ul className="space-y-1.5">
                    {services.owned_services.map((svc) => (
                      <li
                        key={svc.id}
                        className="hairline-border flex items-center justify-between gap-3 rounded-[4px] bg-[#f1faee] px-3 py-2 text-xs"
                      >
                        <span className="inline-flex items-center gap-2 font-medium text-[#1a2332]">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              svc.running ? 'bg-[#2d8b8b]' : 'bg-[#8d99ae]'
                            }`}
                            aria-hidden="true"
                          />
                          <span>{svc.label}</span>
                        </span>
                        <span className="tabular-nums font-mono text-[11px] text-[#4a5b6c]">
                          {svc.port ? `:${svc.port} · ` : ''}
                          PID {svc.pid}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="hairline-border rounded-[4px] bg-[#f1faee] px-3 py-2 text-xs text-[#4a5b6c]">
                    {t('powerOff.noOwnedServices')}
                  </p>
                )}
              </div>

              {services && services.shared_services.length > 0 && (
                <div
                  role="note"
                  data-testid="power-off-shared-callout"
                  className="rounded-[8px] border border-[#2d8b8b]/30 bg-[#a8dadc]/20 p-3.5 text-xs text-[#1a2332]"
                >
                  <div className="flex items-start gap-2">
                    <ShieldCheck
                      className="mt-0.5 h-4 w-4 shrink-0 text-[#2d8b8b]"
                      aria-hidden="true"
                    />
                    <div className="space-y-1.5">
                      <p className="font-semibold text-[#1a2332]">
                        {t('powerOff.sharedServicesTitle')}
                      </p>
                      <p className="text-[#4a5b6c]">{t('powerOff.sharedServicesNote')}</p>
                      <ul className="space-y-1 pt-0.5">
                        {services.shared_services.map((svc) => (
                          <li key={svc.id} className="font-mono text-[11px] text-[#1a2332]">
                            {svc.label} ({svc.url}) — {svc.note}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              )}

              {hasActiveJobs && services && (
                <div
                  role="alert"
                  data-testid="power-off-active-jobs-warning"
                  className="rounded-[8px] border border-[#b8732a]/35 bg-[#fdf5eb] p-3.5 text-xs text-[#8f5414]"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0 text-[#b8732a]"
                      aria-hidden="true"
                    />
                    <div className="space-y-1">
                      <p className="font-semibold">{t('powerOff.activeJobsTitle')}</p>
                      <ul className="list-inside list-disc space-y-0.5">
                        {services.active_jobs.downloads_running > 0 && (
                          <li>
                            {t('powerOff.activeDownloadsWarning', {
                              count: services.active_jobs.downloads_running,
                            })}
                          </li>
                        )}
                        {services.active_jobs.teleprompter_active && (
                          <li>{t('powerOff.activeTeleprompterWarning')}</li>
                        )}
                      </ul>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          <p className="text-xs text-[#4a5b6c]">{t('powerOff.mcpReassurance')}</p>

          {shutdownError && (
            <p role="alert" className="text-xs font-medium text-[#c93b3b]">
              {t('common.errorPrefix')}: {shutdownError}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-[#1a2332]/10 bg-[#f1faee]/60 px-5 py-3.5">
          <button
            ref={cancelBtnRef}
            type="button"
            onClick={onClose}
            disabled={isShuttingDown}
            className="hairline-border rounded-[4px] bg-[#ffffff] px-4 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee] disabled:opacity-50"
          >
            {t('powerOff.cancelBtn')}
          </button>
          <button
            type="button"
            data-testid="confirm-power-off-btn"
            onClick={onConfirmShutdown}
            disabled={isShuttingDown}
            className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#b84a39] px-4 py-2 text-xs font-medium text-white hover:bg-[#9c3b2c] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#b84a39] disabled:opacity-60"
          >
            {isShuttingDown ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Power className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>
              {isShuttingDown ? t('powerOff.shuttingDownBtn') : t('powerOff.confirmBtn')}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
