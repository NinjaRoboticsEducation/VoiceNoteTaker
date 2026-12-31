import type {
  AiProgressEvent,
  ExtensionSettings,
  IngestionStatus,
  Language,
  SavedNote,
  StudioDraft,
  WikiReferencePage,
} from '../types/extension';
import { synthesizeWikiReference } from '../ai/router';
import {
  buildRawNoteMarkdown,
  buildWikiReferenceMarkdown,
  computeSha256Hex,
  countNoteWords,
  makeSourceId,
  sanitizeNoteId,
  slugifyNoteId,
} from './markdownFormat';

const DB_NAME = 'voicenotetaker_ext_db';
const DB_VERSION = 1;

const STORE_NOTES = 'notes';
const STORE_WIKI = 'wiki_pages';
const STORE_KV = 'kv';

const KEY_STUDIO_DRAFT = 'studio_draft';
const KEY_LOCAL_WIKI_HANDLE = 'local_wiki_dir_handle';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        const notesStore = db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        notesStore.createIndex('by_date', 'date', { unique: false });
        notesStore.createIndex('by_status', 'ingestionStatus', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_WIKI)) {
        db.createObjectStore(STORE_WIKI, { keyPath: 'noteId' });
      }
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB.'));
  });
  return dbPromise;
}

function txPromise<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = fn(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error(`IndexedDB error in ${storeName}.`));
  });
}

export interface ListNotesFilter {
  q?: string;
  language?: Language | '';
  tag?: string;
  ingestionStatus?: 'all' | IngestionStatus;
}

export async function listNotes(filter: ListNotesFilter = {}): Promise<SavedNote[]> {
  const db = await openDb();
  const all = await txPromise<SavedNote[]>(db, STORE_NOTES, 'readonly', (s) => s.getAll());
  const q = (filter.q || '').trim().toLowerCase();
  const tagFilter = (filter.tag || '').trim().toLowerCase();

  const filtered = all.filter((note) => {
    if (filter.language && note.language !== filter.language) return false;
    if (tagFilter && !note.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
    if (
      filter.ingestionStatus &&
      filter.ingestionStatus !== 'all' &&
      note.ingestionStatus !== filter.ingestionStatus
    ) {
      return false;
    }
    if (q) {
      const hay =
        `${note.id} ${note.title} ${note.summary} ${note.tags.join(' ')} ${note.finalScript}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => b.date.localeCompare(a.date));
  return filtered;
}

export async function getNote(noteId: string): Promise<SavedNote | null> {
  const cleanId = sanitizeNoteId(noteId);
  const db = await openDb();
  const found = await txPromise<SavedNote | undefined>(db, STORE_NOTES, 'readonly', (s) =>
    s.get(cleanId),
  );
  return found ?? null;
}

export interface SaveNoteInput {
  id?: string;
  title: string;
  finalScript: string;
  language: Language;
  templateUsed?: string;
  tags?: string[];
  summary?: string;
}

export async function saveNote(input: SaveNoteInput): Promise<SavedNote> {
  const cleanScript = (input.finalScript || '').trim();
  if (!cleanScript) {
    throw new Error('Cannot save an empty script.');
  }

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const datePrefix = nowIso.slice(0, 10);
  const cleanTitle = (input.title || '').trim() || `Voice Note ${datePrefix}`;
  const cleanTags =
    input.tags && input.tags.length > 0
      ? input.tags.map((t) => t.trim()).filter(Boolean)
      : ['voice-note', input.language];

  const firstLine =
    cleanScript
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#')) ?? cleanTitle;
  const cleanSummary = (input.summary || firstLine).trim().slice(0, 180);

  const db = await openDb();
  const existing = await txPromise<SavedNote[]>(db, STORE_NOTES, 'readonly', (s) => s.getAll());
  const existingIds = new Set(existing.map((n) => n.id));

  const baseId = input.id ? sanitizeNoteId(input.id) : `${datePrefix}-${slugifyNoteId(cleanTitle)}`;
  let candidateId = baseId;
  let counter = 2;
  while (existingIds.has(candidateId)) {
    candidateId = `${baseId}-${counter}`;
    counter += 1;
  }

  const templateUsed = input.templateUsed || 'raw_cleaned_draft';
  const rawMarkdown = buildRawNoteMarkdown({
    id: candidateId,
    title: cleanTitle,
    date: nowIso,
    language: input.language,
    templateUsed,
    tags: cleanTags,
    summary: cleanSummary,
    finalScript: cleanScript,
  });
  const contentSha256 = await computeSha256Hex(cleanScript);

  const saved: SavedNote = {
    id: candidateId,
    title: cleanTitle,
    date: nowIso,
    language: input.language,
    templateUsed,
    tags: cleanTags,
    summary: cleanSummary,
    finalScript: cleanScript,
    rawMarkdown,
    contentSha256,
    ingestionStatus: 'not_ingested',
    wordCount: countNoteWords(cleanScript, input.language),
    locked: false,
  };

  await txPromise(db, STORE_NOTES, 'readwrite', (s) => s.put(saved));
  return saved;
}

export interface UpdateUnIngestedNotePatch {
  title?: string;
  tags?: string[];
  finalScript?: string;
  summary?: string;
}

export async function updateUnIngestedNote(
  noteId: string,
  patch: UpdateUnIngestedNotePatch,
): Promise<SavedNote> {
  const existing = await getNote(noteId);
  if (!existing) throw new Error(`Note '${noteId}' not found.`);
  if (existing.ingestionStatus === 'ingested' || existing.locked) {
    throw new Error(`Note '${noteId}' is already ingested and immutable.`);
  }

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const nextTitle = (patch.title ?? existing.title).trim() || existing.title;
  const nextTags = patch.tags
    ? patch.tags.map((t) => t.trim()).filter(Boolean)
    : existing.tags;
  const nextScript = (patch.finalScript ?? existing.finalScript).trim();
  if (!nextScript) throw new Error('Note script cannot be empty.');
  const nextSummary = (patch.summary ?? existing.summary).trim();

  const rawMarkdown = buildRawNoteMarkdown({
    id: existing.id,
    title: nextTitle,
    date: existing.date,
    updatedAt: nowIso,
    language: existing.language,
    templateUsed: existing.templateUsed,
    tags: nextTags,
    summary: nextSummary,
    finalScript: nextScript,
  });

  const updated: SavedNote = {
    ...existing,
    title: nextTitle,
    tags: nextTags,
    finalScript: nextScript,
    summary: nextSummary,
    updatedAt: nowIso,
    rawMarkdown,
    contentSha256: await computeSha256Hex(nextScript),
    wordCount: countNoteWords(nextScript, existing.language),
  };

  const db = await openDb();
  await txPromise(db, STORE_NOTES, 'readwrite', (s) => s.put(updated));
  return updated;
}

export async function deleteNote(noteId: string): Promise<boolean> {
  const cleanId = sanitizeNoteId(noteId);
  const db = await openDb();
  await txPromise(db, STORE_NOTES, 'readwrite', (s) => s.delete(cleanId));
  await txPromise(db, STORE_WIKI, 'readwrite', (s) => s.delete(cleanId));
  return true;
}

export async function listWikiPages(): Promise<WikiReferencePage[]> {
  const db = await openDb();
  const pages = await txPromise<WikiReferencePage[]>(db, STORE_WIKI, 'readonly', (s) => s.getAll());
  pages.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  return pages;
}

export async function getWikiPage(noteId: string): Promise<WikiReferencePage | null> {
  const cleanId = sanitizeNoteId(noteId);
  const db = await openDb();
  const found = await txPromise<WikiReferencePage | undefined>(db, STORE_WIKI, 'readonly', (s) =>
    s.get(cleanId),
  );
  return found ?? null;
}

/**
 * Manually ingests a note into the Personal Notes Wiki (browser IndexedDB).
 * Marks the note as immutable (`ingestionStatus = 'ingested'`, `locked = true`).
 */
export async function ingestNote(
  noteId: string,
  settings: ExtensionSettings,
  onProgress?: (ev: AiProgressEvent) => void,
): Promise<{ note: SavedNote; wikiPage: WikiReferencePage; alreadyIngested: boolean }> {
  const existing = await getNote(noteId);
  if (!existing) throw new Error(`Note '${noteId}' not found.`);

  if (existing.ingestionStatus === 'ingested') {
    const existingWiki = await getWikiPage(noteId);
    if (existingWiki) {
      return { note: existing, wikiPage: existingWiki, alreadyIngested: true };
    }
  }

  onProgress?.({ stage: 'ingesting', pct: 20, message: 'Preparing note for wiki ingestion...' });
  const sourceId = makeSourceId(existing.id);
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const { body, generatedBy } = await synthesizeWikiReference(
    existing,
    sourceId,
    settings,
    onProgress,
  );

  const markdown = buildWikiReferenceMarkdown(
    existing,
    sourceId,
    body,
    generatedBy,
    nowIso,
    existing.contentSha256,
  );

  const wikiPage: WikiReferencePage = {
    noteId: existing.id,
    pagePath: `wiki/references/${existing.id}.md`,
    title: existing.title,
    description: existing.summary || `Reference page for ${existing.title}`,
    tags: [...existing.tags],
    status: 'draft',
    generatedAt: nowIso,
    sourceId,
    contentHash: existing.contentSha256,
    markdown,
    body,
  };

  const lockedNote: SavedNote = {
    ...existing,
    ingestionStatus: 'ingested',
    locked: true,
    wikiReferencePath: wikiPage.pagePath,
  };

  const db = await openDb();
  await txPromise(db, STORE_WIKI, 'readwrite', (s) => s.put(wikiPage));
  await txPromise(db, STORE_NOTES, 'readwrite', (s) => s.put(lockedNote));

  onProgress?.({ stage: 'complete', pct: 100, message: 'Ingested into wiki' });
  return { note: lockedNote, wikiPage, alreadyIngested: false };
}

export async function saveStudioDraft(draft: StudioDraft): Promise<void> {
  const db = await openDb();
  await txPromise(db, STORE_KV, 'readwrite', (s) => s.put(draft, KEY_STUDIO_DRAFT));
}

export async function loadStudioDraft(): Promise<StudioDraft | null> {
  const db = await openDb();
  const found = await txPromise<StudioDraft | undefined>(db, STORE_KV, 'readonly', (s) =>
    s.get(KEY_STUDIO_DRAFT),
  );
  return found ?? null;
}

export async function clearStudioDraft(): Promise<void> {
  const db = await openDb();
  await txPromise(db, STORE_KV, 'readwrite', (s) => s.delete(KEY_STUDIO_DRAFT));
}

/**
 * Persists the File System Access API `FileSystemDirectoryHandle` across Chrome restarts (Catch #5).
 */
export async function saveDirectoryHandle(
  handle: FileSystemDirectoryHandle,
): Promise<void> {
  const db = await openDb();
  await txPromise(db, STORE_KV, 'readwrite', (s) => s.put(handle, KEY_LOCAL_WIKI_HANDLE));
}

export async function loadDirectoryHandle(): Promise<FileSystemDirectoryHandle | null> {
  const db = await openDb();
  const found = await txPromise<FileSystemDirectoryHandle | undefined>(
    db,
    STORE_KV,
    'readonly',
    (s) => s.get(KEY_LOCAL_WIKI_HANDLE),
  );
  return found ?? null;
}

export async function clearDirectoryHandle(): Promise<void> {
  const db = await openDb();
  await txPromise(db, STORE_KV, 'readwrite', (s) => s.delete(KEY_LOCAL_WIKI_HANDLE));
}

/**
 * Test helper to reset internal cached DB promise when switching fake-indexeddb environments.
 */
export function _resetDbConnectionForTests(): void {
  dbPromise = null;
}
