import { useEffect, useState } from 'react';
import { FolderGit2, Rocket, Terminal, Trash2, Webhook } from 'lucide-react';
import type { DebatePresetId, TriggerKind } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { formatTimeShort } from '@web/utils/markdown';

interface AutopilotRunItem {
  id: string;
  sessionId: string;
  title: string;
  issueNumber: number | null;
  stage: string;
  attestationSha256: string | null;
}

export function ControlPlanePanel() {
  const registeredWorkspaces = useAppStore((s) => s.registeredWorkspaces);
  const triggerRules = useAppStore((s) => s.triggerRules);
  const controlPlaneEvents = useAppStore((s) => s.controlPlaneEvents);
  const config = useAppStore((s) => s.config);
  const refreshState = useAppStore((s) => s.refreshState);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const setView = useAppStore((s) => s.setView);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const [wsName, setWsName] = useState('');
  const [wsRepoDir, setWsRepoDir] = useState(config?.writePolicy.defaultWorkspace || '');
  const [wsVerifyCmd, setWsVerifyCmd] = useState('npm test');
  const [ruleName, setRuleName] = useState('');
  const [ruleWsId, setRuleWsId] = useState('');
  const [ruleKind, setRuleKind] = useState<TriggerKind>('git_hook');
  const [rulePreset, setRulePreset] = useState<DebatePresetId>('code_review');
  const [ruleCooldown, setRuleCooldown] = useState(600);
  const [ruleAutoStart, setRuleAutoStart] = useState(false);
  const [hookPreview, setHookPreview] = useState<{ wsName: string; hookPath: string; script: string } | null>(null);
  const [apIssueRef, setApIssueRef] = useState('');
  const [apTitle, setApTitle] = useState('');
  const [apBody, setApBody] = useState('');
  const [apSkipPlan, setApSkipPlan] = useState(false);
  const [apBusy, setApBusy] = useState(false);
  const [apRuns, setApRuns] = useState<AutopilotRunItem[]>([]);

  const loadAutopilot = async () => {
    try {
      const res = await apiFetch<{ runs: AutopilotRunItem[] }>('/api/autopilot/runs');
      setApRuns(res.runs || []);
    } catch {}
  };
  useEffect(() => { void loadAutopilot(); }, []);

  const launchAutopilot = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((!apTitle.trim() && !apIssueRef.trim()) || apBusy) return;
    setApBusy(true);
    try {
      const res = await apiFetch<{ run: AutopilotRunItem }>('/api/autopilot/issue', {
        method: 'POST',
        body: JSON.stringify({
          issueRef: apIssueRef.trim() || undefined,
          title: apTitle.trim() || undefined,
          body: apBody.trim() || undefined,
          repoDir: wsRepoDir.trim() || undefined,
          skipPlanGate: apSkipPlan,
          autoStart: true,
        }),
      });
      setApIssueRef(''); setApTitle(''); setApBody('');
      pushToast({ level: 'success', message: `Autopilot 已启动：${res.run.title}` });
      await Promise.all([loadAutopilot(), refreshState()]);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '启动 Autopilot 失败' });
    } finally { setApBusy(false); }
  };

  const registerWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wsName.trim() || !wsRepoDir.trim()) return;
    try {
      await apiFetch('/api/control-plane/workspaces', {
        method: 'POST',
        body: JSON.stringify({ name: wsName.trim(), repoDir: wsRepoDir.trim(), defaultVerifyCmd: wsVerifyCmd.trim() || 'npm test', defaultPreset: 'dev_pipeline', defaultIsolation: 'git_worktree' }),
      });
      setWsName(''); await refreshState();
      pushToast({ level: 'success', message: '已注册项目工作区' });
    } catch (err) { pushToast({ level: 'error', message: err instanceof Error ? err.message : '注册失败' }); }
  };

  const createTriggerRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetWsId = ruleWsId || registeredWorkspaces[0]?.id;
    if (!ruleName.trim() || !targetWsId) return pushToast({ level: 'warn', message: '请先注册项目并填写规则名称' });
    try {
      await apiFetch('/api/control-plane/rules', {
        method: 'POST',
        body: JSON.stringify({ name: ruleName.trim(), workspaceId: targetWsId, kind: ruleKind, preset: rulePreset, cooldownSec: ruleCooldown, autoStart: ruleAutoStart }),
      });
      setRuleName(''); await refreshState();
      pushToast({ level: 'success', message: '已创建触发规则' });
    } catch (err) { pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建规则失败' }); }
  };

  const previewOrInstallHook = async (wsId: string, wsTitle: string, apply: boolean) => {
    try {
      const res = await apiFetch<{ hookPath: string; script: string; installed: boolean }>(`/api/control-plane/workspaces/${wsId}/install-hook`, { method: 'POST', body: JSON.stringify({ hookType: 'post-commit', apply }) });
      setHookPreview({ wsName: wsTitle, hookPath: res.hookPath, script: res.script });
      if (res.installed) pushToast({ level: 'success', message: `已安装防递归 Hook 到 ${res.hookPath}` });
    } catch (err) { pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Hook 操作失败' }); }
  };

  return (
    <div className="space-y-5">
      <section data-testid="issue-autopilot-panel" className="space-y-2.5">
        <div className="section-label px-0.5 flex items-center gap-1.5">
          <Rocket className="w-3.5 h-3.5 text-accent-text" /> Issue-to-PR Autopilot（Worktree → Plan Gate → Verify → SHA-256 Draft PR）
        </div>
        <form onSubmit={(e) => void launchAutopilot(e)} className="card p-4 space-y-2">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <input value={apIssueRef} onChange={(e) => setApIssueRef(e.target.value)} placeholder="GitHub Issue #42 或 URL" className="input font-mono text-xs" />
            <input value={apTitle} onChange={(e) => setApTitle(e.target.value)} placeholder="或输入需求单标题" className="input text-xs md:col-span-2" />
          </div>
          <textarea rows={2} value={apBody} onChange={(e) => setApBody(e.target.value)} placeholder="补充验收标准或改动范围（可选）..." className="input text-xs h-auto py-2" />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
              <input type="checkbox" checked={apSkipPlan} onChange={(e) => setApSkipPlan(e.target.checked)} />
              <span>跳过 Plan Gate</span>
            </label>
            <button type="submit" disabled={apBusy || (!apTitle.trim() && !apIssueRef.trim())} className="btn btn-primary btn-sm">
              <Rocket className="w-3.5 h-3.5" /> {apBusy ? '拉起中...' : '启动 Autopilot'}
            </button>
          </div>
        </form>
        {apRuns.slice(0, 6).map((r) => (
          <div key={r.id} className="card px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <span className="chip tone-accent font-mono">{r.stage}</span>
              {r.issueNumber ? <span className="font-mono text-fg-faint">#{r.issueNumber}</span> : null}
              <span className="font-medium text-fg truncate">{r.title}</span>
              {r.attestationSha256 && <span className="chip tone-success font-mono">SHA256:{r.attestationSha256.slice(0, 8)}</span>}
            </div>
            <button type="button" onClick={() => { setActiveSessionId(r.sessionId); setView('chat'); }} className="text-xs font-medium text-accent-text hover:underline cursor-pointer shrink-0">打开会话</button>
          </div>
        ))}
      </section>

      <section className="space-y-2.5">
        <div className="section-label px-0.5">1. 多项目仓库注册表（Workspaces）</div>
        <form onSubmit={(e) => void registerWorkspace(e)} className="card p-4 grid grid-cols-1 md:grid-cols-6 gap-2.5 items-end">
          <label className="space-y-1"><span className="text-xs text-fg-muted">项目名称</span><input value={wsName} onChange={(e) => setWsName(e.target.value)} placeholder="web-dashboard" className="input" /></label>
          <label className="md:col-span-2 space-y-1"><span className="text-xs text-fg-muted">本地 Git 仓库目录</span><input value={wsRepoDir} onChange={(e) => setWsRepoDir(e.target.value)} className="input font-mono text-xs" /></label>
          <label className="md:col-span-2 space-y-1"><span className="text-xs text-fg-muted">默认验证命令</span><input value={wsVerifyCmd} onChange={(e) => setWsVerifyCmd(e.target.value)} className="input font-mono text-xs" /></label>
          <button type="submit" className="btn btn-primary"><FolderGit2 className="w-4 h-4" /> 注册</button>
        </form>
        {registeredWorkspaces.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {registeredWorkspaces.map((ws) => (
              <div key={ws.id} className="card p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <FolderGit2 className="w-4 h-4 text-accent-text shrink-0" />
                    <span className="text-ui font-semibold text-fg truncate">{ws.name}</span>
                    <span className="chip tone-success font-mono">{ws.defaultIsolation}</span>
                  </div>
                  <button type="button" onClick={() => askConfirm({ title: '移除项目', description: `确认移除「${ws.name}」？`, confirmLabel: '移除', danger: true, onConfirm: async () => { await apiFetch(`/api/control-plane/workspaces/${ws.id}`, { method: 'DELETE' }); await refreshState(); } })} aria-label="删除项目" className="btn btn-ghost btn-icon-sm hover:text-danger"><Trash2 className="w-3.5 h-3.5" /></button>
                </div>
                <div className="text-xs font-mono text-fg-muted truncate">{ws.repoDir}</div>
                <div className="flex items-center justify-between gap-2">
                  <code className="chip tone-neutral font-mono">{ws.defaultVerifyCmd}</code>
                  <div className="flex items-center gap-1.5">
                    <button type="button" onClick={() => void previewOrInstallHook(ws.id, ws.name, false)} className="btn btn-secondary btn-sm"><Terminal className="w-3 h-3" /> 预览 Hook</button>
                    <button type="button" onClick={() => askConfirm({ title: '安装 post-commit Hook', description: `向 ${ws.repoDir} 写入防递归 Hook？`, confirmLabel: '安装', onConfirm: () => previewOrInstallHook(ws.id, ws.name, true) })} className="btn btn-primary btn-sm">安装</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        {hookPreview && (
          <div className="card p-3.5 space-y-2">
            <div className="flex items-center justify-between"><span className="text-xs font-semibold text-fg">Hook 预览 · {hookPreview.wsName} ({hookPreview.hookPath})</span><button type="button" onClick={() => setHookPreview(null)} className="btn btn-ghost btn-sm">收起</button></div>
            <pre className="max-h-44 overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-2xs text-fg-2">{hookPreview.script}</pre>
          </div>
        )}
      </section>

      <section className="space-y-2.5">
        <div className="section-label px-0.5">2. 事件驱动触发规则（Cron / Git Hook / Webhook）</div>
        <form onSubmit={(e) => void createTriggerRule(e)} className="card p-4 grid grid-cols-1 md:grid-cols-6 gap-2.5 items-end">
          <label className="space-y-1"><span className="text-xs text-fg-muted">规则名称</span><input value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder="提交后异步审查" className="input" /></label>
          <label className="space-y-1"><span className="text-xs text-fg-muted">目标项目</span><select value={ruleWsId || registeredWorkspaces[0]?.id || ''} onChange={(e) => setRuleWsId(e.target.value)} className="select w-full">{registeredWorkspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <label className="space-y-1"><span className="text-xs text-fg-muted">触发类型</span><select value={ruleKind} onChange={(e) => setRuleKind(e.target.value as TriggerKind)} className="select w-full"><option value="git_hook">Git Hook</option><option value="cron_verify">巡检失败</option><option value="webhook">CI Webhook</option></select></label>
          <label className="space-y-1"><span className="text-xs text-fg-muted">协作阵型</span><select value={rulePreset} onChange={(e) => setRulePreset(e.target.value as DebatePresetId)} className="select w-full"><option value="code_review">代码审查</option><option value="dev_pipeline">研发流水线</option><option value="balanced">均衡协作</option></select></label>
          <label className="space-y-1"><span className="text-xs text-fg-muted">冷却 (秒)</span><input type="number" min={60} max={86400} value={ruleCooldown} onChange={(e) => setRuleCooldown(Number(e.target.value) || 600)} className="input font-mono tabular-nums" /></label>
          <button type="submit" disabled={registeredWorkspaces.length === 0} className="btn btn-primary"><Webhook className="w-4 h-4" /> 添加</button>
          <label className="md:col-span-6 flex items-center gap-2 text-xs text-fg-2 cursor-pointer"><input type="checkbox" checked={ruleAutoStart} onChange={(e) => setRuleAutoStart(e.target.checked)} /><span>事件命中后立即自动启动 Worktree 隔离会话（受并发与预算硬熔断约束）</span></label>
        </form>
        {triggerRules.map((r) => (
          <div key={r.id} className="card p-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <span className="text-ui font-semibold text-fg">{r.name}</span>
              <span className="chip tone-accent font-mono">{r.kind}</span>
              <span className="chip tone-neutral font-mono tabular-nums">冷却 {r.cooldownSec}s · 已触发 {r.triggerCount} 次</span>
            </div>
            <button type="button" onClick={async () => { await apiFetch(`/api/control-plane/rules/${r.id}`, { method: 'DELETE' }); await refreshState(); }} aria-label="删除规则" className="btn btn-ghost btn-icon-sm hover:text-danger"><Trash2 className="w-3.5 h-3.5" /></button>
          </div>
        ))}
      </section>

      <section className="space-y-2">
        <div className="section-label px-0.5">3. 入站事件审计流 ({controlPlaneEvents.length})</div>
        {controlPlaneEvents.length === 0 ? (
          <div className="card p-5 text-center text-xs text-fg-muted">暂无入站事件</div>
        ) : (
          <div className="card divide-y divide-line overflow-hidden">
            {controlPlaneEvents.slice(0, 20).map((ev) => (
              <div key={ev.id} className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`chip font-mono ${ev.status === 'triggered' ? 'tone-success' : ev.status === 'failed' ? 'tone-danger' : 'tone-warning'}`}>{ev.status}</span>
                  <span className="chip tone-neutral font-mono">{ev.kind}</span>
                  <span className="text-fg-2 truncate">{ev.summary}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {ev.sessionId && <button type="button" onClick={() => { setActiveSessionId(ev.sessionId!); setView('chat'); }} className="text-xs font-medium text-accent-text hover:underline cursor-pointer">打开</button>}
                  <span className="font-mono text-fg-faint tabular-nums">{formatTimeShort(ev.createdAt)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
