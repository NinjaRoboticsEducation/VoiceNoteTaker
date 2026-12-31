import React, { useRef, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Download,
  FolderInput,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  clearModelCache,
  downloadModelFromHf,
  importLocalModelFiles,
} from '../stt/modelStore';
import type { ModelStoreStatus } from '../types/extension';
import { ConfirmDialog } from './ConfirmDialog';

export interface OfflineVoiceCardProps {
  status: ModelStoreStatus;
  onStatusChange: (status: ModelStoreStatus) => void;
}

function formatMb(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const OfflineVoiceCard: React.FC<OfflineVoiceCardProps> = ({
  status,
  onStatusChange,
}) => {
  const { t } = useI18n();
  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const isDownloading = status.state === 'downloading';
  const isReady = status.state === 'ready';

  const handleDownload = async () => {
    setError(null);
    setNotice(null);
    const controller = new AbortController();
    abortRef.current = controller;
    const result = await downloadModelFromHf((next) => {
      onStatusChange(next);
    }, controller.signal);
    abortRef.current = null;
    if (result.state === 'ready') {
      setNotice(t('offlineVoice.downloadedToast'));
    } else if (result.error) {
      setError(result.error);
    }
  };

  const handleAbort = () => {
    abortRef.current?.abort();
    abortRef.current = null;
  };

  const handleImportFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;

    const modelFile = files.find((f) => f.name.endsWith('.onnx'));
    const tokensFile = files.find((f) => f.name.endsWith('.txt'));

    if (!modelFile || !tokensFile) {
      setError('Please select BOTH model.int8.onnx and tokens.txt together.');
      return;
    }

    setError(null);
    setNotice(null);
    setImporting(true);
    try {
      const next = await importLocalModelFiles(modelFile, tokensFile, (progress) => {
        onStatusChange(progress);
      });
      onStatusChange(next);
      setNotice(t('offlineVoice.importedToast'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const handleConfirmClear = async () => {
    setConfirmClearOpen(false);
    setError(null);
    setNotice(null);
    const next = await clearModelCache();
    onStatusChange(next);
    setNotice(t('offlineVoice.clearedToast'));
  };

  return (
    <section className="space-y-3 rounded-[8px] border border-[#1a2332]/12 bg-white p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 font-heading text-xs font-bold text-[#1a2332]">
            <Cpu className="h-3.5 w-3.5 shrink-0 text-[#2d8b8b]" aria-hidden="true" />
            <span>{t('offlineVoice.title')}</span>
          </h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[#4a5b6c]">
            {t('offlineVoice.subtitle')}
          </p>
        </div>

        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-[5px] px-2 py-0.5 text-[10px] font-semibold ${
            isReady
              ? 'bg-[#2d8b8b]/12 text-[#237171]'
              : isDownloading || importing
                ? 'bg-[#fdf5eb] text-[#8f5414]'
                : 'bg-[#1a2332]/8 text-[#4a5b6c]'
          }`}
        >
          {isReady && <CheckCircle2 className="h-3 w-3" aria-hidden="true" />}
          <span>
            {isReady
              ? t('offlineVoice.statusReady')
              : importing
                ? t('offlineVoice.statusImporting')
                : isDownloading
                  ? t('offlineVoice.statusDownloading')
                  : t('offlineVoice.statusNotDownloaded')}
          </span>
        </span>
      </div>

      {/* Download / import progress bar */}
      {(isDownloading || importing) && (
        <div className="space-y-1.5 rounded-[7px] border border-[#2d8b8b]/25 bg-[#f1faee] p-2.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="truncate font-medium text-[#1a2332]">
              {status.currentFile || t('offlineVoice.statusDownloading')}
            </span>
            <span className="shrink-0 font-mono tabular-nums text-[#237171]">
              {status.progressPct}% ({formatMb(status.downloadedBytes)} / {formatMb(status.totalBytes)})
            </span>
          </div>
          <progress
            className="studio-progress block h-2 w-full"
            max={100}
            value={Math.max(0, Math.min(100, status.progressPct))}
            aria-label={t('offlineVoice.statusDownloading')}
          />
        </div>
      )}

      {isReady && (
        <div className="flex items-center justify-between gap-2 rounded-[6px] border border-[#2d8b8b]/25 bg-[#f1faee] px-2.5 py-2 text-[11px] text-[#237171]">
          <span className="flex items-center gap-1.5 font-medium">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              SenseVoice v{status.modelVersion} · {formatMb(status.totalBytes)}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setConfirmClearOpen(true)}
            className="inline-flex items-center gap-1 rounded-[5px] border border-[#c93b3b]/30 bg-white px-2 py-0.5 text-[10px] font-medium text-[#c93b3b] transition hover:bg-[#c93b3b]/8"
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
            <span>{t('offlineVoice.clearBtn')}</span>
          </button>
        </div>
      )}

      {/* Action buttons */}
      <div className="flex flex-wrap items-center gap-2">
        {isDownloading ? (
          <button
            type="button"
            onClick={handleAbort}
            className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#c93b3b]/35 bg-white px-3 py-1.5 text-xs font-semibold text-[#c93b3b] transition hover:bg-[#c93b3b]/8"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('offlineVoice.abortBtn')}</span>
          </button>
        ) : (
          !isReady && (
            <button
              type="button"
              disabled={importing || status.storageBackend === 'unavailable'}
              onClick={handleDownload}
              className="inline-flex items-center gap-1.5 rounded-[6px] bg-[#2d8b8b] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#237171] disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('offlineVoice.downloadBtn')}</span>
            </button>
          )
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".onnx,.txt"
          className="hidden"
          onChange={handleImportFiles}
        />
        <button
          type="button"
          disabled={isDownloading || importing || status.storageBackend === 'unavailable'}
          onClick={() => fileInputRef.current?.click()}
          className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#1a2332]/20 bg-white px-2.5 py-1.5 text-xs font-medium text-[#1a2332] transition hover:bg-[#f1faee] disabled:opacity-50"
        >
          <FolderInput className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
          <span>{t('offlineVoice.importBtn')}</span>
        </button>
      </div>

      {notice && (
        <p className="rounded-[6px] border border-[#2d8b8b]/30 bg-[#f1faee] px-2.5 py-1.5 text-[11px] text-[#237171]">
          {notice}
        </p>
      )}

      {(error || status.error) && (
        <p className="rounded-[6px] border border-[#c93b3b]/30 bg-[#c93b3b]/8 px-2.5 py-1.5 text-[11px] text-[#9c2828]">
          {error || status.error}
        </p>
      )}

      <div className="space-y-0.5 text-[10px] leading-snug text-[#4a5b6c]">
        <p>{t('offlineVoice.importHint')}</p>
        <p>{t('offlineVoice.quotaHint')} {t('offlineVoice.fallbackNote')}</p>
        <p className="font-mono text-[9.5px] opacity-80">{t('offlineVoice.modelSourceNote')}</p>
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        title={t('offlineVoice.clearConfirmTitle')}
        body={t('offlineVoice.clearConfirmBody')}
        confirmLabel={t('offlineVoice.clearBtn')}
        cancelLabel={t('common.cancel')}
        danger
        closeAriaLabel={t('common.close')}
        onConfirm={handleConfirmClear}
        onCancel={() => setConfirmClearOpen(false)}
      />
    </section>
  );
};
