import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Globe,
  KeyRound,
  PlugZap,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  Wrench,
} from 'lucide-react';
import { apiClient } from '@/api/client';
import { SUPPORTED_LOCALES, UILocale, useI18n } from '@/i18n';
import type {
  AIMode,
  AppSettings,
  GeminiPlanTier,
  HealthStatus,
  TaskRouteKey,
  WikiMaintenanceReport,
  WikiStats,
} from '@/types/api';
import { GeminiGuideCard } from './GeminiGuideCard';

interface SettingsViewProps {
  settings: AppSettings | null;
  health: HealthStatus | null;
  onSettingsUpdated: (next: AppSettings) => void;
  onMaintenanceDone?: () => void;
}

const TASK_KEYS: { key: TaskRouteKey; labelKey: string }[] = [
  { key: 'transcription', labelKey: 'settings.taskTranscription' },
  { key: 'cleanup', labelKey: 'settings.taskCleanup' },
  { key: 'structuring', labelKey: 'settings.taskStructuring' },
  { key: 'wiki_ingest', labelKey: 'settings.taskWikiIngest' },
  { key: 'ask_wiki', labelKey: 'settings.taskAskWiki' },
  { key: 'teleprompter', labelKey: 'settings.taskTeleprompter' },
];

type McpToolTab = 'antigravity' | 'codex' | 'claude';

const MCP_SNIPPETS: Record<McpToolTab, { label: string; configPath: string; code: string }> = {
  antigravity: {
    label: 'Google Antigravity',
    configPath: '~/.gemini/antigravity/mcp_config.json',
    code: `{
  "mcpServers": {
    "voicenotetaker": {
      "command": "/Volumes/NINJA_EXT/PersonalApplications/ADKApplications/VoiceNoteTaker/.venv/bin/python",
      "args": ["-B", "-m", "voicenotetaker.mcp_server"]
    }
  }
}`,
  },
  codex: {
    label: 'OpenAI Codex',
    configPath: '.codex/config.toml',
    code: `[mcp_servers.voicenotetaker]
command = "VoiceNoteTaker/.venv/bin/python"
args = ["-B", "-m", "voicenotetaker.mcp_server"]`,
  },
  claude: {
    label: 'Claude Code',
    configPath: '.mcp.json',
    code: `{
  "mcpServers": {
    "voicenotetaker": {
      "command": "VoiceNoteTaker/.venv/bin/python",
      "args": ["-B", "-m", "voicenotetaker.mcp_server"]
    }
  }
}`,
  },
};

const MCP_PRINT_CONFIG_CMD =
  'VoiceNoteTaker/.venv/bin/python -B -m voicenotetaker.mcp_server --print-config';

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  health,
  onSettingsUpdated,
  onMaintenanceDone,
}) => {
  const { locale, setLocale, t } = useI18n();

  const [aiMode, setAiMode] = useState<AIMode>(settings?.ai_mode ?? 'local');
  const [localTier, setLocalTier] = useState<string>(
    settings?.local_llm_tier ?? 'qwen3.5-9b-q6_k',
  );
  const [lowMemorySaver, setLowMemorySaver] = useState<boolean>(
    settings?.low_memory_saver ?? true,
  );
  const [autoFallbackToLocal, setAutoFallbackToLocal] = useState<boolean>(
    settings?.auto_fallback_to_local ?? true,
  );
  const [geminiPlanTier, setGeminiPlanTier] = useState<GeminiPlanTier>(
    settings?.gemini_plan_tier ?? 'free',
  );
  const [taskRouting, setTaskRouting] = useState(settings?.task_routing);

  const [geminiInput, setGeminiInput] = useState('');
  const [showGuide, setShowGuide] = useState(false);
  const [keyMessage, setKeyMessage] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [isTestingKey, setIsTestingKey] = useState(false);

  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [saveToast, setSaveToast] = useState<string | null>(null);

  const [wikiStats, setWikiStats] = useState<WikiStats | null>(null);
  const [maintenanceReport, setMaintenanceReport] = useState<WikiMaintenanceReport | null>(null);
  const [isRunningMaintenance, setIsRunningMaintenance] = useState(false);
  const [maintenanceError, setMaintenanceError] = useState<string | null>(null);
  const [activeMcpTab, setActiveMcpTab] = useState<McpToolTab>('antigravity');
  const [mcpCopyState, setMcpCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [mcpCmdCopyState, setMcpCmdCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mcpCopyTimerRef = useRef<number | null>(null);
  const mcpCmdCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (mcpCopyTimerRef.current) window.clearTimeout(mcpCopyTimerRef.current);
      if (mcpCmdCopyTimerRef.current) window.clearTimeout(mcpCmdCopyTimerRef.current);
    };
  }, []);

  const handleCopyMcpSnippet = async (text: string, target: 'snippet' | 'cmd') => {
    const timerRef = target === 'snippet' ? mcpCopyTimerRef : mcpCmdCopyTimerRef;
    const setState = target === 'snippet' ? setMcpCopyState : setMcpCmdCopyState;
    if (timerRef.current) window.clearTimeout(timerRef.current);
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
    timerRef.current = window.setTimeout(() => setState('idle'), 2000);
  };

  useEffect(() => {
    if (settings) {
      setAiMode(settings.ai_mode);
      setLocalTier(settings.local_llm_tier || 'qwen3.5-9b-q6_k');
      setLowMemorySaver(settings.low_memory_saver);
      setAutoFallbackToLocal(settings.auto_fallback_to_local ?? true);
      setGeminiPlanTier(settings.gemini_plan_tier ?? 'free');
      setTaskRouting(settings.task_routing);
    }
  }, [settings]);

  useEffect(() => {
    apiClient
      .getWikiStats()
      .then((stats) => setWikiStats(stats))
      .catch(() => {});
  }, []);

  const handleUiLanguageChange = async (next: UILocale) => {
    setLocale(next);
    try {
      const updated = await apiClient.patchSettings({ ui_language: next });
      onSettingsUpdated(updated);
    } catch {
      // keep UI locale update locally
    }
  };

  const handleModeSwitch = (mode: AIMode) => {
    setAiMode(mode);
    if (mode === 'local') {
      setTaskRouting({
        transcription: { provider: 'local', model: 'whisper-large-v3-turbo' },
        cleanup: { provider: 'local', model: localTier },
        structuring: { provider: 'local', model: localTier },
        wiki_ingest: { provider: 'local', model: localTier },
        ask_wiki: { provider: 'local', model: localTier },
        teleprompter: { provider: 'local', model: 'sensevoice-small-int8' },
      });
    } else if (mode === 'cloud') {
      setTaskRouting({
        transcription: {
          provider: 'gemini',
          model: settings?.available_gemini_models?.transcription?.[0] ?? 'gemini-3.5-transcribe',
        },
        cleanup: {
          provider: 'gemini',
          model: settings?.available_gemini_models?.cleanup?.[0] ?? 'gemini-4-hydrogen',
        },
        structuring: {
          provider: 'gemini',
          model: settings?.available_gemini_models?.structuring?.[0] ?? 'gemini-4-hydrogen',
        },
        wiki_ingest: {
          provider: 'gemini',
          model: settings?.available_gemini_models?.wiki_ingest?.[0] ?? 'gemini-4-hydrogen',
        },
        ask_wiki: {
          provider: 'gemini',
          model: settings?.available_gemini_models?.ask_wiki?.[0] ?? 'gemini-4-hydrogen',
        },
        teleprompter: {
          provider: 'gemini',
          model: settings?.available_gemini_models?.teleprompter?.[0] ?? 'gemini-3.5-transcribe-live',
        },
      });
    }
  };

  const handleSaveSettings = async () => {
    setIsSavingSettings(true);
    setSaveToast(null);
    try {
      const updated = await apiClient.patchSettings({
        ui_language: locale,
        ai_mode: aiMode,
        local_llm_tier: localTier,
        low_memory_saver: lowMemorySaver,
        auto_fallback_to_local: autoFallbackToLocal,
        gemini_plan_tier: geminiPlanTier,
        task_routing: taskRouting,
      });
      if (aiMode === 'local' && health?.llm?.status !== 'ready') {
        await apiClient.startLocalServers({ model_id: localTier }).catch(() => {});
      }
      onSettingsUpdated(updated);
      setSaveToast(t('settings.settingsSavedToast'));
    } catch (err) {
      setSaveToast(
        `${t('common.errorPrefix')}: ${err instanceof Error ? err.message : 'Save failed'}`,
      );
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleSaveAndTestGemini = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = geminiInput.trim();
    if (!trimmed) return;
    setIsTestingKey(true);
    setKeyMessage(null);
    setKeyError(null);
    try {
      await apiClient.saveGeminiKey(trimmed);
      const testRes = await apiClient.testGeminiKey(trimmed);
      if (testRes.ok) {
        setKeyMessage(`${t('onboarding.keySavedSuccess')} (${testRes.message})`);
        setGeminiInput('');
      } else {
        setKeyError(testRes.message);
      }
      const refreshed = await apiClient.getSettings();
      onSettingsUpdated(refreshed);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Failed to save Gemini key');
    } finally {
      setIsTestingKey(false);
    }
  };

  const handleClearGemini = async () => {
    setKeyMessage(null);
    setKeyError(null);
    try {
      await apiClient.clearGeminiKey();
      const refreshed = await apiClient.getSettings();
      onSettingsUpdated(refreshed);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Failed to clear Gemini key');
    }
  };

  const handleRunMaintenance = async () => {
    setIsRunningMaintenance(true);
    setMaintenanceError(null);
    try {
      const report = await apiClient.runWikiMaintenance();
      setMaintenanceReport(report);
      setWikiStats(report.stats);
      onMaintenanceDone?.();
    } catch (err) {
      setMaintenanceError(err instanceof Error ? err.message : 'Maintenance failed');
    } finally {
      setIsRunningMaintenance(false);
    }
  };

  const handleGeminiTierChange = async (nextTier: GeminiPlanTier) => {
    setGeminiPlanTier(nextTier);
    try {
      const updated = await apiClient.patchSettings({ gemini_plan_tier: nextTier });
      onSettingsUpdated(updated);
    } catch {
      // will still persist when Save Settings is clicked
    }
  };

  const updateRouteProvider = (task: TaskRouteKey, provider: 'local' | 'gemini') => {
    if (!taskRouting) return;
    const defaultLocalModel =
      task === 'transcription'
        ? 'whisper-large-v3-turbo'
        : task === 'teleprompter'
          ? 'sensevoice-small-int8'
          : localTier;
    const defaultModel =
      provider === 'local'
        ? defaultLocalModel
        : settings?.available_gemini_models?.[task]?.[0] ?? 'gemini-4-hydrogen';
    setTaskRouting({
      ...taskRouting,
      [task]: { provider, model: defaultModel },
    });
    if (aiMode !== 'hybrid') {
      setAiMode('hybrid');
      setSaveToast(t('settings.hybridAutoSwitchedToast'));
    }
  };

  const updateRouteModel = (task: TaskRouteKey, model: string) => {
    if (!taskRouting) return;
    setTaskRouting({
      ...taskRouting,
      [task]: { ...taskRouting[task], model },
    });
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 sm:p-6">
      <h1 className="font-heading text-2xl font-semibold text-[#1a2332]">{t('settings.title')}</h1>

      {/* 1. 4-Language UI Switcher */}
      <section className="hairline-border rounded-[8px] bg-[#ffffff] p-5">
        <div className="flex items-center gap-2">
          <Globe className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
          <h2 className="font-heading text-base font-semibold text-[#1a2332]">
            {t('settings.uiLanguageSection')}
          </h2>
        </div>
        <p className="mt-1 text-xs text-[#4a5b6c]">{t('settings.uiLanguageDesc')}</p>

        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {SUPPORTED_LOCALES.map((loc) => (
            <button
              key={loc.code}
              type="button"
              onClick={() => handleUiLanguageChange(loc.code)}
              className={`rounded-[4px] px-3 py-2 text-xs font-medium transition-colors ${
                locale === loc.code
                  ? 'bg-[#2d8b8b] text-white'
                  : 'hairline-border bg-[#f1faee] text-[#1a2332] hover:bg-[#a8dadc]/30'
              }`}
            >
              {loc.label}
            </button>
          ))}
        </div>
      </section>

      {/* 2. AI Mode, Local Runtime & Gemini BYOK Vault */}
      <section className="hairline-border space-y-5 rounded-[8px] bg-[#ffffff] p-5">
        <div className="flex items-center gap-2">
          <Cpu className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
          <h2 className="font-heading text-base font-semibold text-[#1a2332]">
            {t('settings.aiModeSection')}
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {(
            [
              { id: 'local', label: t('settings.modeLocal') },
              { id: 'cloud', label: t('settings.modeCloud') },
              { id: 'hybrid', label: t('settings.modeHybrid') },
            ] as const
          ).map((mode) => (
            <button
              key={mode.id}
              type="button"
              onClick={() => handleModeSwitch(mode.id)}
              className={`rounded-[4px] px-3 py-2.5 text-xs font-medium transition-colors ${
                aiMode === mode.id
                  ? 'bg-[#2d8b8b] text-white'
                  : 'hairline-border bg-[#f1faee] text-[#1a2332] hover:bg-[#a8dadc]/30'
              }`}
            >
              {mode.label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          {/* Local Runtime Info */}
          <div className="hairline-border space-y-3 rounded-[8px] bg-[#f1faee] p-4">
            <h3 className="font-heading text-sm font-semibold text-[#1a2332]">
              {t('settings.localRuntimeTitle')}
            </h3>
            <dl className="space-y-1.5 text-xs">
              <div className="flex justify-between gap-2">
                <dt className="text-[#4a5b6c]">{t('settings.llamaEndpoint')}</dt>
                <dd className="tabular-nums font-mono text-[#1a2332]">
                  {health?.llm?.url ?? 'http://127.0.0.1:8080/v1'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#4a5b6c]">{t('settings.whisperEndpoint')}</dt>
                <dd className="tabular-nums font-mono text-[#1a2332]">
                  {health?.whisper?.url ?? 'http://127.0.0.1:18081'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#4a5b6c]">{t('settings.teleprompterWhisper')}</dt>
                <dd className="tabular-nums font-mono text-[#1a2332]">
                  {health?.teleprompter_whisper?.url ?? 'http://127.0.0.1:18082'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#4a5b6c]">{t('settings.liveSttModelsLabel')}</dt>
                <dd className="text-right text-[11px] font-medium text-[#1a2332]">
                  {settings?.whisper_models_status?.local?.sensevoice_installed ||
                  settings?.whisper_models_status?.echo?.sensevoice_installed ? (
                    <span className="text-[#2d8b8b]">{t('settings.sensevoiceReadyBadge')}</span>
                  ) : (
                    <span className="text-[#8f5414]">{t('settings.sensevoiceFallbackNote')}</span>
                  )}
                </dd>
              </div>
            </dl>

            <div>
              <label
                htmlFor="settings-local-tier"
                className="block text-xs font-medium text-[#1a2332]"
              >
                {t('settings.defaultLocalModel')}
              </label>
              <select
                id="settings-local-tier"
                value={localTier}
                onChange={(e) => setLocalTier(e.target.value)}
                className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-2.5 py-1.5 text-xs text-[#1a2332]"
              >
                <option value="qwen3.5-9b-q6_k">{t('onboarding.modelOption9bQ6')}</option>
                <option value="qwen3.5-9b-q4_k_m">{t('onboarding.modelOption9bQ4')}</option>
                <option value="qwen3.5-4b-q6_k">{t('onboarding.modelOption4bQ6')}</option>
                <option value="qwen3.5-27b-q4_k_m">Qwen3.5-27B Q4_K_M</option>
                <option value="qwen3.5-35b-a3b-q4_k_m">Qwen3.5-35B-A3B Q4_K_M</option>
              </select>
            </div>

            <label className="flex items-start gap-2 text-xs text-[#1a2332]">
              <input
                type="checkbox"
                checked={lowMemorySaver}
                onChange={(e) => setLowMemorySaver(e.target.checked)}
                className="mt-0.5 accent-[#2d8b8b]"
              />
              <span>{t('settings.lowMemorySaver')}</span>
            </label>

            <label className="flex items-start gap-2 text-xs text-[#1a2332]">
              <input
                type="checkbox"
                data-testid="settings-auto-fallback-checkbox"
                checked={autoFallbackToLocal}
                onChange={(e) => setAutoFallbackToLocal(e.target.checked)}
                className="mt-0.5 accent-[#2d8b8b]"
              />
              <span>{t('settings.autoFallbackLabel')}</span>
            </label>
          </div>

          {/* Gemini BYOK Key Vault (NO OpenAI) */}
          <div className="hairline-border space-y-3 rounded-[8px] bg-[#ffffff] p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <KeyRound className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
                <h3 className="font-heading text-sm font-semibold text-[#1a2332]">
                  {t('settings.geminiVaultTitle')}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide((v) => !v)}
                className="text-xs font-medium text-[#2d8b8b] hover:text-[#237171]"
              >
                {t('settings.showGuideToggle')}
              </button>
            </div>
            <p className="text-xs text-[#4a5b6c]">{t('settings.geminiVaultDesc')}</p>

            {showGuide && <GeminiGuideCard />}

            <div className="hairline-border flex items-center justify-between rounded-[4px] bg-[#f1faee] px-3 py-2 text-xs">
              <span className="text-[#4a5b6c]">{t('settings.currentKeyLabel')}:</span>
              <span className="font-mono font-medium text-[#1a2332]">
                {settings?.gemini_key?.configured
                  ? settings.gemini_key.mask
                  : t('settings.noKeyStored')}
              </span>
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="settings-gemini-tier"
                  className="text-xs font-medium text-[#1a2332]"
                >
                  {t('settings.geminiTierLabel')}
                </label>
                {settings?.gemini_quota_profile && (
                  <span
                    data-testid="settings-quota-profile-badge"
                    className="inline-flex items-center rounded-[4px] border border-[#b8732a]/30 bg-[#fdf5eb] px-2 py-0.5 text-[11px] font-medium text-[#8f5414]"
                  >
                    {settings.gemini_quota_profile.detected_stt_tpm
                      ? t('settings.geminiDetectedBadge', {
                          tier: settings.gemini_quota_profile.detected_tier,
                          tpm: settings.gemini_quota_profile.detected_stt_tpm.toLocaleString(),
                        })
                      : t('settings.geminiDetectedBadgeNoTpm', {
                          tier: settings.gemini_quota_profile.detected_tier,
                        })}
                  </span>
                )}
              </div>
              <select
                id="settings-gemini-tier"
                data-testid="settings-gemini-tier-select"
                value={geminiPlanTier}
                onChange={(e) => handleGeminiTierChange(e.target.value as GeminiPlanTier)}
                className="hairline-border w-full rounded-[4px] bg-[#ffffff] px-2.5 py-1.5 text-xs text-[#1a2332]"
              >
                <option value="free">{t('settings.geminiTierFree')}</option>
                <option value="paid">{t('settings.geminiTierPaid')}</option>
              </select>
            </div>

            <form onSubmit={handleSaveAndTestGemini} className="flex gap-2">
              <label htmlFor="settings-gemini-input" className="visually-hidden">
                {t('onboarding.apiKeyLabel')}
              </label>
              <input
                id="settings-gemini-input"
                type="password"
                value={geminiInput}
                onChange={(e) => setGeminiInput(e.target.value)}
                placeholder={t('settings.newKeyPlaceholder')}
                autoComplete="off"
                className="hairline-border flex-1 rounded-[4px] bg-[#ffffff] px-2.5 py-1.5 text-xs text-[#1a2332]"
              />
              <button
                type="submit"
                disabled={isTestingKey || !geminiInput.trim()}
                className="rounded-[4px] bg-[#2d8b8b] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
              >
                {isTestingKey ? t('onboarding.testingKey') : t('settings.saveTestKeyBtn')}
              </button>
              {settings?.gemini_key?.configured && (
                <button
                  type="button"
                  onClick={handleClearGemini}
                  aria-label={t('settings.clearKeyBtn')}
                  className="hairline-border inline-flex items-center gap-1 rounded-[4px] px-2.5 py-1.5 text-xs font-medium text-[#c93b3b] hover:bg-[#c93b3b]/10"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('settings.clearKeyBtn')}</span>
                </button>
              )}
            </form>

            {keyMessage && (
              <p role="status" className="text-xs font-medium text-[#2d8b8b]">
                {keyMessage}
              </p>
            )}
            {keyError && (
              <p role="alert" className="text-xs font-medium text-[#c93b3b]">
                {keyError}
              </p>
            )}
          </div>
        </div>

        {/* 6-Task Model Router */}
        {taskRouting && (
          <div className="space-y-3 border-t border-[#1a2332]/10 pt-4">
            <div>
              <h3 className="font-heading text-sm font-semibold text-[#1a2332]">
                {t('settings.modelRouterSection')}
              </h3>
              <p className="text-xs text-[#4a5b6c]">{t('settings.modelRouterDesc')}</p>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {TASK_KEYS.map(({ key, labelKey }) => {
                const route = taskRouting[key];
                const geminiOptions = settings?.available_gemini_models?.[key] ?? [
                  'gemini-4-hydrogen',
                ];
                return (
                  <div
                    key={key}
                    className="hairline-border flex flex-col gap-2 rounded-[4px] bg-[#f1faee] p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-medium text-[#1a2332]">{t(labelKey)}</div>
                      {key === 'teleprompter' && route.provider === 'local' && (
                        <span className="text-[10px] text-[#4a5b6c]">
                          {t('settings.teleprompterLocalDefaultHint')}
                        </span>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <select
                        aria-label={`${t(labelKey)} provider`}
                        value={route.provider}
                        onChange={(e) =>
                          updateRouteProvider(key, e.target.value as 'local' | 'gemini')
                        }
                        className="hairline-border rounded-[4px] bg-[#ffffff] px-2 py-1.5 text-xs text-[#1a2332]"
                      >
                        <option value="local">Local</option>
                        <option value="gemini">Google Gemini</option>
                      </select>

                      {route.provider === 'gemini' ? (
                        <select
                          aria-label={`${t(labelKey)} model`}
                          value={route.model}
                          onChange={(e) => updateRouteModel(key, e.target.value)}
                          className="hairline-border flex-1 rounded-[4px] bg-[#ffffff] px-2 py-1.5 text-xs text-[#1a2332]"
                        >
                          {geminiOptions.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label={`${t(labelKey)} model`}
                          type="text"
                          value={route.model}
                          onChange={(e) => updateRouteModel(key, e.target.value)}
                          className="hairline-border flex-1 rounded-[4px] bg-[#ffffff] px-2 py-1.5 text-xs text-[#1a2332]"
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-3 border-t border-[#1a2332]/10 pt-4">
          {saveToast ? (
            <span role="status" className="text-xs font-medium text-[#2d8b8b]">
              {saveToast}
            </span>
          ) : (
            <span />
          )}
          <button
            type="button"
            onClick={handleSaveSettings}
            disabled={isSavingSettings}
            className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-4 py-2 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('settings.saveSettingsBtn')}</span>
          </button>
        </div>
      </section>

      {/* 3. Personal Notes Wiki Maintenance Panel */}
      <section className="hairline-border space-y-4 rounded-[8px] bg-[#ffffff] p-5">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div>
            <div className="flex items-center gap-2">
              <Wrench className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
              <h2 className="font-heading text-base font-semibold text-[#1a2332]">
                {t('settings.wikiMaintenanceSection')}
              </h2>
            </div>
            <p className="mt-1 text-xs text-[#4a5b6c]">{t('settings.wikiMaintenanceDesc')}</p>
          </div>

          <button
            type="button"
            onClick={handleRunMaintenance}
            disabled={isRunningMaintenance}
            className="inline-flex shrink-0 items-center gap-2 rounded-[4px] bg-[#2d8b8b] px-4 py-2.5 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-4 w-4 ${isRunningMaintenance ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>
              {isRunningMaintenance
                ? t('settings.runningMaintenance')
                : t('settings.runMaintenanceBtn')}
            </span>
          </button>
        </div>

        {/* Vault Stats */}
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="hairline-border rounded-[4px] bg-[#f1faee] p-3">
            <dt className="text-[11px] text-[#4a5b6c]">{t('home.totalNotes')}</dt>
            <dd className="tabular-nums mt-0.5 font-heading text-lg font-semibold text-[#1a2332]">
              {wikiStats?.total_notes ?? 0}
            </dd>
          </div>
          <div className="rounded-[4px] bg-[#a8dadc]/25 p-3">
            <dt className="text-[11px] text-[#1a2332]">{t('home.ingestedNotes')}</dt>
            <dd className="tabular-nums mt-0.5 font-heading text-lg font-semibold text-[#1a2332]">
              {wikiStats?.ingested_count ?? 0}
            </dd>
          </div>
          <div className="rounded-[4px] bg-[#fdf5eb] p-3">
            <dt className="text-[11px] text-[#8f5414]">{t('home.pendingNotes')}</dt>
            <dd className="tabular-nums mt-0.5 font-heading text-lg font-semibold text-[#8f5414]">
              {wikiStats?.un_ingested_count ?? 0}
            </dd>
          </div>
          <div className="hairline-border rounded-[4px] bg-[#ffffff] p-3">
            <dt className="text-[11px] text-[#4a5b6c]">{t('settings.lastRunLabel')}</dt>
            <dd className="tabular-nums mt-0.5 text-xs font-medium text-[#1a2332]">
              {wikiStats?.last_maintenance_at
                ? wikiStats.last_maintenance_at.slice(0, 19).replace('T', ' ')
                : t('settings.neverRun')}
            </dd>
          </div>
        </dl>

        {maintenanceError && (
          <p role="alert" className="text-xs font-medium text-[#c93b3b]">
            {t('common.errorPrefix')}: {maintenanceError}
          </p>
        )}

        {maintenanceReport && (
          <div className="hairline-border space-y-3 rounded-[8px] bg-[#f1faee] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[#2d8b8b]" aria-hidden="true" />
                <span className="font-heading text-sm font-semibold text-[#1a2332]">
                  {t('settings.reportSummaryLabel')}
                </span>
              </div>
              <span className="rounded-[4px] bg-[#a8dadc]/40 px-2.5 py-0.5 text-xs font-medium text-[#1a2332]">
                {maintenanceReport.status === 'repaired'
                  ? t('settings.healthRepaired')
                  : maintenanceReport.status === 'warning'
                    ? t('settings.healthWarning')
                    : t('settings.healthHealthy')}
              </span>
            </div>

            <p className="text-xs text-[#1a2332]">{maintenanceReport.summary}</p>

            {maintenanceReport.checks.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-[#4a5b6c]">
                  {t('settings.checksRunLabel')}
                </h3>
                <ul className="mt-1.5 space-y-1">
                  {maintenanceReport.checks.map((chk) => (
                    <li
                      key={chk.name}
                      className="hairline-border flex items-center justify-between rounded-[4px] bg-[#ffffff] px-3 py-1.5 text-xs"
                    >
                      <span className="inline-flex items-center gap-1.5 font-medium text-[#1a2332]">
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
                        <span>{chk.name}</span>
                      </span>
                      <span className="text-[#4a5b6c]">{chk.detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 4. AI Coding Tool Bridge (MCP) */}
      <section
        data-testid="mcp-bridge-card"
        className="hairline-border space-y-4 rounded-[8px] bg-[#ffffff] p-5"
      >
        <div className="flex items-start gap-2.5">
          <PlugZap className="mt-0.5 h-4 w-4 shrink-0 text-[#2d8b8b]" aria-hidden="true" />
          <div>
            <h2 className="font-heading text-base font-semibold text-[#1a2332]">
              {t('settings.mcpBridgeTitle')}
            </h2>
            <p className="mt-1 text-xs text-[#4a5b6c]">{t('settings.mcpBridgeDesc')}</p>
          </div>
        </div>

        <div
          role="tablist"
          aria-label={t('settings.mcpBridgeTitle')}
          className="flex flex-wrap gap-2"
        >
          {(['antigravity', 'codex', 'claude'] as McpToolTab[]).map((tab) => {
            const isSelected = activeMcpTab === tab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                id={`mcp-tab-${tab}`}
                aria-selected={isSelected}
                aria-controls={`mcp-panel-${tab}`}
                onClick={() => {
                  setActiveMcpTab(tab);
                  setMcpCopyState('idle');
                }}
                className={`rounded-[4px] px-3 py-1.5 text-xs font-medium transition-colors ${
                  isSelected
                    ? 'bg-[#2d8b8b] text-white'
                    : 'hairline-border bg-[#f1faee] text-[#1a2332] hover:bg-[#a8dadc]/30'
                }`}
              >
                {MCP_SNIPPETS[tab].label}
              </button>
            );
          })}
        </div>

        {(() => {
          const activeSnippet = MCP_SNIPPETS[activeMcpTab];
          return (
            <div
              role="tabpanel"
              id={`mcp-panel-${activeMcpTab}`}
              aria-labelledby={`mcp-tab-${activeMcpTab}`}
              className="hairline-border overflow-hidden rounded-[8px] bg-[#1a2332] text-[#f1faee]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-medium text-white">{activeSnippet.label}</span>
                  <code className="rounded-[3px] bg-white/10 px-1.5 py-0.5 font-mono text-[11px] text-[#a8dadc]">
                    {activeSnippet.configPath}
                  </code>
                </div>
                <button
                  type="button"
                  data-testid={`mcp-copy-${activeMcpTab}-btn`}
                  onClick={() => void handleCopyMcpSnippet(activeSnippet.code, 'snippet')}
                  className="inline-flex items-center gap-1 rounded-[4px] border border-white/15 bg-[#243247] px-2.5 py-1 text-[11px] font-medium text-[#f1faee] hover:bg-[#2d8b8b] hover:text-white"
                >
                  {mcpCopyState === 'copied' ? (
                    <Check className="h-3 w-3 text-[#a8dadc]" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3 w-3" aria-hidden="true" />
                  )}
                  <span>
                    {mcpCopyState === 'copied'
                      ? t('noteDetail.copied')
                      : mcpCopyState === 'failed'
                        ? t('noteDetail.copyFailed')
                        : t('settings.mcpCopyBtn')}
                  </span>
                </button>
              </div>
              <pre className="overflow-x-auto p-4 font-mono text-xs leading-relaxed text-[#f1faee]">
                {activeSnippet.code}
              </pre>
            </div>
          );
        })()}

        <div className="hairline-border flex flex-wrap items-center justify-between gap-2 rounded-[4px] bg-[#f1faee] px-3 py-2 text-xs">
          <div className="min-w-0">
            <span className="font-medium text-[#1a2332]">{t('settings.mcpCliHelperLabel')}: </span>
            <code className="break-all font-mono text-[11px] text-[#4a5b6c]">
              {MCP_PRINT_CONFIG_CMD}
            </code>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyMcpSnippet(MCP_PRINT_CONFIG_CMD, 'cmd')}
            className="hairline-border inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-[#ffffff] px-2 py-1 text-[11px] font-medium text-[#1a2332] hover:bg-[#a8dadc]/30"
          >
            {mcpCmdCopyState === 'copied' ? (
              <Check className="h-3 w-3 text-[#2d8b8b]" aria-hidden="true" />
            ) : (
              <Copy className="h-3 w-3" aria-hidden="true" />
            )}
            <span>
              {mcpCmdCopyState === 'copied' ? t('noteDetail.copied') : t('settings.mcpCopyBtn')}
            </span>
          </button>
        </div>
      </section>
    </div>
  );
};
