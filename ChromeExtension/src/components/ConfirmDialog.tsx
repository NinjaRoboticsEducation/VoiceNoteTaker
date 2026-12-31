import React, { useEffect, useRef } from 'react';
import { AlertTriangle, X } from 'lucide-react';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  body: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  busy?: boolean;
  closeAriaLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  body,
  detail,
  confirmLabel,
  cancelLabel,
  danger = true,
  busy = false,
  closeAriaLabel = 'Close',
  onConfirm,
  onCancel,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="vnt-confirm-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onCancel();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) {
          onCancel();
        }
      }}
      className="m-auto w-[min(360px,calc(100vw-24px))] rounded-[10px] border border-[#1a2332]/15 bg-white p-0 text-[#1a2332] modal-shadow"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[#1a2332]/10 bg-[#1a2332] px-4 py-3 text-[#f1faee]">
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle
            className={`h-4 w-4 shrink-0 ${danger ? 'text-[#f28b82]' : 'text-[#a8dadc]'}`}
            aria-hidden="true"
          />
          <h3 id="vnt-confirm-title" className="truncate font-heading text-sm font-semibold">
            {title}
          </h3>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          aria-label={closeAriaLabel}
          className="rounded-[5px] p-1 text-[#f1faee]/75 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="space-y-3 p-4">
        <p className="text-xs leading-relaxed text-[#1a2332]">{body}</p>
        {detail && (
          <p className="break-words rounded-[6px] border border-[#1a2332]/10 bg-[#f1faee] px-2.5 py-1.5 font-mono text-[11px] text-[#4a5b6c]">
            {detail}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-[6px] border border-[#1a2332]/20 bg-white px-3 py-1.5 text-xs font-medium text-[#1a2332] transition hover:bg-[#f1faee] disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`rounded-[6px] px-3.5 py-1.5 text-xs font-semibold text-white transition disabled:opacity-50 ${
              danger
                ? 'bg-[#c93b3b] hover:bg-[#a82e2e]'
                : 'bg-[#2d8b8b] hover:bg-[#237171]'
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
};
