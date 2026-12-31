import type {
  LocalWikiPermissionState,
  SavedNote,
  WikiReferencePage,
} from '../types/extension';
import { buildWikiIndexMarkdown, sanitizeNoteId } from './markdownFormat';
import { clearDirectoryHandle, saveDirectoryHandle } from './notesDb';

interface DirectoryHandleWithPermissions extends FileSystemDirectoryHandle {
  queryPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
}

interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: (opts?: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }) => Promise<FileSystemDirectoryHandle>;
}

export function isFileSystemAccessSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as WindowWithDirectoryPicker).showDirectoryPicker === 'function'
  );
}

/**
 * Opens Chrome's native folder picker and persists the returned handle in IndexedDB.
 */
export async function pickLocalWikiDirectory(): Promise<FileSystemDirectoryHandle> {
  const w = window as WindowWithDirectoryPicker;
  if (!w.showDirectoryPicker) {
    throw new Error('File System Access API is not supported in this browser.');
  }
  const handle = await w.showDirectoryPicker({
    id: 'voicenotetaker-notes-wiki',
    mode: 'readwrite',
  });
  await saveDirectoryHandle(handle);
  return handle;
}

export async function checkLocalWikiPermission(
  handle: FileSystemDirectoryHandle | null,
): Promise<LocalWikiPermissionState> {
  if (!isFileSystemAccessSupported()) return 'unsupported';
  if (!handle) return 'prompt';
  const h = handle as DirectoryHandleWithPermissions;
  if (typeof h.queryPermission !== 'function') return 'granted';
  try {
    const state = await h.queryPermission({ mode: 'readwrite' });
    return state;
  } catch {
    return 'prompt';
  }
}

export async function requestLocalWikiPermission(
  handle: FileSystemDirectoryHandle,
): Promise<LocalWikiPermissionState> {
  const h = handle as DirectoryHandleWithPermissions;
  if (typeof h.requestPermission !== 'function') return 'granted';
  try {
    return await h.requestPermission({ mode: 'readwrite' });
  } catch {
    return 'denied';
  }
}

async function ensureSubdir(
  parent: FileSystemDirectoryHandle,
  name: string,
): Promise<FileSystemDirectoryHandle> {
  return parent.getDirectoryHandle(name, { create: true });
}

async function fileExists(
  dir: FileSystemDirectoryHandle,
  filename: string,
): Promise<boolean> {
  try {
    await dir.getFileHandle(filename, { create: false });
    return true;
  } catch {
    return false;
  }
}

async function writeTextFile(
  dir: FileSystemDirectoryHandle,
  filename: string,
  content: string,
): Promise<void> {
  const fileHandle = await dir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
}

/**
 * Creates `raw/notes/`, `wiki/references/`, and initial `wiki/index.md` inside the picked folder.
 */
export async function scaffoldLocalWiki(
  handle: FileSystemDirectoryHandle,
): Promise<void> {
  const rawDir = await ensureSubdir(handle, 'raw');
  await ensureSubdir(rawDir, 'notes');
  const wikiDir = await ensureSubdir(handle, 'wiki');
  await ensureSubdir(wikiDir, 'references');
  const indexExists = await fileExists(wikiDir, 'index.md');
  if (!indexExists) {
    await writeTextFile(wikiDir, 'index.md', buildWikiIndexMarkdown([]));
  }
}

/**
 * Writes finalized browser notes into `raw/notes/<id>.md` on disk.
 * **Immutable raw note guard:** NEVER overwrites an already-existing file in `raw/notes/`.
 */
export async function syncNotesToLocalWiki(
  handle: FileSystemDirectoryHandle,
  notes: ReadonlyArray<SavedNote>,
): Promise<{ written: number; skippedExisting: number }> {
  await scaffoldLocalWiki(handle);
  const rawDir = await ensureSubdir(handle, 'raw');
  const notesDir = await ensureSubdir(rawDir, 'notes');

  let written = 0;
  let skippedExisting = 0;

  for (const note of notes) {
    const safeId = sanitizeNoteId(note.id);
    const filename = `${safeId}.md`;
    const exists = await fileExists(notesDir, filename);
    if (exists) {
      skippedExisting += 1;
      continue;
    }
    await writeTextFile(notesDir, filename, note.rawMarkdown);
    written += 1;
  }

  return { written, skippedExisting };
}

/**
 * Writes a synthesized `wiki/references/<id>.md` page and refreshes `wiki/index.md`.
 * Triggered ONLY on manual user "Ingest to Wiki".
 */
export async function writeWikiReferenceToLocalWiki(
  handle: FileSystemDirectoryHandle,
  refPage: WikiReferencePage,
  allPages: ReadonlyArray<WikiReferencePage>,
): Promise<void> {
  await scaffoldLocalWiki(handle);
  const wikiDir = await ensureSubdir(handle, 'wiki');
  const refsDir = await ensureSubdir(wikiDir, 'references');

  const safeId = sanitizeNoteId(refPage.noteId);
  await writeTextFile(refsDir, `${safeId}.md`, refPage.markdown);
  await writeTextFile(wikiDir, 'index.md', buildWikiIndexMarkdown(allPages));
}

export async function disconnectLocalWiki(): Promise<void> {
  await clearDirectoryHandle();
}
