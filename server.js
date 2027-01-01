#!/usr/bin/env node
/**
 * AgentBridge v3 Root Entry Compatibility Shim
 * Preserves `node server.js` and `start.bat` entrypoint compatibility.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(__dirname, 'dist', 'server', 'index.js');

if (!fs.existsSync(entry)) {
  console.error('[AgentBridge v3] Build output missing (dist/server/index.js). Please run `npm run build` first.');
  process.exit(1);
}

await import(pathToFileURL(entry).href);
