import fs from 'node:fs';
import path from 'node:path';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  '.agentbridge-worktrees',
  'data',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.turbo',
  '.cache',
]);

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs']);
const MAX_DEPTH = 4;
const MAX_FILES_SCANNED = 250;
const MAX_FILE_READ_BYTES = 48 * 1024;
const CACHE_TTL_MS = 30_000;

export interface RepoMapEntry {
  relPath: string;
  symbols: string[];
  score: number;
}

export interface RepoMapResult {
  workspaceDir: string;
  generatedAt: string;
  scannedFiles: number;
  includedFiles: number;
  truncated: boolean;
  cached: boolean;
  text: string;
  entries: RepoMapEntry[];
}

interface CachedScan {
  at: number;
  fingerprint: string;
  scannedFiles: number;
  entries: Array<{ relPath: string; symbols: string[] }>;
}

const repoMapCache = new Map<string, CachedScan>();

export function clearRepoMapCache(): void {
  repoMapCache.clear();
}

function extractQueryKeywords(query: string): string[] {
  const raw = String(query || '').trim();
  if (!raw) return [];
  const words = raw.match(/[a-zA-Z0-9_.-]{2,}/g) || [];
  const cjk = raw.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  return Array.from(new Set([...words.map((w) => w.toLowerCase()), ...cjk])).slice(0, 16);
}

/**
 * Pure TypeScript zero-dependency heuristic symbol extractor for TS/JS/Py/Go/Rust files.
 */
export function extractFileSymbols(content: string, ext: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => {
    const clean = s.trim();
    if (!clean || seen.has(clean) || symbols.length >= 12) return;
    seen.add(clean);
    symbols.push(clean);
  };

  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    const patterns: Array<[RegExp, string]> = [
      [/^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm, 'class'],
      [/^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm, 'fn'],
      [/^\s*export\s+(?:interface|type)\s+([A-Za-z_$][\w$]*)/gm, 'type'],
      [/^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm, 'fn'],
      [/^\s*export\s+const\s+([A-Z][A-Z0-9_]{2,})\b/gm, 'const'],
    ];
    for (const [re, kind] of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(content)) !== null) {
        if (m[1]) add(`${kind} ${m[1]}`);
      }
    }
    // Route registrations (Hono/Express)
    const routeRe = /\.\b(get|post|put|patch|delete)\(\s*['"`](\/api\/[^'"`]{1,64})['"`]/g;
    let rm: RegExpExecArray | null;
    while ((rm = routeRe.exec(content)) !== null) {
      if (rm[1] && rm[2]) add(`${rm[1].toUpperCase()} ${rm[2]}`);
    }
  } else if (ext === '.py') {
    const pyRe = /^(?:async\s+)?(def|class)\s+([A-Za-z_][\w]*)/gm;
    let m: RegExpExecArray | null;
    while ((m = pyRe.exec(content)) !== null) {
      if (m[2] && !m[2].startsWith('_')) add(`${m[1]} ${m[2]}`);
    }
  } else if (ext === '.go') {
    const goRe = /^(?:func\s+(?:\([^)]+\)\s+)?([A-Z][\w]*)|type\s+([A-Z][\w]*)\s+(?:struct|interface))/gm;
    let m: RegExpExecArray | null;
    while ((m = goRe.exec(content)) !== null) {
      const name = m[1] || m[2];
      if (name) add(m[1] ? `func ${name}` : `type ${name}`);
    }
  } else if (ext === '.rs') {
    const rsRe = /^\s*pub\s+(?:async\s+)?(fn|struct|enum|trait)\s+([A-Za-z_][\w]*)/gm;
    let m: RegExpExecArray | null;
    while ((m = rsRe.exec(content)) !== null) {
      if (m[1] && m[2]) add(`${m[1]} ${m[2]}`);
    }
  }

  return symbols;
}

function scanWorkspaceFiles(rootDir: string): {
  fingerprint: string;
  scannedFiles: number;
  entries: Array<{ relPath: string; symbols: string[] }>;
} {
  const entries: Array<{ relPath: string; symbols: string[] }> = [];
  let scannedFiles = 0;
  let maxMtime = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || scannedFiles >= MAX_FILES_SCANNED) return;
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    // Prioritize src/, app/, lib/, packages/, tests/ directories deterministically
    dirEntries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const dirent of dirEntries) {
      if (scannedFiles >= MAX_FILES_SCANNED) break;
      const name = dirent.name;
      if (name.startsWith('.') && name !== '.agentbridge.json') continue;
      if (dirent.isDirectory()) {
        if (IGNORED_DIRS.has(name)) continue;
        walk(path.join(dir, name), depth + 1);
        continue;
      }
      if (!dirent.isFile()) continue;

      const fullPath = path.join(dir, name);
      const ext = path.extname(name).toLowerCase();
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      // Keep top-level manifest files as orientation anchors
      const isKeyConfig =
        depth === 0 &&
        ['package.json', 'tsconfig.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', '.agentbridge.json'].includes(name);
      if (!CODE_EXTS.has(ext) && !isKeyConfig) continue;

      scannedFiles += 1;
      let symbols: string[] = [];
      try {
        const st = fs.statSync(fullPath);
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        if (CODE_EXTS.has(ext) && st.size <= MAX_FILE_READ_BYTES) {
          const content = fs.readFileSync(fullPath, 'utf8');
          symbols = extractFileSymbols(content, ext);
        }
      } catch {}

      entries.push({ relPath, symbols });
    }
  };

  walk(rootDir, 0);
  return {
    fingerprint: `${scannedFiles}:${Math.floor(maxMtime)}`,
    scannedFiles,
    entries,
  };
}

/**
 * Generates a bounded, symbol-annotated Repo Map for a workspace directory,
 * boosting files relevant to the current goal / query keywords and caching scans for 30s.
 */
export function buildWorkspaceRepoMap(
  workspaceDir: string,
  opts: { query?: string; maxChars?: number; forceRefresh?: boolean } = {}
): RepoMapResult {
  const resolved = path.resolve(workspaceDir);
  const maxChars = Math.min(Math.max(opts.maxChars ?? 1800, 400), 6000);
  const now = Date.now();

  let scan = !opts.forceRefresh ? repoMapCache.get(resolved) : undefined;
  let cached = false;
  if (scan && now - scan.at < CACHE_TTL_MS) {
    cached = true;
  } else {
    const fresh = scanWorkspaceFiles(resolved);
    scan = { at: now, ...fresh };
    repoMapCache.set(resolved, scan);
    // Keep cache bounded
    if (repoMapCache.size > 32) {
      const oldestKey = repoMapCache.keys().next().value;
      if (oldestKey) repoMapCache.delete(oldestKey);
    }
  }

  const keywords = extractQueryKeywords(opts.query || '');
  const scored: RepoMapEntry[] = scan.entries.map((e) => {
    let score = 0;
    const lowerPath = e.relPath.toLowerCase();
    const lowerSyms = e.symbols.join(' ').toLowerCase();
    if (lowerPath.startsWith('src/')) score += 2;
    if (e.symbols.length > 0) score += 1;
    for (const kw of keywords) {
      if (lowerPath.includes(kw)) score += 6;
      if (lowerSyms.includes(kw)) score += 4;
    }
    return { relPath: e.relPath, symbols: e.symbols, score };
  });

  scored.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));

  const lines: string[] = [];
  let charCount = 0;
  let truncated = false;
  const included: RepoMapEntry[] = [];

  for (const item of scored) {
    const symHint = item.symbols.length > 0 ? ` — ${item.symbols.slice(0, 6).join(', ')}` : '';
    const line = `  • ${item.relPath}${symHint}`;
    if (charCount + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    charCount += line.length + 1;
    included.push(item);
  }

  const header = `【仓库代码地图 Repo Map (${included.length}/${scan.scannedFiles} 文件${truncated ? ', 已按相关性裁剪' : ''})】`;
  const text = lines.length > 0 ? `${header}\n${lines.join('\n')}` : '';

  return {
    workspaceDir: resolved,
    generatedAt: new Date(now).toISOString(),
    scannedFiles: scan.scannedFiles,
    includedFiles: included.length,
    truncated,
    cached,
    text,
    entries: included,
  };
}
