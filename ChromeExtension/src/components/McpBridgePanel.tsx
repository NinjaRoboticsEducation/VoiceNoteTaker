import React, { useMemo, useState } from 'react';
import { Check, Copy, Download, FolderOpen, Terminal } from 'lucide-react';
import { useI18n } from '../i18n';
import { buildMcpSnippets } from '../storage/mcpSnippets';

export interface McpBridgePanelProps {
  defaultWikiDir?: string;
  defaultScriptPath?: string;
  onWikiDirChange?: (path: string) => void;
  onScriptPathChange?: (path: string) => void;
}

type ToolTab = 'claude' | 'codex' | 'antigravity';

export const McpBridgePanel: React.FC<McpBridgePanelProps> = ({
  defaultWikiDir,
  defaultScriptPath,
  onWikiDirChange,
  onScriptPathChange,
}) => {
  const { t } = useI18n();
  const [wikiDir, setWikiDir] = useState(
    defaultWikiDir || '/Users/YOU/Documents/VoiceNotesWiki',
  );
  const [scriptPath, setScriptPath] = useState(
    defaultScriptPath || '/Users/YOU/Downloads/mcp_server.py',
  );
  const [activeTab, setActiveTab] = useState<ToolTab>('claude');
  const [copiedKey, setCopiedKey] = useState<ToolTab | null>(null);
  const [downloadedNotice, setDownloadedNotice] = useState<string | null>(null);

  const snippets = useMemo(
    () => buildMcpSnippets(wikiDir, scriptPath),
    [wikiDir, scriptPath],
  );

  const activeSnippet =
    activeTab === 'claude'
      ? {
          filename: '.mcp.json',
          label: t('mcp.tabClaude'),
          content: snippets.claudeCodeJson,
        }
      : activeTab === 'codex'
        ? {
            filename: '.codex/config.toml',
            label: t('mcp.tabCodex'),
            content: snippets.codexToml,
          }
        : {
            filename: '~/.gemini/antigravity/mcp_config.json',
            label: t('mcp.tabAntigravity'),
            content: snippets.antigravityJson,
          };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(activeSnippet.content);
      setCopiedKey(activeTab);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Ignore clipboard write errors in restricted contexts
    }
  };

  const handleDownloadMcpServer = async () => {
    try {
      const res = await fetch('./assets/mcp_server.py');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const blob = new Blob([text], { type: 'text/x-python;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mcp_server.py';
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownloadedNotice(t('mcp.downloadedScriptToast'));
      window.setTimeout(() => setDownloadedNotice(null), 2600);
    } catch (err) {
      setDownloadedNotice(
        `${t('common.errorPrefix')}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  return (
    <section className="space-y-3 rounded-[8px] border border-[#2d8b8b]/30 bg-white p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-1.5 font-heading text-xs font-bold text-[#1a2332]">
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[#2d8b8b]" aria-hidden="true" />
            <span>{t('mcp.title')}</span>
          </h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[#4a5b6c]">
            {t('mcp.subtitle')}
          </p>
        </div>

        <button
          type="button"
          onClick={handleDownloadMcpServer}
          className="inline-flex shrink-0 items-center gap-1 rounded-[6px] bg-[#1a2332] px-2.5 py-1.5 text-[11px] font-semibold text-[#f1faee] transition hover:bg-[#243247]"
        >
          <Download className="h-3 w-3 text-[#a8dadc]" aria-hidden="true" />
          <span>{t('mcp.downloadScriptBtn')}</span>
        </button>
      </div>

      {downloadedNotice && (
        <p className="rounded-[6px] border border-[#2d8b8b]/30 bg-[#f1faee] px-2.5 py-1.5 text-[11px] font-medium text-[#237171]">
          {downloadedNotice}
        </p>
      )}

      <div className="space-y-2.5">
        <label className="block space-y-1">
          <span className="flex items-center gap-1 text-[11px] font-semibold text-[#1a2332]">
            <FolderOpen className="h-3 w-3 shrink-0 text-[#2d8b8b]" aria-hidden="true" />
            <span>{t('mcp.wikiPathLabel')}</span>
          </span>
          <input
            type="text"
            value={wikiDir}
            onChange={(e) => {
              setWikiDir(e.target.value);
              onWikiDirChange?.(e.target.value);
            }}
            placeholder="/Users/YOU/Documents/VoiceNotesWiki"
            className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/50 px-2.5 py-1.5 font-mono text-[11px] text-[#1a2332]"
          />
          <span className="block text-[10px] leading-snug text-[#4a5b6c]">
            {t('mcp.wikiPathHint')}
          </span>
        </label>

        <label className="block space-y-1">
          <span className="text-[11px] font-semibold text-[#1a2332]">
            {t('mcp.scriptPathLabel')}
          </span>
          <input
            type="text"
            value={scriptPath}
            onChange={(e) => {
              setScriptPath(e.target.value);
              onScriptPathChange?.(e.target.value);
            }}
            placeholder="/Users/YOU/Downloads/mcp_server.py"
            className="w-full rounded-[6px] border border-[#1a2332]/20 bg-[#f1faee]/50 px-2.5 py-1.5 font-mono text-[11px] text-[#1a2332]"
          />
        </label>
      </div>

      {/* Tool Tabs */}
      <div className="grid grid-cols-3 gap-1">
        {(
          [
            { id: 'claude' as ToolTab, label: t('mcp.tabClaude') },
            { id: 'codex' as ToolTab, label: t('mcp.tabCodex') },
            { id: 'antigravity' as ToolTab, label: t('mcp.tabAntigravity') },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`rounded-[5px] px-2 py-1.5 text-[11px] font-semibold transition ${
              activeTab === tab.id
                ? 'bg-[#1a2332] text-[#f1faee]'
                : 'bg-[#f1faee] text-[#4a5b6c] hover:bg-[#a8dadc]/40 hover:text-[#1a2332]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Snippet Box */}
      <div className="overflow-hidden rounded-[7px] border border-[#1a2332]/15 bg-[#1a2332] text-[#f1faee]">
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-1.5">
          <span className="truncate font-mono text-[10px] text-[#a8dadc]">
            {t('mcp.fileLabel')}: {activeSnippet.filename}
          </span>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-[#2d8b8b] px-2 py-0.5 text-[10px] font-semibold text-white transition hover:bg-[#237171]"
          >
            {copiedKey === activeTab ? (
              <>
                <Check className="h-3 w-3" aria-hidden="true" />
                <span>{t('common.copied')}</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" aria-hidden="true" />
                <span>{t('common.copy')}</span>
              </>
            )}
          </button>
        </div>
        <pre className="overflow-x-auto p-2.5 font-mono text-[10px] leading-relaxed text-[#f1faee]">
          <code>{activeSnippet.content}</code>
        </pre>
      </div>

      <p className="rounded-[6px] border border-[#2d8b8b]/20 bg-[#f1faee] px-2.5 py-1.5 text-[10px] text-[#4a5b6c]">
        {t('mcp.pythonNote')}
      </p>
    </section>
  );
};
