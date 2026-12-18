import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Cloud, Cpu, Download, Globe, HardDrive, X } from 'lucide-react';
import { apiClient, formatBytes } from '@/api/client';
import { SUPPORTED_LOCALES, UILocale, useI18n } from '@/i18n';
import type { AIMode, AppSettings, HardwareProfile, ModelDownloadStatus } from '@/types/api';
import { GeminiGuideCard } from './GeminiGuideCard';

interface OnboardingWizardProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings | null;
  hardware: HardwareProfile | null;
  onSettingsUpdated: (next: AppSettings) => void;
}

export const OnboardingWizard: React.FC<OnboardingWizardProps> = ({
  isOpen,
  onClose,
  settings,
  hardware,
  onSettingsUpdated,
}) => {
  const { locale, setLocale, t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const [selectedMode, setSelectedMode] = useState<AIMode>(settings?.ai_mode ?? 'local');
  const [selectedModelTier, setSelectedModelTier] = useState<string>(
    settings?.local_llm_tier ?? 'qwen3.5-9b-q6_k',
  );
  const [reuseEcho, setReuseEcho] = useState<boolean>(
    settings?.use_shared_echolearning_models ?? Boolean(hardware?.echolearning_models_found),
  );
  const [downloadStatus, setDownloadStatus] = useState<ModelDownloadStatus | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [keyStatusMsg, setKeyStatusMsg] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [isTestingKey, setIsTestingKey] = useState(false);
  const [isFinishing, setIsFinishing] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  useEffect(() => {
    if (settings) {
      setSelectedMode(settings.ai_mode);
      setSelectedModelTier(settings.local_llm_tier || 'qwen3.5-9b-q6_k');
      setReuseEcho(settings.use_shared_echolearning_models);
    }
  }, [settings]);

  const handleClose = () => {
    dialogRef.current?.close();
    onClose();
  };

  const handleLanguagePick = async (nextLocale: UILocale) => {
    setLocale(nextLocale);
    try {
      const updated = await apiClient.patchSettings({ ui_language: nextLocale });
      onSettingsUpdated(updated);
    } catch {
      // keep local language selection even if offline
    }
  };

  const handleDownloadModels = async () => {
    try {
      const started = await apiClient.startModelDownload({
        model_ids: [selectedModelTier, 'whisper-large-v3-turbo'],
        include_whisper_tiny: true,
        reuse_echolearning: reuseEcho,
      });
      setDownloadStatus({
        job_id: started.job_id,
        status: started.status,
        current_file: null,
        progress_pct: 5,
        bytes_downloaded: 0,
        bytes_total: 0,
        error: null,
      });
      const poll = async () => {
        try {
          const status = await apiClient.getModelDownloadStatus(started.job_id);
          setDownloadStatus(status);
          if (status.status !== 'completed' && status.status !== 'error') {
            window.setTimeout(poll, 1000);
          }
        } catch (err) {
          setDownloadStatus((prev) =>
            prev
              ? { ...prev, status: 'error', error: err instanceof Error ? err.message : 'Download check failed' }
              : null,
          );
        }
      };
      window.setTimeout(poll, 800);
    } catch (err) {
      setDownloadStatus({
        job_id: 'error',
        status: 'error',
        current_file: null,
        progress_pct: 0,
        bytes_downloaded: 0,
        bytes_total: 0,
        error: err instanceof Error ? err.message : 'Download request failed',
      });
    }
  };

  const handleTestAndSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = apiKeyInput.trim();
    if (!trimmed) return;
    setIsTestingKey(true);
    setKeyError(null);
    setKeyStatusMsg(null);
    try {
      await apiClient.saveGeminiKey(trimmed);
      const testRes = await apiClient.testGeminiKey(trimmed);
      if (!testRes.ok) {
        setKeyError(testRes.message);
      } else {
        setKeyStatusMsg(`${t('onboarding.keySavedSuccess')} (${testRes.message})`);
        setApiKeyInput('');
        const updated = await apiClient.patchSettings({ ai_mode: 'cloud' });
        onSettingsUpdated(updated);
      }
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Failed to verify Gemini API key');
    } finally {
      setIsTestingKey(false);
    }
  };

  const handleFinish = async () => {
    setIsFinishing(true);
    try {
      const updated = await apiClient.patchSettings({
        onboarding_completed: true,
        ui_language: locale,
        ai_mode: selectedMode,
        local_llm_tier: selectedModelTier,
        use_shared_echolearning_models: reuseEcho,
      });
      onSettingsUpdated(updated);
    } catch {
      // still allow closing if backend unavailable
    } finally {
      setIsFinishing(false);
      handleClose();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="onboarding-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        handleClose();
      }}
      className="modal-shadow m-auto w-[min(94vw,920px)] max-h-[90vh] overflow-y-auto rounded-[8px] border border-[#1a2332]/15 bg-[#ffffff] p-0 text-[#1a2332]"
    >
      <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[#1a2332]/10 bg-[#1a2332] px-5 py-4 text-white">
        <div>
          <h1 id="onboarding-dialog-title" className="font-heading text-lg font-semibold">
            {t('onboarding.title')}
          </h1>
          <p className="text-xs text-[#f1faee]/80">{t('onboarding.subtitle')}</p>
        </div>
        <button
          type="button"
          onClick={handleClose}
          aria-label={t('common.close')}
          className="inline-flex h-8 w-8 items-center justify-center rounded-[4px] text-[#f1faee]/80 hover:bg-[#243247] hover:text-white"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="space-y-6 p-5 sm:p-6">
        {/* Step 1: UI Language */}
        <section className="space-y-2.5">
          <div className="flex items-center gap-2 font-heading text-sm font-semibold text-[#1a2332]">
            <Globe className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
            <h2>{t('onboarding.step1Title')}</h2>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {SUPPORTED_LOCALES.map((loc) => {
              const active = locale === loc.code;
              return (
                <button
                  key={loc.code}
                  type="button"
                  onClick={() => handleLanguagePick(loc.code)}
                  className={`rounded-[4px] px-3 py-2 text-sm font-medium transition-colors ${
                    active
                      ? 'bg-[#2d8b8b] text-white'
                      : 'hairline-border bg-[#f1faee] text-[#1a2332] hover:bg-[#a8dadc]/30'
                  }`}
                >
                  {loc.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* Step 2: Local Mode vs Google Gemini Cloud BYOK */}
        <section className="space-y-3">
          <h2 className="font-heading text-sm font-semibold text-[#1a2332]">
            {t('onboarding.step2Title')}
          </h2>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Local Mode Card */}
            <div
              className={`rounded-[8px] p-4 transition-colors ${
                selectedMode === 'local'
                  ? 'border-2 border-[#2d8b8b] bg-[#f1faee]/60'
                  : 'hairline-border bg-[#ffffff]'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedMode('local')}
                  className="flex items-center gap-2 text-left"
                >
                  <Cpu className="h-5 w-5 text-[#2d8b8b]" aria-hidden="true" />
                  <span className="font-heading text-sm font-semibold text-[#1a2332]">
                    {t('onboarding.localCardTitle')}
                  </span>
                </button>
                <span className="rounded-[4px] bg-[#a8dadc]/35 px-2 py-0.5 text-[11px] font-medium text-[#1a2332]">
                  {t('onboarding.defaultModelBadge')}
                </span>
              </div>
              <p className="mt-1.5 text-xs text-[#4a5b6c]">{t('onboarding.localCardDesc')}</p>

              {/* Detected Hardware Badge */}
              {hardware && (
                <div className="hairline-border mt-3 flex items-center gap-2 rounded-[4px] bg-[#ffffff] px-2.5 py-1.5 text-xs text-[#1a2332]">
                  <HardDrive className="h-3.5 w-3.5 shrink-0 text-[#2d8b8b]" aria-hidden="true" />
                  <span className="font-medium">{t('onboarding.hardwareBadge')}:</span>
                  <span className="tabular-nums text-[#4a5b6c]">
                    {hardware.cpu_brand} · {hardware.ram_gb} GB RAM · {hardware.free_disk_gb.toFixed(1)} GB free
                  </span>
                </div>
              )}

              <div className="mt-3">
                <label
                  htmlFor="onboarding-local-model"
                  className="block text-xs font-medium text-[#1a2332]"
                >
                  {t('onboarding.modelSelectLabel')}
                </label>
                <select
                  id="onboarding-local-model"
                  value={selectedModelTier}
                  onChange={(e) => {
                    setSelectedModelTier(e.target.value);
                    setSelectedMode('local');
                  }}
                  className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-2.5 py-2 text-xs text-[#1a2332]"
                >
                  <option value="qwen3.5-9b-q6_k">{t('onboarding.modelOption9bQ6')}</option>
                  <option value="qwen3.5-9b-q4_k_m">{t('onboarding.modelOption9bQ4')}</option>
                  <option value="qwen3.5-4b-q6_k">{t('onboarding.modelOption4bQ6')}</option>
                </select>
              </div>

              <label className="mt-3 flex items-start gap-2 text-xs text-[#1a2332]">
                <input
                  type="checkbox"
                  checked={reuseEcho}
                  onChange={(e) => setReuseEcho(e.target.checked)}
                  className="mt-0.5 accent-[#2d8b8b]"
                />
                <span>
                  <span className="font-medium">{t('onboarding.echoReuseToggle')}</span>
                  <span className="block text-[11px] text-[#4a5b6c]">
                    {hardware?.echolearning_models_found
                      ? t('onboarding.echoReuseDetected')
                      : t('onboarding.echoReuseNotFound')}
                  </span>
                </span>
              </label>

              <div className="mt-3 space-y-2">
                <button
                  type="button"
                  onClick={handleDownloadModels}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-[4px] bg-[#2d8b8b] px-3 py-2 text-xs font-medium text-white hover:bg-[#237171]"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('onboarding.startDownloadBtn')}</span>
                </button>

                {downloadStatus && (
                  <div className="hairline-border rounded-[4px] bg-[#ffffff] p-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[#1a2332]">
                        {downloadStatus.current_file ?? t('onboarding.downloadingLabel')}
                      </span>
                      <span className="tabular-nums font-medium text-[#2d8b8b]">
                        {Math.round(downloadStatus.progress_pct)}%
                      </span>
                    </div>
                    <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[#1a2332]/10">
                      <div
                        className="h-full bg-[#2d8b8b] transition-all"
                        style={{ width: `${Math.min(100, Math.max(0, downloadStatus.progress_pct))}%` }}
                      />
                    </div>
                    {downloadStatus.bytes_total > 0 && (
                      <p className="tabular-nums mt-1 text-[11px] text-[#4a5b6c]">
                        {formatBytes(downloadStatus.bytes_downloaded)} /{' '}
                        {formatBytes(downloadStatus.bytes_total)}
                      </p>
                    )}
                    {downloadStatus.error && (
                      <p className="mt-1 text-[11px] text-[#c93b3b]">{downloadStatus.error}</p>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Cloud BYOK Card (Google Gemini ONLY) */}
            <div
              className={`rounded-[8px] p-4 transition-colors ${
                selectedMode === 'cloud'
                  ? 'border-2 border-[#2d8b8b] bg-[#f1faee]/60'
                  : 'hairline-border bg-[#ffffff]'
              }`}
            >
              <button
                type="button"
                onClick={() => setSelectedMode('cloud')}
                className="flex items-center gap-2 text-left"
              >
                <Cloud className="h-5 w-5 text-[#2d8b8b]" aria-hidden="true" />
                <span className="font-heading text-sm font-semibold text-[#1a2332]">
                  {t('onboarding.cloudCardTitle')}
                </span>
              </button>
              <p className="mt-1.5 text-xs text-[#4a5b6c]">{t('onboarding.cloudCardDesc')}</p>

              <div className="mt-3">
                <GeminiGuideCard />
              </div>

              <form onSubmit={handleTestAndSaveKey} className="mt-3 space-y-2">
                <label
                  htmlFor="onboarding-gemini-key"
                  className="block text-xs font-medium text-[#1a2332]"
                >
                  {t('onboarding.apiKeyLabel')}
                </label>
                <div className="flex gap-2">
                  <input
                    id="onboarding-gemini-key"
                    type="password"
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={t('onboarding.apiKeyPlaceholder')}
                    autoComplete="off"
                    className="hairline-border flex-1 rounded-[4px] bg-[#ffffff] px-2.5 py-1.5 text-xs text-[#1a2332]"
                  />
                  <button
                    type="submit"
                    disabled={isTestingKey || !apiKeyInput.trim()}
                    className="rounded-[4px] bg-[#2d8b8b] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
                  >
                    {isTestingKey ? t('onboarding.testingKey') : t('onboarding.testAndSaveBtn')}
                  </button>
                </div>

                {settings?.gemini_key?.configured && (
                  <p className="inline-flex items-center gap-1 text-xs font-medium text-[#2d8b8b]">
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {t('settings.currentKeyLabel')}: {settings.gemini_key.mask}
                    </span>
                  </p>
                )}

                {keyStatusMsg && (
                  <p role="status" className="text-xs font-medium text-[#2d8b8b]">
                    {keyStatusMsg}
                  </p>
                )}
                {keyError && (
                  <p role="alert" className="text-xs font-medium text-[#c93b3b]">
                    {keyError}
                  </p>
                )}
              </form>

              <p className="mt-3 text-[11px] text-[#4a5b6c]">{t('onboarding.hybridNote')}</p>
            </div>
          </div>
        </section>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[#1a2332]/10 bg-[#f1faee] px-5 py-3.5">
        <button
          type="button"
          onClick={handleClose}
          className="hairline-border rounded-[4px] bg-[#ffffff] px-4 py-2 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
        >
          {t('onboarding.skipForNowBtn')}
        </button>
        <button
          type="button"
          onClick={handleFinish}
          disabled={isFinishing}
          className="rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
        >
          {t('onboarding.finishSetupBtn')}
        </button>
      </div>
    </dialog>
  );
};
