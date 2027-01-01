import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROTECTED_SYSTEM_PREFIXES_WIN = [
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
  'c:\\system volume information',
  'c:\\$recycle.bin',
];

const PROTECTED_SYSTEM_PREFIXES_POSIX = ['/etc', '/usr', '/bin', '/sbin', '/boot', '/sys', '/proc', '/dev', '/root'];

const SENSITIVE_HOME_SEGMENTS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  path.join('.codex', 'auth.json'),
  path.join('.config', 'gh'),
  path.join('AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
];

const IMAGE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024;

export function hasSuspiciousWindowsPrefix(rawPath: string): boolean {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return true;
  if (/^\\\\[?.]\\/.test(trimmed)) return true; // Extended-length or device namespace (\\?\, \\.\)
  if (/^\\\\[^\\]/.test(trimmed)) return true; // UNC network / admin share (\\server\c$)
  if (/[\0\r\n]/.test(trimmed)) return true;
  return false;
}

/**
 * Resolves symlinks/NTFS junctions even when the final leaf file does not exist yet
 * by walking up to the nearest existing ancestor and calling fs.realpathSync on it.
 */
export function resolveCanonicalPath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  const tailSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tailSegments.length > 0 ? path.join(real, ...tailSegments.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tailSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizeForCompare(p: string): string {
  const norm = path.normalize(p);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  if (!targetPath || !baseDir) return false;
  if (hasSuspiciousWindowsPrefix(targetPath) || hasSuspiciousWindowsPrefix(baseDir)) return false;

  const realTarget = normalizeForCompare(resolveCanonicalPath(targetPath));
  const realBase = normalizeForCompare(resolveCanonicalPath(baseDir));
  const baseWithSep = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
  return realTarget === realBase || realTarget.startsWith(baseWithSep);
}

export function isPathInAllowedDirs(targetPath: string, allowedDirs: string[]): boolean {
  if (!Array.isArray(allowedDirs) || allowedDirs.length === 0) return false;
  return allowedDirs.some((dir) => Boolean(dir?.trim()) && isPathInsideDir(targetPath, dir.trim()));
}

export function isProtectedSystemOrSecretPath(targetPath: string): boolean {
  if (hasSuspiciousWindowsPrefix(targetPath)) return true;
  const canonical = resolveCanonicalPath(targetPath);
  const cmp = normalizeForCompare(canonical);

  const systemList = process.platform === 'win32' ? PROTECTED_SYSTEM_PREFIXES_WIN : PROTECTED_SYSTEM_PREFIXES_POSIX;
  for (const prefix of systemList) {
    const normPrefix = normalizeForCompare(prefix);
    const withSep = normPrefix.endsWith(path.sep) ? normPrefix : `${normPrefix}${path.sep}`;
    if (cmp === normPrefix || cmp.startsWith(withSep)) {
      return true;
    }
  }

  const home = os.homedir();
  for (const seg of SENSITIVE_HOME_SEGMENTS) {
    const sensitiveFull = path.join(home, seg);
    if (isPathInsideDir(canonical, sensitiveFull)) {
      return true;
    }
  }

  return false;
}

export function assertValidAbsolutePath(rawPath: string, label = 'targetPath'): string {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) throw new Error(`${label} 不能为空`);
  if (hasSuspiciousWindowsPrefix(trimmed)) {
    throw new Error(`${label} 包含非法 UNC 或设备前缀，已拒绝`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`${label} 必须是本地绝对路径`);
  }
  return resolveCanonicalPath(trimmed);
}

export function validateLocalImageRead(
  rawPath: string,
  allowedDirs: string[]
): { ok: true; canonicalPath: string; mime: string; size: number } | { ok: false; status: number; error: string } {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed || !path.isAbsolute(trimmed) || hasSuspiciousWindowsPrefix(trimmed)) {
    return { ok: false, status: 400, error: '无效的本地图片路径' };
  }
  const canonical = resolveCanonicalPath(trimmed);
  if (isProtectedSystemOrSecretPath(canonical)) {
    return { ok: false, status: 403, error: '禁止读取系统或敏感目录文件' };
  }
  const ext = path.extname(canonical).toLowerCase();
  const mime = IMAGE_MIME_MAP[ext];
  if (!mime) {
    return { ok: false, status: 403, error: '仅允许读取图片文件 (.png/.jpg/.jpeg/.webp/.gif)' };
  }
  // Allow files in allowedDirs, system tmp dir (for generated images), or gemini-web-mcp data dir
  const extraSafeDirs = [os.tmpdir(), path.resolve(process.cwd(), '..', 'gemini-web-mcp', 'data')];
  const allDirs = [...allowedDirs, ...extraSafeDirs].filter(Boolean);
  if (allDirs.length > 0 && !isPathInAllowedDirs(canonical, allDirs)) {
    return { ok: false, status: 403, error: '图片路径不在允许的工作区或临时目录范围内' };
  }
  if (!fs.existsSync(canonical)) {
    return { ok: false, status: 404, error: '图片文件不存在' };
  }
  const stat = fs.statSync(canonical);
  if (!stat.isFile()) {
    return { ok: false, status: 403, error: '目标不是普通文件' };
  }
  if (stat.size > MAX_LOCAL_IMAGE_BYTES) {
    return { ok: false, status: 413, error: `图片超过最大限制 (${Math.round(MAX_LOCAL_IMAGE_BYTES / 1024 / 1024)}MB)` };
  }
  return { ok: true, canonicalPath: canonical, mime, size: stat.size };
}

export function resolveStaticAsset(rootDir: string, requestPath: string): string | null {
  const cleanRel = decodeURIComponent(requestPath.split('?')[0] || '/').replace(/^\/+/, '');
  const target = path.resolve(rootDir, cleanRel || 'index.html');
  const rootCanonical = normalizeForCompare(path.resolve(rootDir));
  const targetNorm = normalizeForCompare(target);
  const rootWithSep = rootCanonical.endsWith(path.sep) ? rootCanonical : `${rootCanonical}${path.sep}`;
  if (targetNorm !== rootCanonical && !targetNorm.startsWith(rootWithSep)) {
    return null;
  }
  return target;
}
