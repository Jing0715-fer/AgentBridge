export type IdeScheme = 'vscode' | 'cursor' | 'windsurf' | 'jetbrains';

const IDE_PREF_KEY = 'ab_ide_scheme_v46';

export function getPreferredIdeScheme(): IdeScheme {
  try {
    const raw = localStorage.getItem(IDE_PREF_KEY);
    if (raw === 'vscode' || raw === 'cursor' || raw === 'windsurf' || raw === 'jetbrains') {
      return raw;
    }
  } catch {}
  return 'vscode';
}

export function setPreferredIdeScheme(scheme: IdeScheme): void {
  try {
    localStorage.setItem(IDE_PREF_KEY, scheme);
  } catch {}
}

/**
 * Builds a safe local IDE deep-link URI for a workspace file and optional 1-based line number.
 */
export function buildIdeDeepLink(absFilePath: string, line = 1, scheme: IdeScheme = getPreferredIdeScheme()): string {
  const normalized = String(absFilePath || '').replace(/\\/g, '/');
  const safeLine = Math.max(1, Math.trunc(line || 1));
  const encodedPath = normalized
    .split('/')
    .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');

  if (scheme === 'jetbrains') {
    return `jetbrains://idea/navigate/reference?path=${encodeURIComponent(normalized)}&line=${safeLine}`;
  }
  const prefix = normalized.startsWith('/') ? '' : '/';
  return `${scheme}://file${prefix}${encodedPath}:${safeLine}`;
}
