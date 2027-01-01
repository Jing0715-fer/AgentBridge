import type { AgentBridgeStore } from '../storage/db.js';

export interface ReplayStep {
  id: string;
  at: string;
  kind: 'message' | 'verification' | 'visual_verify' | 'delivery';
  round: number | null;
  actor: string;
  status: 'info' | 'pass' | 'fail';
  title: string;
  detail: string;
  meta?: Record<string, unknown>;
}

export interface SessionReplayReport {
  sessionId: string;
  title: string;
  goal: string;
  status: string;
  debatePreset: string;
  workspaceDir: string;
  summary: {
    totalSteps: number;
    rounds: number;
    verifyPass: number;
    verifyFail: number;
    visualPass: number;
    visualFail: number;
    deliveries: number;
    totalTokens: number;
    totalDurationMs: number;
  };
  steps: ReplayStep[];
  generatedAt: string;
}

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildSessionReplay(store: AgentBridgeStore, sessionId: string): SessionReplayReport | null {
  const sess = store.getSession(sessionId);
  if (!sess) return null;

  const messages = store.listMessages({ sessionId, limit: 400 });
  const verifications = store.listVerificationRuns(sessionId, 100);
  const visualRuns = store.listVisualVerifyRuns(sessionId, 50);
  const deliveries = store.listDeliveryRecords({ sessionId, limit: 50 });
  const turns = store.listTurnTelemetry({ sessionId, limit: 500 });

  const steps: ReplayStep[] = [];

  for (const m of messages) {
    steps.push({
      id: m.id,
      at: m.createdAt,
      kind: 'message',
      round: typeof m.roundNumber === 'number' ? m.roundNumber : null,
      actor: m.senderId,
      status: 'info',
      title: `${m.senderId}${m.roundNumber ? ` · Round ${m.roundNumber}` : ''}`,
      detail: m.content.slice(0, 600),
    });
  }

  for (const v of verifications) {
    steps.push({
      id: v.id,
      at: v.at,
      kind: 'verification',
      round: null,
      actor: 'verify-gate',
      status: v.ok ? 'pass' : 'fail',
      title: `Verify ${v.ok ? 'PASS' : 'FAIL'} · ${v.command}`,
      detail: (v.stderr || v.stdout || '').slice(0, 500),
      meta: { exitCode: v.exitCode, durationMs: v.durationMs },
    });
  }

  for (const vr of visualRuns) {
    steps.push({
      id: vr.id,
      at: vr.at,
      kind: 'visual_verify',
      round: null,
      actor: 'visual-verify',
      status: vr.ok ? 'pass' : 'fail',
      title: `Visual ${vr.ok ? 'PASS' : 'FAIL'} · ${vr.url}`,
      detail: vr.summary.slice(0, 500),
      meta: {
        diffRatio: vr.diffRatio ?? null,
        overflowPx: vr.horizontalOverflowPx,
        consoleErrors: vr.consoleErrors.length,
      },
    });
  }

  for (const d of deliveries) {
    steps.push({
      id: d.id,
      at: d.createdAt,
      kind: 'delivery',
      round: null,
      actor: 'delivery',
      status: d.verified ? 'pass' : 'info',
      title: `Delivery (${d.kind}) · ${d.branchName}`,
      detail: `${d.title} (${d.commitHash || 'no-commit'})`,
      meta: { files: d.files.length, verified: d.verified },
    });
  }

  steps.sort((a, b) => a.at.localeCompare(b.at));

  const totalTokens = turns.reduce((acc, t) => acc + t.estInputTokens + t.estOutputTokens, 0);
  const totalDurationMs = turns.reduce((acc, t) => acc + t.durationMs, 0);

  return {
    sessionId: sess.id,
    title: sess.title,
    goal: sess.goal,
    status: sess.status,
    debatePreset: sess.debatePreset,
    workspaceDir: sess.workspaceDir,
    summary: {
      totalSteps: steps.length,
      rounds: sess.currentRound,
      verifyPass: verifications.filter((v) => v.ok).length,
      verifyFail: verifications.filter((v) => !v.ok).length,
      visualPass: visualRuns.filter((v) => v.ok).length,
      visualFail: visualRuns.filter((v) => !v.ok).length,
      deliveries: deliveries.length,
      totalTokens,
      totalDurationMs,
    },
    steps,
    generatedAt: new Date().toISOString(),
  };
}

export function renderReplayHtml(report: SessionReplayReport): string {
  const stepCards = report.steps
    .map((step, idx) => {
      const badgeColor =
        step.status === 'pass' ? '#10b981' : step.status === 'fail' ? '#ef4444' : '#38bdf8';
      return `<article class="step" data-idx="${idx}">
  <header class="step-head">
    <span class="badge" style="border-color:${badgeColor};color:${badgeColor}">${escapeHtml(step.kind.toUpperCase())}</span>
    <strong>${escapeHtml(step.title)}</strong>
    <time>${escapeHtml(step.at)}</time>
  </header>
  <pre class="detail">${escapeHtml(step.detail || '(无输出)')}</pre>
</article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AgentBridge Replay · ${escapeHtml(report.title)}</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0b1020; color: #e2e8f0; padding: 24px; }
  .wrap { max-width: 960px; margin: 0 auto; }
  .card { background: #111827; border: 1px solid #1f2937; border-radius: 12px; padding: 18px; margin-bottom: 16px; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin-top: 12px; }
  .kpi { background: #0f172a; border: 1px solid #1e293b; border-radius: 8px; padding: 10px; }
  .kpi small { display: block; color: #94a3b8; font-size: 11px; }
  .kpi strong { font-size: 16px; font-family: ui-monospace, monospace; }
  .scrubber { display: flex; align-items: center; gap: 12px; margin: 16px 0; }
  .scrubber input { flex: 1; }
  .step { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 14px; margin-bottom: 10px; }
  .step-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 13px; }
  .step-head time { margin-left: auto; color: #94a3b8; font-family: ui-monospace, monospace; font-size: 11px; }
  .badge { border: 1px solid #38bdf8; border-radius: 999px; padding: 2px 8px; font-size: 10px; font-weight: 600; }
  .detail { margin: 10px 0 0; white-space: pre-wrap; word-break: break-word; font-size: 12px; color: #cbd5e1; background: #0f172a; padding: 10px; border-radius: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <section class="card">
    <h1>${escapeHtml(report.title)}</h1>
    <div style="color:#94a3b8;font-size:13px">${escapeHtml(report.goal)}</div>
    <div class="kpis">
      <div class="kpi"><small>状态 / 阵型</small><strong>${escapeHtml(report.status)} · ${escapeHtml(report.debatePreset)}</strong></div>
      <div class="kpi"><small>轮次 / 事件数</small><strong>${report.summary.rounds} / ${report.summary.totalSteps}</strong></div>
      <div class="kpi"><small>Verify PASS / FAIL</small><strong>${report.summary.verifyPass} / ${report.summary.verifyFail}</strong></div>
      <div class="kpi"><small>Visual PASS / FAIL</small><strong>${report.summary.visualPass} / ${report.summary.visualFail}</strong></div>
      <div class="kpi"><small>累计 Token</small><strong>${report.summary.totalTokens.toLocaleString()}</strong></div>
    </div>
  </section>
  <div class="scrubber">
    <label for="timeline">时间轴进度：</label>
    <input id="timeline" type="range" min="1" max="${Math.max(1, report.steps.length)}" value="${Math.max(1, report.steps.length)}" />
    <span id="counter" style="font-family:ui-monospace,monospace;font-size:12px">${report.steps.length}/${report.steps.length}</span>
  </div>
  <main id="steps">${stepCards || '<div class="card">暂无时间轴事件</div>'}</main>
</div>
<script>
const slider = document.getElementById('timeline');
const counter = document.getElementById('counter');
const nodes = Array.from(document.querySelectorAll('.step'));
if (slider && nodes.length > 0) {
  slider.addEventListener('input', () => {
    const n = Number(slider.value);
    counter.textContent = n + '/' + nodes.length;
    nodes.forEach((el, idx) => { el.style.display = idx < n ? '' : 'none'; });
  });
}
</script>
</body>
</html>`;
}
