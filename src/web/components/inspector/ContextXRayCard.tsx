import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Layers, Minimize2, RefreshCw } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

interface BreakdownItem {
  section: string;
  label: string;
  chars: number;
  estimatedTokens: number;
}

interface ContextXRayPayload {
  sessionId: string;
  mode: string;
  contextChars: number;
  estimatedTokens: number;
  estimatedFullChars: number;
  savingPct: number;
  breakdown: BreakdownItem[];
  latestCompaction: {
    id: string;
    mode: string;
    messageCount: number;
    originalChars: number;
    compactedChars: number;
    summaryMarkdown: string;
    createdAt: string;
  } | null;
}

const SECTION_COLORS: Record<string, string> = {
  brief_pins: 'bg-accent',
  compaction: 'bg-success',
  ledger: 'bg-info',
  pitfalls: 'bg-warning',
  skills: 'bg-accent/70',
  repo_map: 'bg-info/70',
  git_diff: 'bg-warning/75',
  history: 'bg-fg-faint',
};

export function ContextXRayCard({ sessionId }: { sessionId: string }) {
  const pushToast = useAppStore((s) => s.pushToast);
  const [data, setData] = useState<ContextXRayPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [showSnap, setShowSnap] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<ContextXRayPayload>(`/api/sessions/${sessionId}/context-xray`);
      setData(res);
    } catch {
      // ignore transient error
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const triggerCompact = async (useModelPool: boolean) => {
    if (compacting) return;
    setCompacting(true);
    try {
      const res = await apiFetch<{ savedPct: number; snapshot: { mode: string } }>(
        `/api/sessions/${sessionId}/compact`,
        { method: 'POST', body: JSON.stringify({ useModelPool }) }
      );
      pushToast({
        level: 'success',
        message: `上下文压缩完成（${res.snapshot.mode}，节省 ${res.savedPct}%）`,
      });
      await load();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '上下文压缩失败' });
    } finally {
      setCompacting(false);
    }
  };

  const totalChars = Math.max(1, data?.breakdown.reduce((a, b) => a + b.chars, 0) || data?.contextChars || 1);

  return (
    <div data-testid="context-xray-card" className="card p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-fg min-w-0">
          <Layers className="w-3.5 h-3.5 text-accent-text shrink-0" />
          <span className="truncate">Context X-Ray 上下文透视</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={compacting}
            onClick={() => void triggerCompact(false)}
            title="立即执行确定性滚动压缩（零费用）"
            className="btn btn-secondary btn-sm h-6 px-2 text-2xs"
          >
            <Minimize2 className="w-3 h-3" /> {compacting ? '压缩中' : '压缩'}
          </button>
          <button type="button" onClick={() => void load()} disabled={loading} className="btn btn-ghost btn-icon-sm" aria-label="刷新 X-Ray">
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {data ? (
        <>
          <div className="flex items-center justify-between gap-2 text-2xs font-mono text-fg-muted tabular-nums">
            <span>~{data.estimatedTokens} tok ({data.contextChars} chars)</span>
            <span className={data.savingPct > 0 ? 'text-success' : 'text-fg-faint'}>
              {data.savingPct > 0 ? `已省 ${data.savingPct}%` : data.mode}
            </span>
          </div>

          {data.breakdown.length > 0 && (
            <>
              <div className="h-2 w-full rounded-full bg-elevated overflow-hidden flex">
                {data.breakdown.map((b) => {
                  const pct = Math.max(2, Math.round((b.chars / totalChars) * 100));
                  return (
                    <div
                      key={b.section}
                      style={{ width: `${pct}%` }}
                      title={`${b.label}: ${b.chars} chars (~${b.estimatedTokens} tok)`}
                      className={`h-full ${SECTION_COLORS[b.section] || 'bg-accent'}`}
                    />
                  );
                })}
              </div>
              <div className="flex flex-wrap gap-x-2.5 gap-y-1 text-2xs font-mono tabular-nums text-fg-muted">
                {data.breakdown.map((b) => (
                  <span key={b.section} className="inline-flex items-center gap-1">
                    <span className={`w-1.5 h-1.5 rounded-full ${SECTION_COLORS[b.section] || 'bg-accent'}`} />
                    <span>{b.label}</span>
                    <span className="text-fg-faint">{b.estimatedTokens}t</span>
                  </span>
                ))}
              </div>
            </>
          )}

          {data.latestCompaction && (
            <div className="pt-1 border-t border-line space-y-1.5">
              <button
                type="button"
                onClick={() => setShowSnap((v) => !v)}
                className="w-full flex items-center justify-between text-2xs text-fg-2 hover:text-fg cursor-pointer"
              >
                <span className="inline-flex items-center gap-1 font-mono">
                  {showSnap ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                  滚动快照 ({data.latestCompaction.mode} · 覆盖 {data.latestCompaction.messageCount} 条)
                </span>
                <span className="font-mono text-success tabular-nums">
                  {data.latestCompaction.originalChars}→{data.latestCompaction.compactedChars}
                </span>
              </button>
              {showSnap && (
                <pre className="rounded-lg border border-line bg-canvas p-2 text-2xs font-mono text-fg-2 whitespace-pre-wrap max-h-40 overflow-y-auto">
                  {data.latestCompaction.summaryMarkdown}
                </pre>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="text-2xs text-fg-faint">正在计算上下文分段预算...</div>
      )}
    </div>
  );
}
