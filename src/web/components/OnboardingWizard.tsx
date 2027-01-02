import React, { useState } from 'react';
import { Rocket, CheckCircle2, ShieldCheck, ArrowRight, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAppStore } from '../store/useAppStore';

interface DemoResult {
  sessionId: string;
  workspaceDir: string;
  writeProposalId: string;
  steps: Array<{ step: number; title: string; status: 'done' | 'ready' }>;
}

const DISMISS_KEY = 'ab_onboarding_dismissed_v46';

export const OnboardingWizard: React.FC = () => {
  const { setActiveSessionId, setView, refreshState, pushToast } = useAppStore();
  const [dismissed, setDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [loading, setLoading] = useState(false);
  const [demo, setDemo] = useState<DemoResult | null>(null);

  if (dismissed) return null;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch {}
  };

  const launchDemo = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<DemoResult>('/api/ops/onboarding/demo', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setDemo(res);
      await refreshState();
      setActiveSessionId(res.sessionId);
      pushToast({ level: 'success', message: '零配置演示沙箱已就绪，可前往审批中心体验写盘放行' });
    } catch (err) {
      pushToast({ level: 'error', message: `演示沙箱启动失败: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      data-testid="onboarding-wizard"
      className="mx-auto my-4 max-w-2xl rounded-xl border border-indigo-500/30 bg-slate-900/80 p-5 text-slate-100 shadow-lg"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-300">
            <Rocket className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-white">5 分钟零配置沙箱引导（v4.6）</h3>
            <p className="text-xs text-slate-400">无需配置任何 API Key，一键体验 Plan Gate → Diff 审阅 → 审批放行全链路。</p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDismiss}
          title="关闭引导"
          className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        {[
          { n: 1, title: '启动本地沙箱', desc: '自动创建临时仓库与多智能体演示会话' },
          { n: 2, title: '审批 Diff 提议', desc: '在统一审批中心查看改动并一键放行' },
          { n: 3, title: '核验治理存证', desc: '查看 SHA-256 存证、Doctor 与审计链' },
        ].map((item) => {
          const done = Boolean(demo && item.n === 1);
          return (
            <div key={item.n} className="rounded-lg border border-slate-700/60 bg-slate-950/60 p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-indigo-300">
                {done ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                <span>步骤 {item.n} · {item.title}</span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-400">{item.desc}</p>
            </div>
          );
        })}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={loading}
          onClick={launchDemo}
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          <Rocket className="h-3.5 w-3.5" />
          {loading ? '正在初始化沙箱...' : '一键启动零配置演示'}
        </button>
        {demo && (
          <button
            type="button"
            onClick={() => setView('writes')}
            className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25"
          >
            前往审批中心放行 Diff
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
};
