import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildRawNoteMarkdown,
  buildWikiIndexMarkdown,
  buildWikiReferenceMarkdown,
  computeSha256Hex,
  makeSourceId,
} from '../storage/markdownFormat';
import { buildMcpSnippets } from '../storage/mcpSnippets';
import {
  _resetDbConnectionForTests,
  ingestNote,
  listNotes,
  saveNote,
  updateUnIngestedNote,
} from '../storage/notesDb';
import { syncNotesToLocalWiki } from '../storage/localWikiFs';
import { DEFAULT_SETTINGS } from '../storage/settingsStore';

function createMockDirectoryHandle() {
  const dirs = new Map<string, ReturnType<typeof createMockDirectoryHandle>>();
  const files = new Map<string, string>();
  return {
    kind: 'directory' as const,
    name: 'VoiceNotesWiki',
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
      let sub = dirs.get(name);
      if (!sub) {
        if (!opts?.create) throw new Error('NotFoundError');
        sub = createMockDirectoryHandle();
        dirs.set(name, sub);
      }
      return sub;
    },
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      if (!files.has(name) && !opts?.create) {
        throw new Error('NotFoundError');
      }
      return {
        kind: 'file' as const,
        name,
        async createWritable() {
          let pending = '';
          return {
            async write(data: string) {
              pending += data;
            },
            async close() {
              files.set(name, pending);
            },
          };
        },
        async getFile() {
          const text = files.get(name) ?? '';
          return new File([text], name, { type: 'text/markdown' });
        },
      };
    },
    _dumpFiles() {
      const out: Record<string, string> = {};
      for (const [k, v] of files.entries()) out[k] = v;
      for (const [dn, sub] of dirs.entries()) {
        for (const [k, v] of Object.entries(sub._dumpFiles())) {
          out[`${dn}/${k}`] = v;
        }
      }
      return out;
    },
    _seedFile(name: string, content: string) {
      files.set(name, content);
    },
  };
}

beforeEach(() => {
  _resetDbConnectionForTests();
});

describe('markdownFormat & mcpSnippets', () => {
  it('generates mcp_server.py-compatible raw note YAML frontmatter and ## Final Transcript', () => {
    const md = buildRawNoteMarkdown({
      id: '2026-12-31-demo-talk',
      title: 'Demo: "Local AI" Talk',
      date: '2026-12-31T10:00:00Z',
      language: 'en',
      templateUsed: 'default_hook_middle_end',
      tags: ['demo', 'en'],
      summary: 'Quick overview of local voice workflows.',
      finalScript: '## Opening Hook\n\nWelcome everyone to our local demo.',
    });

    expect(md.startsWith('---\n')).toBe(true);
    expect(md).toContain('id: "2026-12-31-demo-talk"');
    expect(md).toContain('title: "Demo: \\"Local AI\\" Talk"');
    expect(md).toContain('# Demo: "Local AI" Talk');
    expect(md).toContain('## Final Transcript\n\n## Opening Hook\n\nWelcome everyone to our local demo.');
  });

  it('builds OKF wiki reference markdown and index markdown', () => {
    const sourceId = makeSourceId('2026-12-31-demo-talk');
    const refMd = buildWikiReferenceMarkdown(
      {
        id: '2026-12-31-demo-talk',
        title: 'Demo Talk',
        date: '2026-12-31T10:00:00Z',
        tags: ['demo'],
        summary: 'Short overview.',
      },
      sourceId,
      '## Overview\n\nRuns locally.',
      'voicenotetaker/local-rules',
      '2026-12-31T10:05:00Z',
      'abc123',
    );
    expect(refMd).toContain('type: "Reference"');
    expect(refMd).toContain(`[^${sourceId}]`);
    expect(refMd).toContain('raw/notes/2026-12-31-demo-talk.md');

    const indexMd = buildWikiIndexMarkdown([
      {
        noteId: '2026-12-31-demo-talk',
        pagePath: 'wiki/references/2026-12-31-demo-talk.md',
        title: 'Demo Talk',
        description: 'Short overview.',
        tags: ['demo'],
        status: 'draft',
        generatedAt: '2026-12-31T10:05:00Z',
        sourceId,
        contentHash: 'abc123',
        markdown: refMd,
        body: '## Overview',
      },
    ]);
    expect(indexMd).toContain('- [Demo Talk](references/2026-12-31-demo-talk.md)');
  });

  it('sets BOTH VOICENOTE_DATA_DIR and VOICENOTE_WIKI_DIR in all 3 MCP snippets', () => {
    const bundle = buildMcpSnippets('/Users/alice/Documents/VoiceNotesWiki', '/Users/alice/bin/mcp_server.py');

    const claude = JSON.parse(bundle.claudeCodeJson);
    expect(claude.mcpServers.voicenotetaker.command).toBe('python3');
    expect(claude.mcpServers.voicenotetaker.args).toEqual(['/Users/alice/bin/mcp_server.py']);
    expect(claude.mcpServers.voicenotetaker.env.VOICENOTE_DATA_DIR).toBe('/Users/alice/Documents/VoiceNotesWiki');
    expect(claude.mcpServers.voicenotetaker.env.VOICENOTE_WIKI_DIR).toBe('/Users/alice/Documents/VoiceNotesWiki');

    const agy = JSON.parse(bundle.antigravityJson);
    expect(agy.mcpServers.voicenotetaker.env.VOICENOTE_DATA_DIR).toBe('/Users/alice/Documents/VoiceNotesWiki');
    expect(agy.mcpServers.voicenotetaker.env.VOICENOTE_WIKI_DIR).toBe('/Users/alice/Documents/VoiceNotesWiki');

    expect(bundle.codexToml).toContain('VOICENOTE_DATA_DIR = "/Users/alice/Documents/VoiceNotesWiki"');
    expect(bundle.codexToml).toContain('VOICENOTE_WIKI_DIR = "/Users/alice/Documents/VoiceNotesWiki"');
  });

  it('enforces immutable raw note protection in IndexedDB and localWikiFs', async () => {
    const note = await saveNote({
      title: 'Immutable Test',
      finalScript: 'Initial script body.',
      language: 'en',
      tags: ['test'],
    });
    expect(note.ingestionStatus).toBe('not_ingested');
    expect(note.contentSha256).toBe(await computeSha256Hex('Initial script body.'));

    // Editable before ingestion
    const edited = await updateUnIngestedNote(note.id, { finalScript: 'Updated before ingest.' });
    expect(edited.finalScript).toBe('Updated before ingest.');

    // Sync to mock local folder
    const mockDir = createMockDirectoryHandle();
    const res1 = await syncNotesToLocalWiki(
      mockDir as unknown as FileSystemDirectoryHandle,
      [edited],
    );
    expect(res1.written).toBe(1);
    expect(res1.skippedExisting).toBe(0);

    // Re-sync MUST NOT overwrite existing raw/notes/<id>.md
    const tamperedNote = { ...edited, rawMarkdown: 'SHOULD NOT OVERWRITE' };
    const res2 = await syncNotesToLocalWiki(
      mockDir as unknown as FileSystemDirectoryHandle,
      [tamperedNote],
    );
    expect(res2.written).toBe(0);
    expect(res2.skippedExisting).toBe(1);
    const files = mockDir._dumpFiles();
    expect(files[`raw/notes/${note.id}.md`]).toContain('Updated before ingest.');
    expect(files[`raw/notes/${note.id}.md`]).not.toContain('SHOULD NOT OVERWRITE');
    expect(files['wiki/index.md']).toBeDefined();

    // Manual ingest locks note permanently in IndexedDB
    const ingested = await ingestNote(note.id, DEFAULT_SETTINGS);
    expect(ingested.note.ingestionStatus).toBe('ingested');
    expect(ingested.note.locked).toBe(true);
    await expect(updateUnIngestedNote(note.id, { finalScript: 'Blocked edit.' })).rejects.toThrow(
      /immutable/,
    );

    const all = await listNotes({ ingestionStatus: 'ingested' });
    expect(all.some((n) => n.id === note.id)).toBe(true);
  });
});
