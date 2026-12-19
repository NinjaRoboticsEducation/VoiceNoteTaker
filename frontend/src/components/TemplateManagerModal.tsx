import React, { useEffect, useRef, useState } from 'react';
import { Plus, RotateCcw, Save, Trash2, X } from 'lucide-react';
import { apiClient } from '@/api/client';
import { useI18n } from '@/i18n';
import type { TemplateDefinition } from '@/types/api';

interface TemplateManagerModalProps {
  isOpen: boolean;
  templates: TemplateDefinition[];
  onClose: () => void;
  onTemplatesChanged: (nextTemplates: TemplateDefinition[], selectedId?: string) => void;
}

export const TemplateManagerModal: React.FC<TemplateManagerModalProps> = ({
  isOpen,
  templates,
  onClose,
  onTemplatesChanged,
}) => {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const [selectedId, setSelectedId] = useState<string | '__new__'>('__new__');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sectionsText, setSectionsText] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'delete' | 'reset' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadTemplateIntoForm = (tpl: TemplateDefinition) => {
    setSelectedId(tpl.id);
    setName(tpl.name);
    setDescription(tpl.description || '');
    setSectionsText((tpl.sections || []).join('\n'));
    setConfirmAction(null);
    setErrorMsg(null);
    setStatusMsg(null);
  };

  const startNewTemplate = () => {
    setSelectedId('__new__');
    setName('');
    setDescription('');
    setSectionsText('');
    setConfirmAction(null);
    setErrorMsg(null);
    setStatusMsg(null);
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
      setConfirmAction(null);
      setErrorMsg(null);
      setStatusMsg(null);
      const editable = templates.find((tpl) => tpl.id !== 'custom') ?? templates[0];
      if (editable) {
        loadTemplateIntoForm(editable);
      } else {
        startNewTemplate();
      }
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const activeTemplate =
    selectedId === '__new__'
      ? null
      : templates.find((tpl) => tpl.id === selectedId) ?? null;

  const parseSections = (raw: string): string[] =>
    raw
      .split('\n')
      .map((line) => line.replace(/^[-*+]\s*/, '').trim())
      .filter(Boolean);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    const sections = parseSections(sectionsText);
    if (!trimmedName) {
      setErrorMsg(t('templateManager.nameRequired'));
      return;
    }
    if (activeTemplate?.id !== 'custom' && sections.length === 0) {
      setErrorMsg(t('templateManager.sectionsRequired'));
      return;
    }

    setIsSaving(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const payload = {
        name: trimmedName,
        description: description.trim(),
        sections,
      };
      let saved: TemplateDefinition;
      if (selectedId === '__new__') {
        saved = await apiClient.createTemplate(payload);
      } else {
        saved = await apiClient.updateTemplate(selectedId, payload);
      }
      const nextList = await apiClient.getTemplates();
      onTemplatesChanged(nextList, saved.id);
      setSelectedId(saved.id);
      setName(saved.name);
      setDescription(saved.description || '');
      setSectionsText((saved.sections || []).join('\n'));
      setStatusMsg(
        selectedId === '__new__'
          ? t('templateManager.createdToast')
          : t('templateManager.updatedToast'),
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save template');
    } finally {
      setIsSaving(false);
    }
  };

  const handleConfirmDeleteOrReset = async () => {
    if (!activeTemplate) return;
    setIsDeleting(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await apiClient.deleteTemplate(activeTemplate.id);
      const nextList = Array.isArray(res.templates)
        ? res.templates
        : await apiClient.getTemplates();
      setConfirmAction(null);
      if (res.reset_builtin) {
        const refreshed = nextList.find((tpl) => tpl.id === activeTemplate.id);
        onTemplatesChanged(nextList, activeTemplate.id);
        if (refreshed) {
          loadTemplateIntoForm(refreshed);
        }
        setStatusMsg(t('templateManager.resetToast'));
      } else {
        const fallback = nextList.find((tpl) => tpl.id !== 'custom') ?? nextList[0];
        onTemplatesChanged(nextList, fallback?.id);
        if (fallback) {
          loadTemplateIntoForm(fallback);
        } else {
          startNewTemplate();
        }
        setStatusMsg(t('templateManager.deletedToast'));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete template');
    } finally {
      setIsDeleting(false);
    }
  };

  const canDeleteCustom = Boolean(activeTemplate && !activeTemplate.is_builtin);
  const canResetBuiltin = Boolean(
    activeTemplate && activeTemplate.is_builtin && activeTemplate.is_customized,
  );

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="template-manager-title"
      data-testid="template-manager-modal"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (isOpen) onClose();
      }}
      className="modal-shadow m-auto w-[min(94vw,860px)] max-h-[88vh] overflow-hidden rounded-[8px] border border-[#1a2332]/15 bg-[#ffffff] p-0 text-[#1a2332]"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 border-b border-white/10 bg-[#1a2332] px-5 py-3.5 text-[#f1faee]">
        <div>
          <h1 id="template-manager-title" className="font-heading text-base font-semibold text-white">
            {t('templateManager.title')}
          </h1>
          <p className="mt-0.5 text-xs text-[#a8dadc]">{t('templateManager.subtitle')}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="inline-flex h-8 w-8 items-center justify-center rounded-[4px] text-[#f1faee]/80 hover:bg-[#243247] hover:text-white"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {/* Split Layout */}
      <div className="grid max-h-[calc(88vh-4.25rem)] grid-cols-1 overflow-y-auto md:grid-cols-[260px_1fr]">
        {/* Left List */}
        <div className="border-b border-[#1a2332]/10 bg-[#f1faee] p-3 md:border-b-0 md:border-r">
          <button
            type="button"
            onClick={startNewTemplate}
            data-testid="template-manager-new-btn"
            className="flex w-full items-center justify-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-3 py-2 text-xs font-medium text-white hover:bg-[#237171]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('templateManager.newBtn')}</span>
          </button>

          <ul className="mt-3 space-y-1.5">
            {templates.map((tpl) => {
              const isSelected = selectedId === tpl.id;
              return (
                <li key={tpl.id}>
                  <button
                    type="button"
                    onClick={() => loadTemplateIntoForm(tpl)}
                    data-testid={`template-item-${tpl.id}`}
                    className={`w-full rounded-[4px] px-2.5 py-2 text-left transition-colors ${
                      isSelected
                        ? 'border-l-[3px] border-[#2d8b8b] bg-[#ffffff] text-[#1a2332] hairline-border'
                        : 'text-[#1a2332]/85 hover:bg-[#ffffff]/70'
                    }`}
                  >
                    <div className="line-clamp-1 text-xs font-semibold">{tpl.name}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {tpl.is_builtin ? (
                        <span className="rounded-[4px] bg-[#1a2332]/8 px-1.5 py-0.5 text-[10px] font-medium text-[#4a5b6c]">
                          {t('templateManager.builtinBadge')}
                        </span>
                      ) : (
                        <span className="rounded-[4px] bg-[#a8dadc]/40 px-1.5 py-0.5 text-[10px] font-medium text-[#237171]">
                          {t('templateManager.customBadge')}
                        </span>
                      )}
                      {tpl.is_customized && (
                        <span className="rounded-[4px] bg-[#fdf5eb] px-1.5 py-0.5 text-[10px] font-medium text-[#8f5414]">
                          {t('templateManager.customizedBadge')}
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Right Editor */}
        <form onSubmit={handleSave} className="space-y-4 p-5">
          <div>
            <h2 className="font-heading text-sm font-semibold text-[#1a2332]">
              {selectedId === '__new__'
                ? t('templateManager.createHeading')
                : t('templateManager.editHeading')}
            </h2>
          </div>

          {statusMsg && (
            <div
              role="status"
              className="rounded-[4px] border border-[#2d8b8b]/30 bg-[#a8dadc]/25 px-3 py-2 text-xs font-medium text-[#1a2332]"
            >
              {statusMsg}
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="rounded-[4px] border border-[#c93b3b]/30 bg-[#c93b3b]/10 px-3 py-2 text-xs font-medium text-[#c93b3b]"
            >
              {errorMsg}
            </div>
          )}

          <div>
            <label
              htmlFor="tpl-name-input"
              className="block font-heading text-xs font-medium text-[#1a2332]"
            >
              {t('templateManager.nameLabel')}
            </label>
            <input
              id="tpl-name-input"
              data-testid="template-name-input"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('templateManager.namePlaceholder')}
              className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-3 py-2 text-xs text-[#1a2332]"
              autoFocus
            />
          </div>

          <div>
            <label
              htmlFor="tpl-desc-input"
              className="block font-heading text-xs font-medium text-[#1a2332]"
            >
              {t('templateManager.descLabel')}
            </label>
            <input
              id="tpl-desc-input"
              data-testid="template-desc-input"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('templateManager.descPlaceholder')}
              className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] px-3 py-2 text-xs text-[#1a2332]"
            />
          </div>

          <div>
            <label
              htmlFor="tpl-sections-input"
              className="block font-heading text-xs font-medium text-[#1a2332]"
            >
              {t('templateManager.sectionsLabel')}
            </label>
            <p className="mt-0.5 text-[11px] text-[#4a5b6c]">
              {t('templateManager.sectionsHint')}
            </p>
            <textarea
              id="tpl-sections-input"
              data-testid="template-sections-input"
              rows={7}
              value={sectionsText}
              onChange={(e) => setSectionsText(e.target.value)}
              placeholder={t('templateManager.sectionsPlaceholder')}
              className="hairline-border mt-1 w-full rounded-[4px] bg-[#ffffff] p-2.5 font-body text-xs leading-relaxed text-[#1a2332]"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-[#1a2332]/10 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              {canDeleteCustom && confirmAction !== 'delete' && (
                <button
                  type="button"
                  onClick={() => setConfirmAction('delete')}
                  data-testid="template-delete-btn"
                  className="inline-flex items-center gap-1 rounded-[4px] border border-[#c93b3b]/35 px-3 py-1.5 text-xs font-medium text-[#c93b3b] hover:bg-[#c93b3b]/10"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('templateManager.deleteBtn')}</span>
                </button>
              )}

              {canResetBuiltin && confirmAction !== 'reset' && (
                <button
                  type="button"
                  onClick={() => setConfirmAction('reset')}
                  data-testid="template-reset-btn"
                  className="inline-flex items-center gap-1 rounded-[4px] border border-[#b8732a]/40 bg-[#fdf5eb] px-3 py-1.5 text-xs font-medium text-[#8f5414] hover:bg-[#fdf5eb]/80"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('templateManager.resetBtn')}</span>
                </button>
              )}

              {confirmAction && (
                <div className="flex items-center gap-1.5 rounded-[4px] bg-[#c93b3b]/10 px-2.5 py-1">
                  <span className="text-[11px] font-medium text-[#c93b3b]">
                    {confirmAction === 'reset'
                      ? t('templateManager.confirmReset')
                      : t('templateManager.confirmDelete')}
                  </span>
                  <button
                    type="button"
                    onClick={() => setConfirmAction(null)}
                    className="hairline-border rounded-[4px] bg-[#ffffff] px-2 py-0.5 text-[11px] text-[#1a2332]"
                  >
                    {t('studio.cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmDeleteOrReset}
                    disabled={isDeleting}
                    data-testid="template-confirm-action-btn"
                    className="rounded-[4px] bg-[#c93b3b] px-2 py-0.5 text-[11px] font-medium text-white disabled:opacity-50"
                  >
                    {confirmAction === 'reset'
                      ? t('templateManager.resetBtn')
                      : t('studio.confirm')}
                  </button>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="hairline-border rounded-[4px] bg-[#ffffff] px-3 py-1.5 text-xs font-medium text-[#1a2332] hover:bg-[#f1faee]"
              >
                {t('common.close')}
              </button>
              <button
                type="submit"
                disabled={isSaving}
                data-testid="template-save-btn"
                className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2d8b8b] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#237171] disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {isSaving
                    ? t('common.loading')
                    : selectedId === '__new__'
                      ? t('templateManager.createBtn')
                      : t('templateManager.saveBtn')}
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </dialog>
  );
};
