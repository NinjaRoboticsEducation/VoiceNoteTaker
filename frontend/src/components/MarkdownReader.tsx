import React, { useMemo } from 'react';
import { BookOpen } from 'lucide-react';
import type { AskWikiCitation } from '@/types/api';

interface MarkdownReaderProps {
  content: string;
  citations?: AskWikiCitation[];
  onCitationClick?: (citation: AskWikiCitation) => void;
  compact?: boolean;
  className?: string;
}

type BlockNode =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'code'; language: string; code: string }
  | { type: 'hr' }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'paragraph'; lines: string[] };

function parseBlocks(raw: string): BlockNode[] {
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})([\w-]*)\s*$/);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const language = fenceMatch[2] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeLine = lines[i].trim();
        const closeMatch = closeLine.match(new RegExp(`^${fenceMarker}{${fenceLen},}\\s*$`));
        if (closeMatch) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // ATX Headings (# to ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      blocks.push({ type: 'heading', level, text: headingMatch[2] });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (/^[-*+]\s+/.test(cur)) {
          items.push(cur.replace(/^[-*+]\s+/, ''));
          i += 1;
        } else if (
          items.length > 0 &&
          cur.length > 0 &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^(\d+[.)]|[-*+])\s+/.test(cur)
        ) {
          items[items.length - 1] += ` ${cur}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (/^\d+[.)]\s+/.test(cur)) {
          items.push(cur.replace(/^\d+[.)]\s+/, ''));
          i += 1;
        } else if (
          items.length > 0 &&
          cur.length > 0 &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^(\d+[.)]|[-*+])\s+/.test(cur)
        ) {
          items[items.length - 1] += ` ${cur}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph (collect until blank line or block starter)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curRaw = lines[i];
      const cur = curRaw.trim();
      if (!cur) break;
      if (
        /^(`{3,}|~{3,})/.test(cur) ||
        /^(?:---+|\*\*\*+|___+)\s*$/.test(cur) ||
        /^(#{1,4})\s+/.test(cur) ||
        /^>\s?/.test(cur) ||
        /^[-*+]\s+/.test(cur) ||
        /^\d+[.)]\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(curRaw.trimEnd());
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: paraLines });
    } else {
      i += 1;
    }
  }

  return blocks;
}

function buildCitationMap(citations?: AskWikiCitation[]): Map<string, AskWikiCitation> {
  const map = new Map<string, AskWikiCitation>();
  if (!citations) return map;
  for (const cit of citations) {
    const dateShort = cit.date.slice(0, 10);
    map.set(`[${cit.title}, ${dateShort}]`.toLowerCase(), cit);
    if (cit.label) {
      const cleanLabel = cit.label.trim();
      map.set(cleanLabel.toLowerCase(), cit);
      if (!cleanLabel.startsWith('[')) {
        map.set(`[${cleanLabel}]`.toLowerCase(), cit);
      }
    }
  }
  return map;
}

function findCitation(
  rawBracket: string,
  citationMap: Map<string, AskWikiCitation>,
  citations?: AskWikiCitation[],
): AskWikiCitation | undefined {
  const exact = citationMap.get(rawBracket.toLowerCase());
  if (exact) return exact;
  if (!citations || citations.length === 0) return undefined;
  const inner = rawBracket.slice(1, -1).trim();
  const dateSuffixMatch = inner.match(/^(.+?),\s*(\d{4}-\d{2}-\d{2})$/);
  if (!dateSuffixMatch) return undefined;
  const candidateTitle = dateSuffixMatch[1].trim().toLowerCase();
  const candidateDate = dateSuffixMatch[2];
  return citations.find(
    (c) =>
      c.date.slice(0, 10) === candidateDate &&
      c.title.trim().toLowerCase() === candidateTitle,
  );
}

const INLINE_TOKEN_SOURCE =
  '`([^`]+)`|\\*\\*\\*([\\s\\S]+?)\\*\\*\\*|\\*\\*([\\s\\S]+?)\\*\\*|__([\\s\\S]+?)__|\\*([^*\n]+?)\\*|(?<![\\w])_([^_\n]+?)_(?![\\w])|(\\[[^\\]\n]+,\\s*\\d{4}-\\d{2}-\\d{2}\\])';

function renderInline(
  text: string,
  keyPrefix: string,
  citationMap: Map<string, AskWikiCitation>,
  citations?: AskWikiCitation[],
  onCitationClick?: (citation: AskWikiCitation) => void,
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let tokenIndex = 0;

  // Fresh RegExp instance per call prevents recursive lastIndex clobbering
  const regex = new RegExp(INLINE_TOKEN_SOURCE, 'g');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const nextIndex = regex.lastIndex > match.index ? regex.lastIndex : match.index + 1;
    const tokenKey = `${keyPrefix}-${tokenIndex++}`;

    if (match[1] !== undefined) {
      // inline code
      nodes.push(
        <code
          key={tokenKey}
          className="rounded-[4px] bg-[#1a2332]/8 px-1.5 py-0.5 font-mono text-[0.875em] text-[#1a2332]"
        >
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined) {
      // ***bold italic***
      nodes.push(
        <strong key={tokenKey} className="font-semibold text-[#1a2332]">
          <em className="italic">
            {renderInline(match[2], tokenKey, citationMap, citations, onCitationClick)}
          </em>
        </strong>,
      );
    } else if (match[3] !== undefined || match[4] !== undefined) {
      // **bold** / __bold__
      const inner = match[3] ?? match[4] ?? '';
      nodes.push(
        <strong key={tokenKey} className="font-semibold text-[#1a2332]">
          {renderInline(inner, tokenKey, citationMap, citations, onCitationClick)}
        </strong>,
      );
    } else if (match[5] !== undefined || match[6] !== undefined) {
      // *italic* / _italic_
      const inner = match[5] ?? match[6] ?? '';
      nodes.push(
        <em key={tokenKey} className="italic">
          {renderInline(inner, tokenKey, citationMap, citations, onCitationClick)}
        </em>,
      );
    } else if (match[7] !== undefined) {
      // [Title, YYYY-MM-DD]
      const rawCit = match[7];
      const matched =
        onCitationClick ? findCitation(rawCit, citationMap, citations) : undefined;
      if (matched && onCitationClick) {
        nodes.push(
          <button
            key={tokenKey}
            type="button"
            onClick={() => onCitationClick(matched)}
            className="mx-0.5 inline-flex items-center gap-1 rounded-[4px] bg-[#a8dadc]/35 px-1.5 py-0.5 align-baseline text-[0.82em] font-medium text-[#237171] transition-colors hover:bg-[#a8dadc]/65"
          >
            <BookOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{rawCit}</span>
          </button>,
        );
      } else {
        nodes.push(
          <span
            key={tokenKey}
            className="mx-0.5 inline rounded-[4px] bg-[#a8dadc]/25 px-1 py-0.5 text-[0.85em] font-medium text-[#237171]"
          >
            {rawCit}
          </span>,
        );
      }
    }

    lastIndex = nextIndex;
    regex.lastIndex = nextIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export const MarkdownReader: React.FC<MarkdownReaderProps> = ({
  content,
  citations,
  onCitationClick,
  compact = false,
  className = '',
}) => {
  const blocks = useMemo(() => parseBlocks(content || ''), [content]);
  const citationMap = useMemo(() => buildCitationMap(citations), [citations]);

  const baseTextClass = compact
    ? 'max-w-full space-y-2.5 font-body text-xs leading-relaxed text-[#1a2332]'
    : 'max-w-[72ch] space-y-3.5 font-body text-[15px] leading-[1.7] text-[#1a2332]';

  return (
    <div className={`${baseTextClass} ${className}`.trim()}>
      {blocks.map((block, idx) => {
        const key = `md-${idx}`;
        switch (block.type) {
          case 'heading': {
            const inner = renderInline(
              block.text,
              key,
              citationMap,
              citations,
              onCitationClick,
            );
            if (block.level === 1) {
              return (
                <h1
                  key={key}
                  className={`font-heading font-semibold text-[#1a2332] ${
                    compact ? 'pt-1 text-sm' : 'pt-2 text-xl'
                  }`}
                >
                  {inner}
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2
                  key={key}
                  className={`font-heading font-semibold text-[#1a2332] ${
                    compact
                      ? 'border-b border-[#1a2332]/10 pb-0.5 pt-1 text-[13px]'
                      : 'border-b border-[#1a2332]/10 pb-1 pt-2 text-lg'
                  }`}
                >
                  {inner}
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3
                  key={key}
                  className={`font-heading font-semibold text-[#1a2332] ${
                    compact ? 'pt-0.5 text-xs' : 'pt-1.5 text-base'
                  }`}
                >
                  {inner}
                </h3>
              );
            }
            return (
              <h4
                key={key}
                className={`font-heading font-semibold text-[#237171] ${
                  compact ? 'text-xs' : 'text-sm'
                }`}
              >
                {inner}
              </h4>
            );
          }

          case 'code':
            return (
              <div
                key={key}
                className="overflow-x-auto rounded-[6px] border border-[#1a2332]/15 bg-[#1a2332] text-[#f1faee]"
              >
                {block.language && (
                  <div className="border-b border-white/10 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-[#a8dadc]">
                    {block.language}
                  </div>
                )}
                <pre className="p-3 font-mono text-[12px] leading-relaxed">
                  <code>{block.code}</code>
                </pre>
              </div>
            );

          case 'hr':
            return <hr key={key} className="my-3 border-t border-[#1a2332]/15" />;

          case 'blockquote':
            return (
              <blockquote
                key={key}
                className="rounded-r-[4px] border-l-[3px] border-[#2d8b8b] bg-[#f1faee] px-3.5 py-2 text-[#4a5b6c]"
              >
                {block.lines.map((line, lIdx) => (
                  <p key={`${key}-q-${lIdx}`} className={lIdx > 0 ? 'mt-1.5' : ''}>
                    {renderInline(
                      line,
                      `${key}-q-${lIdx}`,
                      citationMap,
                      citations,
                      onCitationClick,
                    )}
                  </p>
                ))}
              </blockquote>
            );

          case 'ul':
            return (
              <ul
                key={key}
                className={`list-disc space-y-1.5 ${compact ? 'pl-4' : 'pl-6'} marker:text-[#2d8b8b]`}
              >
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-ul-${itemIdx}`}>
                    {renderInline(
                      item,
                      `${key}-ul-${itemIdx}`,
                      citationMap,
                      citations,
                      onCitationClick,
                    )}
                  </li>
                ))}
              </ul>
            );

          case 'ol':
            return (
              <ol
                key={key}
                className={`list-decimal space-y-1.5 ${compact ? 'pl-4' : 'pl-6'} marker:font-medium marker:text-[#2d8b8b]`}
              >
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-ol-${itemIdx}`}>
                    {renderInline(
                      item,
                      `${key}-ol-${itemIdx}`,
                      citationMap,
                      citations,
                      onCitationClick,
                    )}
                  </li>
                ))}
              </ol>
            );

          case 'paragraph':
          default:
            return (
              <p key={key}>
                {block.lines.map((line, lIdx) => (
                  <React.Fragment key={`${key}-p-${lIdx}`}>
                    {lIdx > 0 && <br />}
                    {renderInline(
                      line,
                      `${key}-p-${lIdx}`,
                      citationMap,
                      citations,
                      onCitationClick,
                    )}
                  </React.Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
};
