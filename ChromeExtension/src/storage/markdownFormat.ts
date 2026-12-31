import type { Language, SavedNote, WikiReferencePage } from '../types/extension';

/**
 * Pure-JS safe YAML serializer using JSON-quoted scalars so VoiceNoteTaker's
 * stdlib `mcp_server.py` YAML frontmatter parser reads every note identically.
 */
export function serializeYamlFrontmatter(meta: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [key, val] of Object.entries(meta)) {
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of val) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const entries = Object.entries(item as Record<string, unknown>);
            entries.forEach(([sk, sv], idx) => {
              const prefix = idx === 0 ? '- ' : '  ';
              lines.push(`${prefix}${sk}: ${JSON.stringify(String(sv ?? ''))}`);
            });
          } else {
            lines.push(`- ${JSON.stringify(String(item ?? ''))}`);
          }
        }
      }
    } else if (val && typeof val === 'object') {
      const entries = Object.entries(val as Record<string, unknown>);
      if (entries.length === 0) {
        lines.push(`${key}: {}`);
      } else {
        lines.push(`${key}:`);
        for (const [sk, sv] of entries) {
          lines.push(`  ${sk}: ${JSON.stringify(String(sv ?? ''))}`);
        }
      }
    } else if (typeof val === 'boolean') {
      lines.push(`${key}: ${val ? 'true' : 'false'}`);
    } else if (typeof val === 'number') {
      lines.push(`${key}: ${val}`);
    } else if (val === null || val === undefined) {
      lines.push(`${key}: null`);
    } else {
      lines.push(`${key}: ${JSON.stringify(String(val))}`);
    }
  }
  return lines.join('\n');
}

export function slugifyNoteId(title: string): string {
  const slug = (title || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug) return slug.slice(0, 48);
  return `note-${Math.random().toString(16).slice(2, 8)}`;
}

export function sanitizeNoteId(noteId: string): string {
  const raw = (noteId || '').trim();
  if (
    !raw ||
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    raw.includes('\0') ||
    raw === '.'
  ) {
    throw new Error(`Invalid note ID: '${noteId}'`);
  }
  return raw;
}

export function countNoteWords(text: string, language: Language): number {
  const trimmed = (text || '').trim();
  if (!trimmed) return 0;
  if (language === 'en') {
    return trimmed.split(/\s+/).filter(Boolean).length;
  }
  return trimmed.replace(/\s+/g, '').length;
}

/**
 * Computes lowercase hex SHA-256 using Web Crypto (works in browser, Worker, and Node 20+).
 */
export async function computeSha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export interface RawNoteMarkdownInput {
  id: string;
  title: string;
  date: string;
  updatedAt?: string;
  language: Language;
  templateUsed: string;
  tags: string[];
  summary: string;
  finalScript: string;
}

/**
 * Builds `raw/notes/<id>.md` in exact VoiceNoteTaker `mcp_server.py` compatible format:
 * JSON-quoted YAML frontmatter + `# <title>` + `## Final Transcript`.
 */
export function buildRawNoteMarkdown(note: RawNoteMarkdownInput): string {
  const cleanId = sanitizeNoteId(note.id);
  const cleanTitle = (note.title || cleanId).trim();
  const cleanScript = (note.finalScript || '').trim();
  const cleanTags =
    note.tags.length > 0
      ? note.tags.map((t) => t.trim()).filter(Boolean)
      : ['voice-note', note.language];
  const firstLine =
    cleanScript
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#')) ?? cleanTitle;
  const cleanSummary = (note.summary || firstLine).trim().slice(0, 180);

  const frontmatter: Record<string, unknown> = {
    id: cleanId,
    title: cleanTitle,
    date: note.date,
    language: note.language,
    template_used: note.templateUsed || 'raw_cleaned_draft',
    tags: cleanTags,
    summary: cleanSummary,
  };
  if (note.updatedAt) {
    frontmatter.updated_at = note.updatedAt;
  }

  const yamlBlock = serializeYamlFrontmatter(frontmatter);
  return `---\n${yamlBlock}\n---\n\n# ${cleanTitle}\n\n## Final Transcript\n\n${cleanScript}\n`;
}

/**
 * Builds `wiki/references/<id>.md` OKF Reference page matching desktop `wiki/service.py`.
 */
export function buildWikiReferenceMarkdown(
  note: Pick<SavedNote, 'id' | 'title' | 'date' | 'tags' | 'summary'>,
  sourceId: string,
  synthesizedBody: string,
  generatedBy = 'voicenotetaker-extension',
  generatedAtIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  contentHash = '',
): string {
  const cleanId = sanitizeNoteId(note.id);
  const bodyWithCite = synthesizedBody.includes(`[^${sourceId}]`)
    ? synthesizedBody.trim()
    : `${synthesizedBody.trim()} [^${sourceId}]`;

  const okfMeta: Record<string, unknown> = {
    type: 'Reference',
    title: note.title,
    description: note.summary || `Reference page for voice note ${note.title}.`,
    tags: note.tags,
    status: 'draft',
    generated: {
      by: generatedBy,
      at: generatedAtIso,
    },
    sources: [
      {
        id: sourceId,
        resource: `urn:voicenotetaker:note:${cleanId}`,
        title: note.title,
        content_hash: contentHash,
      },
    ],
  };

  const yamlMeta = serializeYamlFrontmatter(okfMeta);
  return (
    `---\n${yamlMeta}\n---\n\n` +
    `# ${note.title}\n\n` +
    `${bodyWithCite}\n\n` +
    `[^${sourceId}]: Source voice note \`${cleanId}\` (\`raw/notes/${cleanId}.md\`, ${note.date}).\n`
  );
}

/**
 * Builds `wiki/index.md` listing all ingested reference pages cleanly.
 */
export function buildWikiIndexMarkdown(pages: ReadonlyArray<WikiReferencePage>): string {
  const sorted = [...pages].sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  const lines: string[] = [
    '---',
    serializeYamlFrontmatter({
      type: 'Index',
      title: 'VoiceNoteTaker Personal Notes Wiki',
      description: 'Index of ingested voice script reference pages.',
      status: 'draft',
      updated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    }),
    '---',
    '',
    '# Personal Notes Wiki Index',
    '',
  ];

  if (sorted.length === 0) {
    lines.push('_No ingested notes yet. Open a saved note and click "Ingest to Wiki" to add it here._');
    lines.push('');
    return lines.join('\n');
  }

  lines.push('## References', '');
  for (const page of sorted) {
    const dateShort = page.generatedAt.slice(0, 10);
    const desc = page.description ? ` — ${page.description}` : '';
    lines.push(`- [${page.title}](references/${page.noteId}.md)${desc} (${dateShort})`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Generates deterministic source ID for wiki footnote citations (e.g. `src-note-id`).
 */
export function makeSourceId(noteId: string): string {
  const clean = sanitizeNoteId(noteId)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `src-${clean || 'note'}`;
}
