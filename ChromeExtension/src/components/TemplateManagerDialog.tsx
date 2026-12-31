import React, { useEffect, useRef, useState } from 'react';
import { Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  createTemplate,
  deleteTemplate,
  updateTemplate,
} from '../ai/templates';
import type { ScriptTemplate } from '../types/extension';
import { ConfirmDialog } from './ConfirmDialog';

export interface TemplateManagerDialogProps {
  open: boolean;
  templates: ScriptTemplate[];
  selectedTemplateId: string;
  onClose: () => void;
  onChanged: (templates: ScriptTemplate[], selectId?: string) => void;
}

export const TemplateManagerDialog: React.FC<TemplateManagerDialogProps> = ({
  open,
  templates,
  selectedTemplateId,
  onClose,
  onChanged,
}) => {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [editingId, setEditingId] = useState<string | '__new__'>('__new__');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sectionsText, setSectionsText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<
    { kind: 'delete' | 'reset'; template: ScriptTemplate } | null
  >(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      setError(null);
      setNotice(null);
      const current = templates.find((tpl) => tpl.id === selectedTemplateId) ?? templates[0];
      if (current && current.id !== 'custom') {
        setEditingId(current.id);
        setName(current.name);
        setDescription(current.description);
        setSectionsText(current.sections.join('\n'));
      } else {
        setEditingId('__new__');
        setName('');
        setDescription('');
        setSectionsText('Hook\nKey Point 1\nClosing Takeaway');
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, selectedTemplateId, templates]);

  const selectForEdit = (tpl: ScriptTemplate) => {
    setError(null);
    setNotice(null);
    setEditingId(tpl.id);
    setName(tpl.name);
    setDescription(tpl.description);
    setSectionsText(tpl.sections.join('\n'));
  };

  const startNew = () => {
    setError(null);
    setNotice(null);
    setEditingId('__new__');
    setName('');
    setDescription('');
    setSectionsText('Opening Hook\nMain Story\nPractical Example\nClosing Takeaway');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    const cleanName = name.trim();
    const sections = sectionsText
      .split(/\r?\n/)
      .map((s) => s.replace(/^[-*]\s+/, '').trim())
      .filter(Boolean);

    if (!cleanName) {
      setError(t('templateManager.nameRequired'));
      return;
    }
    if (editingId !== 'custom' && sections.length === 0) {
      setError(t('templateManager.sectionsRequired'));
      return;
    }

    setBusy(true);
    try {
      if (editingId === '__new__') {
        const created = await createTemplate({
          name: cleanName,
          description: description.trim(),
          sections,
        });
        const nextList = [...templates, created];
        onChanged(nextList, created.id);
        setEditingId(created.id);
        setNotice(t('templateManager.savedToast'));
      } else {
        const updated = await updateTemplate(editingId, {
          name: cleanName,
          description: description.trim(),
          sections,
        });
        const nextList = templates.map((tpl) => (tpl.id === updated.id ? updated : tpl));
        onChanged(nextList, updated.id);
        setNotice(t('templateManager.savedToast'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmPending = async () => {
    if (!pendingAction) return;
    setBusy(true);
    setError(null);
    try {
      const res = await deleteTemplate(pendingAction.template.id);
      onChanged(res.templates, res.resetBuiltin ? pendingAction.template.id : 'default_hook_middle_end');
      setNotice(
        res.resetBuiltin
          ? t('templateManager.resetToast')
          : t('templateManager.deletedToast'),
      );
      if (!res.resetBuiltin) {
        startNew();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setPendingAction(null);
    }
  };

  const editingTemplate =
    editingId === '__new__' ? null : templates.find((tpl) => tpl.id === editingId) ?? null;

  return (
    <>
      <dialog
        ref={dialogRef}
        aria-labelledby="vnt-template-dialog-title"
        onCancel={(e) => {
          e.preventDefault();
          onClose();
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current) onClose();
        }}
        className="m-auto w-[min(400px,calc(100vw-20px))] rounded-[10px] border border-[#1a2332]/15 bg-white p-0 text-[#1a2332] modal-shadow"
      >
        <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#1a2332] px-4 py-3 text-[#f1faee]">
          <div className="min-w-0">
            <h3 id="vnt-template-dialog-title" className="truncate font-heading text-sm font-semibold">
              {t('templateManager.title')}
            </h3>
            <p className="truncate text-[10px] text-[#a8dadc]">
              {t('templateManager.subtitle')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="rounded-[5px] p-1 text-[#f1faee]/75 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1">
              {templates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => selectForEdit(tpl)}
                  className={`inline-flex items-center gap-1 rounded-[5px] border px-2 py-1 text-[10px] font-medium transition ${
                    editingId === tpl.id
                      ? 'border-[#2d8b8b] bg-[#1a2332] text-[#f1faee]'
                      : 'border-[#1a2332]/15 bg-[#f1faee]/60 text-[#1a2332] hover:bg-[#a8dadc]/35'
                  }`}
                >
                  <span className="max-w-[110px] truncate">{tpl.name}</span>
                  {tpl.isCustomized && (
                    <span className="h-1.5 w-1.5 rounded-full bg-[#b8732a]" aria-hidden="true" />
                  )}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={startNew}
              className="inline-flex shrink-0 items-center gap-1 rounded-[5px] bg-[#2d8b8b] px-2 py-1 text-[10px] font-semibold text-white transition hover:bg-[#237171]"
            >
              <Plus className="h-3 w-3" aria-hidden="true" />
              <span>{t('templateManager.newBtn')}</span>
            </button>
          </div>

          <form onSubmit={handleSave} className="space-y-2.5 border-t border-[#1a2332]/10 pt-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="font-heading text-xs font-semibold text-[#1a2332]">
                {editingTemplate
                  ? t('templateManager.editHeading')
                  : t('templateManager.createHeading')}
              </h4>
              {editingTemplate && (
                <span className="rounded-[4px] bg-[#f1faee] px-1.5 py-0.5 text-[10px] font-semibold text-[#237171]">
                  {editingTemplate.isBuiltin
                    ? editingTemplate.isCustomized
                      ? t('templateManager.customizedBadge')
                      : t('templateManager.builtinBadge')
                    : t('templateManager.customBadge')}
                </span>
              )}
            </div>

            <label className="block space-y-1">
              <span className="text-[11px] font-semibold text-[#1a2332]">
                {t('templateManager.nameLabel')}
              </span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('templateManager.namePlaceholder')}
                className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/40 px-2.5 py-1.5 text-xs text-[#1a2332]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-semibold text-[#1a2332]">
                {t('templateManager.descLabel')}
              </span>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('templateManager.descPlaceholder')}
                className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/40 px-2.5 py-1.5 text-xs text-[#1a2332]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-semibold text-[#1a2332]">
                {t('templateManager.sectionsLabel')}
              </span>
              <textarea
                rows={4}
                value={sectionsText}
                onChange={(e) => setSectionsText(e.target.value)}
                placeholder={t('templateManager.sectionsPlaceholder')}
                className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/40 px-2.5 py-1.5 font-mono text-[11px] text-[#1a2332]"
              />
            </label>

            {error && (
              <p className="rounded-[6px] border border-[#c93b3b]/30 bg-[#c93b3b]/8 px-2.5 py-1.5 text-[11px] text-[#9c2828]">
                {error}
              </p>
            )}
            {notice && (
              <p className="rounded-[6px] border border-[#2d8b8b]/30 bg-[#f1faee] px-2.5 py-1.5 text-[11px] text-[#237171]">
                {notice}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div>
                {editingTemplate && !editingTemplate.isBuiltin && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setPendingAction({ kind: 'delete', template: editingTemplate })}
                    className="inline-flex items-center gap-1 rounded-[6px] border border-[#c93b3b]/30 px-2.5 py-1.5 text-[11px] font-medium text-[#c93b3b] transition hover:bg-[#c93b3b]/8"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    <span>{t('templateManager.deleteBtn')}</span>
                  </button>
                )}
                {editingTemplate && editingTemplate.isBuiltin && editingTemplate.isCustomized && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setPendingAction({ kind: 'reset', template: editingTemplate })}
                    className="inline-flex items-center gap-1 rounded-[6px] border border-[#b8732a]/35 px-2.5 py-1.5 text-[11px] font-medium text-[#8f5414] transition hover:bg-[#fdf5eb]"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    <span>{t('templateManager.resetBtn')}</span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-[6px] border border-[#1a2332]/20 px-3 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
                >
                  {t('common.close')}
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-[6px] bg-[#2d8b8b] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-[#237171] disabled:opacity-50"
                >
                  {editingTemplate
                    ? t('templateManager.saveBtn')
                    : t('templateManager.createBtn')}
                </button>
              </div>
            </div>
          </form>
        </div>
      </dialog>

      <ConfirmDialog
        open={pendingAction !== null}
        title={
          pendingAction?.kind === 'reset'
            ? t('templateManager.resetConfirmTitle')
            : t('templateManager.deleteConfirmTitle')
        }
        body={
          pendingAction?.kind === 'reset'
            ? t('templateManager.resetConfirmBody')
            : t('templateManager.deleteConfirmBody')
        }
        detail={pendingAction?.template.name}
        confirmLabel={
          pendingAction?.kind === 'reset'
            ? t('templateManager.resetBtn')
            : t('templateManager.deleteBtn')
        }
        cancelLabel={t('common.cancel')}
        danger={pendingAction?.kind === 'delete'}
        busy={busy}
        closeAriaLabel={t('common.close')}
        onConfirm={handleConfirmPending}
        onCancel={() => setPendingAction(null)}
      />
    </>
  );
};
