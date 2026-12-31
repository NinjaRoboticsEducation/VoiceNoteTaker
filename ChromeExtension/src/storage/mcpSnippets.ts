import type { McpSnippetsBundle } from '../types/extension';

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Generates copy-paste MCP configuration snippets for Claude Code, OpenAI Codex,
 * and Google Antigravity.
 *
 * Critical Catch #1 fix: sets BOTH `VOICENOTE_DATA_DIR` AND `VOICENOTE_WIKI_DIR`
 * to the user's chosen Local Wiki folder so VoiceNoteTaker's stdlib `mcp_server.py`
 * reads `raw/notes/`, `wiki/references/`, and `wiki/index.md` directly.
 */
export function buildMcpSnippets(
  wikiDirInput?: string,
  mcpScriptPathInput?: string,
): McpSnippetsBundle {
  const wikiDir =
    (wikiDirInput || '').trim() || '/Users/YOU/Documents/VoiceNotesWiki';
  const mcpScriptPath =
    (mcpScriptPathInput || '').trim() || '/Users/YOU/Downloads/mcp_server.py';

  const claudeConfig = {
    mcpServers: {
      voicenotetaker: {
        command: 'python3',
        args: [mcpScriptPath],
        env: {
          VOICENOTE_DATA_DIR: wikiDir,
          VOICENOTE_WIKI_DIR: wikiDir,
        },
      },
    },
  };

  const antigravityConfig = {
    mcpServers: {
      voicenotetaker: {
        command: 'python3',
        args: [mcpScriptPath],
        env: {
          VOICENOTE_DATA_DIR: wikiDir,
          VOICENOTE_WIKI_DIR: wikiDir,
        },
      },
    },
  };

  const codexToml = [
    '[mcp_servers.voicenotetaker]',
    'command = "python3"',
    `args = ["${escapeTomlString(mcpScriptPath)}"]`,
    '',
    '[mcp_servers.voicenotetaker.env]',
    `VOICENOTE_DATA_DIR = "${escapeTomlString(wikiDir)}"`,
    `VOICENOTE_WIKI_DIR = "${escapeTomlString(wikiDir)}"`,
  ].join('\n');

  return {
    claudeCodeJson: JSON.stringify(claudeConfig, null, 2),
    codexToml,
    antigravityJson: JSON.stringify(antigravityConfig, null, 2),
    wikiDir,
    mcpScriptPath,
  };
}
