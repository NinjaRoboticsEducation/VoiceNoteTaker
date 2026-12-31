import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const extRoot = resolve(scriptDir, '..');
const srcMcp = resolve(extRoot, '../src/voicenotetaker/mcp_server.py');
const destDir = resolve(extRoot, 'public/assets');
const destMcp = resolve(destDir, 'mcp_server.py');

if (!existsSync(destDir)) {
  mkdirSync(destDir, { recursive: true });
}

if (existsSync(srcMcp)) {
  copyFileSync(srcMcp, destMcp);
  console.log(`[copy_mcp_asset] Copied mcp_server.py -> public/assets/mcp_server.py`);
} else if (!existsSync(destMcp)) {
  console.warn(`[copy_mcp_asset] Source mcp_server.py not found at ${srcMcp}`);
}
