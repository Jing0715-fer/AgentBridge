import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VisualVerifyConfigSchema,
  type VisualVerifyConfig,
  type VisualVerifyRun,
} from '../../shared/schemas.js';
import { runProcess } from '../runners/process-runner.js';
import { nowIso, uid } from '../utils/ids.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const VISUAL_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'visual-verify.py');

export interface VisualVerifyProbeResult {
  screenshotPath: string | null;
  diffPath?: string | null;
  diffRatio?: number | null;
  diffPixels?: number | null;
  consoleErrors: string[];
  pageErrors: string[];
  missingSelectors: string[];
  horizontalOverflowPx: number;
  title?: string;
}

export interface RunVisualVerifyOptions {
  sessionId: string;
  dataDir: string;
  config: Partial<VisualVerifyConfig> & { url: string };
  baselineRunId?: string | null;
  baselinePath?: string | null;
  signal?: AbortSignal;
  /** Optional probe override for deterministic tests without spawning Chromium. */
  probeOverride?: (opts: {
    url: string;
    width: number;
    height: number;
    outPath: string;
    assertSelectors: string[];
  }) => Promise<VisualVerifyProbeResult>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Built-in fine-grained DOM selector presets for AgentBridge `/mobile` console.
 * Automatically applied when a Visual Verify run targets `/mobile` without explicit assertSelectors.
 */
export const MOBILE_VISUAL_VERIFY_SELECTORS = {
  shell: [
    '[data-testid="mobile-console"]',
    '[data-testid="mobile-header"]',
    '[data-testid="mobile-sse-dot"]',
    '[data-testid="mobile-theme-toggle"]',
    '[data-testid="mobile-switch-desktop"]',
    '[data-testid="mobile-tablist"]',
    '[data-testid="mobile-tab-writes"]',
    '[data-testid="mobile-tab-deliveries"]',
    '[data-testid="mobile-tab-digests"]',
    '[data-testid="mobile-main"]',
  ],
  emptyWrites: ['[data-testid="mobile-writes-empty"]'],
  populatedWrites: [
    '[data-testid="mobile-write-card"]',
    '[data-testid="mobile-write-approve"]',
    '[data-testid="mobile-write-reject"]',
  ],
  populatedDigests: ['[data-testid="mobile-digest-card"]'],
} as const;

export function resolveDefaultAssertSelectors(url: string, configured?: string[]): string[] {
  const explicit = (configured || []).map((s) => s.trim()).filter(Boolean);
  if (explicit.length > 0) return explicit;
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '') || '/';
    if (pathname === '/mobile') {
      return [...MOBILE_VISUAL_VERIFY_SELECTORS.shell];
    }
  } catch {
    // URL validation happens separately
  }
  return [];
}

export function validateVisualVerifyUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'Visual Verify URL 不能为空' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `无效的 Visual Verify URL: ${trimmed}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `仅支持 http/https 协议，收到: ${parsed.protocol}` };
  }
  const allowRemote = ['true', '1', 'yes'].includes(
    String(process.env.AGENT_BRIDGE_VISUAL_VERIFY_ALLOW_REMOTE || '').toLowerCase()
  );
  if (!allowRemote && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return {
      ok: false,
      error: `安全边界拦截：Visual Verify 默认仅允许本机回环地址 (localhost/127.0.0.1)，拒绝访问 ${parsed.hostname}`,
    };
  }
  return { ok: true, url: parsed.toString() };
}

export function resolvePlaywrightPythonBin(explicit?: string): string {
  const candidates = [
    explicit?.trim(),
    process.env.AGENT_BRIDGE_PLAYWRIGHT_PYTHON?.trim(),
    path.resolve(REPO_ROOT, '.venv', 'Scripts', 'python.exe'),
    path.resolve(REPO_ROOT, '.venv', 'bin', 'python'),
    path.resolve(REPO_ROOT, '..', 'gemini-pc-agent', '.venv', 'Scripts', 'python.exe'),
  ].filter((p): p is string => Boolean(p));

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

export function buildVisualVerifyMultimodalFeedback(run: VisualVerifyRun): string {
  const status = run.ok ? '✅ VISUAL PASS' : '❌ VISUAL FAIL';
  const screenshotUrl = run.screenshotPath
    ? `/api/sessions/${run.sessionId}/visual-verify/${run.id}/screenshot`
    : '(无截图)';
  const lines = [
    `[Visual Verify 视觉门禁 · ${status}]`,
    `- 目标页面: ${run.url} (${run.viewport.width}x${run.viewport.height}, ${run.durationMs}ms)`,
    `- 截图产物: ${screenshotUrl}`,
    `- 控制台报错: ${run.consoleErrors.length} | 未捕获异常: ${run.pageErrors.length} | 缺失选择器: ${run.missingSelectors.length} | 横向溢出: ${run.horizontalOverflowPx}px`,
  ];
  if (typeof run.diffRatio === 'number') {
    const pct = (run.diffRatio * 100).toFixed(2);
    const diffUrl = run.diffPath ? ` · 差异图: /api/sessions/${run.sessionId}/visual-verify/${run.id}/diff` : '';
    lines.push(`- 黄金基线像素差异: ${pct}% (${run.diffPixels ?? 0} px)${diffUrl}`);
  }
  if (run.consoleErrors.length > 0) {
    lines.push(`- Console Errors: ${run.consoleErrors.slice(0, 4).join(' | ')}`);
  }
  if (run.pageErrors.length > 0) {
    lines.push(`- Page Errors: ${run.pageErrors.slice(0, 4).join(' | ')}`);
  }
  if (run.missingSelectors.length > 0) {
    lines.push(`- Missing Selectors: ${run.missingSelectors.join(', ')}`);
  }
  if (run.reviewerPrompt) {
    lines.push(`- 多模态验收提示: ${run.reviewerPrompt}`);
  }
  return lines.join('\n');
}

export async function runVisualVerifyGate(opts: RunVisualVerifyOptions): Promise<VisualVerifyRun> {
  const parsedCfg = VisualVerifyConfigSchema.parse({
    enabled: true,
    ...opts.config,
  });

  const urlCheck = validateVisualVerifyUrl(parsedCfg.url);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.error);
  }

  const runId = uid('vver');
  const artifactsDir = path.join(opts.dataDir, 'visual-artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  const screenshotFile = path.join(artifactsDir, `${runId}.png`);
  const diffFile = path.join(artifactsDir, `${runId}-diff.png`);
  const useBaseline =
    parsedCfg.compareBaseline !== false && Boolean(opts.baselinePath && fs.existsSync(opts.baselinePath));
  const startedAt = Date.now();

  const effectiveSelectors = resolveDefaultAssertSelectors(urlCheck.url, parsedCfg.assertSelectors);

  let probe: VisualVerifyProbeResult;
  if (opts.probeOverride) {
    probe = await opts.probeOverride({
      url: urlCheck.url,
      width: parsedCfg.viewportWidth,
      height: parsedCfg.viewportHeight,
      outPath: screenshotFile,
      assertSelectors: effectiveSelectors,
    });
  } else {
    const pyBin = resolvePlaywrightPythonBin(parsedCfg.pythonBin);
    const args = [
      VISUAL_SCRIPT_PATH,
      '--url',
      urlCheck.url,
      '--width',
      String(parsedCfg.viewportWidth),
      '--height',
      String(parsedCfg.viewportHeight),
      '--out',
      screenshotFile,
      '--selectors-json',
      JSON.stringify(effectiveSelectors),
      '--masks-json',
      JSON.stringify(parsedCfg.maskSelectors || []),
      '--wait-ms',
      String(parsedCfg.waitAfterLoadMs),
      '--timeout-ms',
      String(parsedCfg.timeoutMs),
    ];
    if (useBaseline && opts.baselinePath) {
      args.push('--baseline', opts.baselinePath, '--diff-out', diffFile);
    }
    const proc = await runProcess({
      command: pyBin,
      args,
      cwd: REPO_ROOT,
      timeoutMs: parsedCfg.timeoutMs + 10_000,
      maxOutputBytes: 128 * 1024,
      signal: opts.signal,
      rawExecutable: true,
    });

    const rawOut = (proc.stdout || '').trim();
    let parsedJson: Record<string, unknown> | null = null;
    try {
      const lastLine = rawOut.split(/\r?\n/).filter(Boolean).pop() || '';
      parsedJson = lastLine ? (JSON.parse(lastLine) as Record<string, unknown>) : null;
    } catch {
      parsedJson = null;
    }

    if (!proc.ok || !parsedJson || typeof parsedJson.error === 'string') {
      const errDetail =
        (parsedJson && typeof parsedJson.error === 'string' ? parsedJson.error : '') ||
        proc.stderr.trim() ||
        rawOut ||
        `exitCode=${proc.exitCode}`;
      throw new Error(`Visual Verify 执行失败: ${errDetail.slice(0, 400)}`);
    }

    probe = {
      screenshotPath:
        typeof parsedJson.screenshotPath === 'string' && fs.existsSync(parsedJson.screenshotPath)
          ? parsedJson.screenshotPath
          : null,
      diffPath:
        typeof parsedJson.diffPath === 'string' && fs.existsSync(parsedJson.diffPath)
          ? parsedJson.diffPath
          : null,
      diffRatio: typeof parsedJson.diffRatio === 'number' ? parsedJson.diffRatio : null,
      diffPixels: typeof parsedJson.diffPixels === 'number' ? parsedJson.diffPixels : null,
      consoleErrors: Array.isArray(parsedJson.consoleErrors) ? parsedJson.consoleErrors.map(String) : [],
      pageErrors: Array.isArray(parsedJson.pageErrors) ? parsedJson.pageErrors.map(String) : [],
      missingSelectors: Array.isArray(parsedJson.missingSelectors) ? parsedJson.missingSelectors.map(String) : [],
      horizontalOverflowPx: Number(parsedJson.horizontalOverflowPx || 0),
      title: typeof parsedJson.title === 'string' ? parsedJson.title : '',
    };
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  const failedReasons: string[] = [];
  if (parsedCfg.forbidConsoleErrors && probe.consoleErrors.length > 0) {
    failedReasons.push(`${probe.consoleErrors.length} 条 console.error`);
  }
  if (parsedCfg.forbidConsoleErrors && probe.pageErrors.length > 0) {
    failedReasons.push(`${probe.pageErrors.length} 条未捕获 pageerror`);
  }
  if (probe.missingSelectors.length > 0) {
    failedReasons.push(`缺失关键选择器: ${probe.missingSelectors.join(', ')}`);
  }
  if (parsedCfg.forbidHorizontalOverflow && probe.horizontalOverflowPx > 4) {
    failedReasons.push(`横向溢出 ${probe.horizontalOverflowPx}px`);
  }
  if (
    typeof probe.diffRatio === 'number' &&
    typeof parsedCfg.diffThreshold === 'number' &&
    probe.diffRatio > parsedCfg.diffThreshold
  ) {
    failedReasons.push(
      `视觉基线差异 ${(probe.diffRatio * 100).toFixed(2)}% 超过阈值 ${(parsedCfg.diffThreshold * 100).toFixed(2)}%`
    );
  }

  const ok = failedReasons.length === 0;
  const diffLabel =
    typeof probe.diffRatio === 'number' ? `, 基线差异 ${(probe.diffRatio * 100).toFixed(2)}%` : '';
  const summary = ok
    ? `视觉门禁通过 (${parsedCfg.viewportWidth}x${parsedCfg.viewportHeight}, 0 报错, 0 溢出${diffLabel})`
    : `视觉门禁未通过：${failedReasons.join('；')}`;

  const reviewerPrompt = ok
    ? `请结合截图 /api/sessions/${opts.sessionId}/visual-verify/${runId}/screenshot 复核页面视觉层级与文案完整性，无异常即可签发 [CONSENSUS]。`
    : `请结合截图 /api/sessions/${opts.sessionId}/visual-verify/${runId}/screenshot 定位并修复以下视觉/交互回归：${failedReasons.join('；')}。`;

  return {
    id: runId,
    sessionId: opts.sessionId,
    url: urlCheck.url,
    viewport: { width: parsedCfg.viewportWidth, height: parsedCfg.viewportHeight },
    ok,
    durationMs,
    screenshotPath: probe.screenshotPath,
    baselineRunId: useBaseline ? opts.baselineRunId ?? null : null,
    diffPath: probe.diffPath ?? null,
    diffRatio: typeof probe.diffRatio === 'number' ? probe.diffRatio : null,
    diffPixels: typeof probe.diffPixels === 'number' ? probe.diffPixels : null,
    consoleErrors: probe.consoleErrors,
    pageErrors: probe.pageErrors,
    missingSelectors: probe.missingSelectors,
    horizontalOverflowPx: probe.horizontalOverflowPx,
    summary,
    reviewerPrompt,
    at: nowIso(),
  };
}
