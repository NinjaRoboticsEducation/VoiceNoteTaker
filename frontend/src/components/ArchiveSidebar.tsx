import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clock3,
  FileText,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import type { SavedNoteSummary } from '@/types/api';

interface ArchiveSidebarProps {
  notes: SavedNoteSummary[];
  selectedNoteId: string | null;
  isOpenMobile: boolean;
  onCloseMobile: () => void;
  onSelectNote: (noteId: string) => void;
  onNewNote: () => void;
  onRefreshNotes: () => void;
  onDeleteNote?: (noteId: string) => Promise<void> | void;
  isRefreshingNotes?: boolean;
}

type FilterMode = 'all' | 'ingested' | 'not_ingested';

export const ArchiveSidebar: React.FC<ArchiveSidebarProps> = ({
  notes,
  selectedNoteId,
  isOpenMobile,
  onCloseMobile,
  onSelectNote,
  onNewNote,
  onRefreshNotes,
  onDeleteNote,
  isRefreshingNotes = false,
}) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const handleConfirmDelete = async (noteId: string) => {
    if (!onDeleteNote) return;
    setDeletingId(noteId);
    try {
      await onDeleteNote(noteId);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  };

  const filteredNotes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return notes.filter((note) => {
      const isIngested = note.ingestion_status === 'ingested';
      if (filterMode === 'ingested' && !isIngested) return false;
      if (filterMode === 'not_ingested' && isIngested) return false;
      if (!q) return true;
      return (
        note.title.toLowerCase().includes(q) ||
        note.id.toLowerCase().includes(q) ||
        note.tags.some((tag) => tag.toLowerCase().includes(q)) ||
        note.language.toLowerCase().includes(q)
      );
    });
  }, [notes, query, filterMode]);

  const content = (
    <aside
      aria-label={t('sidebar.savedNotes')}
      className="flex h-full w-[260px] flex-col border-r border-white/10 bg-[#1a2332] text-[#f1faee]"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
        <div className="flex items-center gap-1.5">
          <FileText className="h-4 w-4 text-[#a8dadc]" aria-hidden="true" />
          <h2 className="font-heading text-sm font-semibold text-white">
            {t('sidebar.savedNotes')}
          </h2>
          <span className="tabular-nums rounded-[4px] bg-[#243247] px-1.5 py-0.5 text-[11px] font-medium text-[#a8dadc]">
            {notes.length}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onRefreshNotes}
            disabled={isRefreshingNotes}
            data-testid="sidebar-refresh-notes-btn"
            aria-label={t('common.refresh')}
            title={t('common.refresh')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-[4px] text-[#f1faee]/75 hover:bg-[#243247] hover:text-white disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isRefreshingNotes ? 'animate-spin text-[#a8dadc]' : ''}`}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label={t('common.close')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-[4px] text-[#f1faee]/70 hover:bg-[#243247] hover:text-white lg:hidden"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="space-y-2.5 border-b border-white/10 p-3">
        <button
          type="button"
          onClick={() => {
            onNewNote();
            onCloseMobile();
          }}
          className="flex w-full items-center justify-center gap-2 rounded-[4px] bg-[#2d8b8b] px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-[#237171]"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>{t('sidebar.newVoiceNote')}</span>
        </button>

        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#a8dadc]/70"
            aria-hidden="true"
          />
          <label htmlFor="sidebar-note-search" className="visually-hidden">
            {t('sidebar.searchPlaceholder')}
          </label>
          <input
            id="sidebar-note-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('sidebar.searchPlaceholder')}
            className="w-full rounded-[4px] border border-white/15 bg-[#243247] py-1.5 pl-8 pr-2.5 text-xs text-white placeholder:text-[#f1faee]/50 focus:border-[#2d8b8b] focus:outline-none"
          />
        </div>

        <div className="flex items-center gap-1">
          {(
            [
              { id: 'all', label: t('sidebar.filterAll') },
              { id: 'ingested', label: t('sidebar.filterIngested') },
              { id: 'not_ingested', label: t('sidebar.filterNotIngested') },
            ] as { id: FilterMode; label: string }[]
          ).map((pill) => (
            <button
              key={pill.id}
              type="button"
              onClick={() => setFilterMode(pill.id)}
              className={`flex-1 rounded-[4px] px-1.5 py-1 text-[11px] font-medium transition-colors ${
                filterMode === pill.id
                  ? 'bg-[#a8dadc] text-[#1a2332]'
                  : 'bg-[#243247] text-[#f1faee]/75 hover:text-white'
              }`}
            >
              {pill.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {notes.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-[#f1faee]/60">{t('sidebar.noNotes')}</p>
        ) : filteredNotes.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-[#f1faee]/60">
            {t('sidebar.noMatchingNotes')}
          </p>
        ) : (
          <ul className="space-y-1">
            {filteredNotes.map((note) => {
              const isSelected = note.id === selectedNoteId;
              const isIngested = note.ingestion_status === 'ingested';
              const isConfirming = confirmDeleteId === note.id;
              const isDeleting = deletingId === note.id;
              return (
                <li key={note.id} className="group">
                  <div
                    className={`rounded-[4px] transition-colors ${
                      isSelected
                        ? 'border-l-[3px] border-[#a8dadc] bg-[#243247] text-white'
                        : 'text-[#f1faee]/90 hover:bg-[#243247]/70'
                    }`}
                  >
                    <div className="flex items-start gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          onSelectNote(note.id);
                          onCloseMobile();
                        }}
                        className="min-w-0 flex-1 px-2.5 py-2 text-left"
                      >
                        <div className="line-clamp-1 text-xs font-medium text-white">
                          {note.title}
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-1.5">
                          <span className="tabular-nums text-[11px] text-[#f1faee]/60">
                            {note.date.slice(0, 10)} · {note.language}
                          </span>
                          {isIngested ? (
                            <span className="inline-flex items-center gap-1 rounded-[4px] bg-[#a8dadc]/25 px-1.5 py-0.5 text-[10px] font-medium text-[#a8dadc]">
                              <CheckCircle2 className="h-2.5 w-2.5" aria-hidden="true" />
                              <span>{t('status.ingested')}</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-[4px] bg-[#fdf5eb] px-1.5 py-0.5 text-[10px] font-medium text-[#8f5414]">
                              <Clock3 className="h-2.5 w-2.5" aria-hidden="true" />
                              <span>{t('status.notIngested')}</span>
                            </span>
                          )}
                        </div>
                      </button>

                      {onDeleteNote && !isConfirming && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteId(note.id);
                          }}
                          data-testid={`sidebar-delete-note-${note.id}`}
                          aria-label={t('sidebar.deleteNoteAria', { title: note.title })}
                          title={t('sidebar.deleteNote')}
                          className="mr-1 mt-1.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[#f1faee]/45 transition-colors hover:bg-[#c93b3b]/20 hover:text-[#fca5a5] focus-visible:text-white"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>

                    {onDeleteNote && isConfirming && (
                      <div
                        data-testid={`sidebar-delete-confirm-${note.id}`}
                        className="flex flex-wrap items-center justify-between gap-1.5 border-t border-white/10 bg-[#c93b3b]/15 px-2.5 py-1.5"
                      >
                        <span className="text-[10px] font-medium text-[#fecaca]">
                          {t('sidebar.confirmDeleteNote')}
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            disabled={isDeleting}
                            className="rounded-[4px] border border-white/20 bg-[#1a2332] px-2 py-0.5 text-[10px] font-medium text-[#f1faee] hover:bg-[#243247] disabled:opacity-50"
                          >
                            {t('studio.cancel')}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleConfirmDelete(note.id)}
                            disabled={isDeleting}
                            data-testid={`sidebar-delete-confirm-btn-${note.id}`}
                            className="rounded-[4px] bg-[#c93b3b] px-2 py-0.5 text-[10px] font-medium text-white hover:bg-[#a92f2f] disabled:opacity-50"
                          >
                            {isDeleting ? t('common.loading') : t('studio.confirm')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );

  return (
    <>
      <div className="hidden h-[calc(100vh-3.5rem)] shrink-0 lg:sticky lg:top-14 lg:block">{content}</div>

      {isOpenMobile && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-[#1a2332]/60"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-50 h-full">{content}</div>
        </div>
      )}
    </>
  );
};
