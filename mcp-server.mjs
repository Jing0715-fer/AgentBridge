#!/usr/bin/env node
/**
 * AgentBridge v3 MCP Server Compatibility Shim (Official @modelcontextprotocol/sdk)
 * Preserves existing Codex/WorkBuddy/Gemini-PC-Agent config paths (`node mcp-server.mjs --agent <id> [--profile full|collab_only|read_only]`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(__dirname, 'dist', 'mcp', 'mcp-server.js');

if (!fs.existsSync(entry)) {
  console.error('[AgentBridge MCP] Build output missing (dist/mcp/mcp-server.js). Please run `npm run build` first.');
  process.exit(1);
}

const mod = await import(pathToFileURL(entry).href);
await mod.runMcpStdioServer(process.argv);
