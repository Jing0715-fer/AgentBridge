import { useCallback, useEffect, useState } from 'react';
import {
  BookMarked,
  Bot,
  Camera,
  CheckCircle2,
  ClipboardList,
  Pin,
  Play,
  RefreshCw,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  BlackboardPin,
  FailureSnapshot,
  LedgerEntry,
  PitfallEntry,
  StateTransition,
  VerificationRun,
  VisualVerifyRun,
} from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { formatTimeShort } from '@web/utils/markdown';

interface BlackboardPayload {
  pinned: BlackboardPin[];
  verificationRuns: VerificationRun[];
  visualVerifyRuns?: VisualVerifyRun[];
  failureSnapshots?: FailureSnapshot[];
  stateTransitions: StateTransition[];
  workspaceLedger: LedgerEntry[];
  pitfalls?: PitfallEntry[];
  digest: unknown;
}

export function InspectorPanel() {
  const open = useAppStore((s) => s.inspectorOpen);
  const tab = useAppStore((s) => s.inspectorTab);
  const openInspectorTab = useAppStore((s) => s.openInspectorTab);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const sessions = useAppStore((s) => s.sessions);
  const traces = useAppStore((s) => s.traces);
  const agents = useAppStore((s) => s.agents);
  const verifyStreamLogs = useAppStore((s) => s.verifyStreamLogs);
  const pushToast = useAppStore((s) => s.pushToast);
  const askConfirm = useAppStore((s) => s.askConfirm);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  const [bb, setBb] = useState<BlackboardPayload | null>(null);
  const [pinText, setPinText] = useState('');
  const [pinKind, setPinKind] = useState<'consensus' | 'constraint' | 'verification'>('consensus');
  const [verifyCmd, setVerifyCmd] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [visualUrl, setVisualUrl] = useState('');
  const [visualVerifying, setVisualVerifying] = useState(false);
  const [ledgerTitle, setLedgerTitle] = useState('');
  const [ledgerSummary, setLedgerSummary] = useState('');
  const [healthMap, setHealthMap] = useState<
    Record<string, { online: boolean; version?: string | null; error?: string | null }>
  >({});
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [checkpoints, setCheckpoints] = useState<
    Array<{ id: string; label: string; round: number; createdAt: string; gitHead?: string | null }>
  >([]);
  const [cpBusy, setCpBusy] = useState(false);

  const loadCheckpoints = useCallback(async () => {
    if (!activeSessionId) {
      setCheckpoints([]);
      return;
    }
    try {
      const data = await apiFetch<{
        checkpoints: Array<{ id: string; label: string; round: number; createdAt: string; gitHead?: string | null }>;
      }>(`/api/sessions/${activeSessionId}/checkpoints`);
      setCheckpoints(data.checkpoints || []);
    } catch {
      setCheckpoints([]);
    }
  }, [activeSessionId]);

  useEffect(() => {
    if (open && tab === 'traces') {
      void loadCheckpoints();
    }
  }, [open, tab, activeSessionId, loadCheckpoints]);

  const handleCreateCheckpoint = async () => {
    if (!activeSessionId || cpBusy) return;
    setCpBusy(true);
    try {
      await apiFetch(`/api/sessions/${activeSessionId}/checkpoint`, {
        method: 'POST',
        body: JSON.stringify({ label: `Manual R${activeSession?.currentRound ?? 0}` }),
      });
      pushToast({ level: 'success', message: '已保存会话检查点' });
      await loadCheckpoints();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '保存检查点失败' });
    } finally {
      setCpBusy(false);
    }
  };

  const handleResumeCheckpoint = async (checkpointId: string) => {
    if (!activeSessionId || cpBusy) return;
    setCpBusy(true);
    try {
      await apiFetch(`/api/sessions/${activeSessionId}/resume-checkpoint`, {
        method: 'POST',
        body: JSON.stringify({ checkpointId }),
      });
      pushToast({ level: 'success', message: '已回滚并恢复到指定检查点' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '恢复检查点失败' });
    } finally {
      setCpBusy(false);
    }
  };

  const handleForkCheckpoint = async (checkpointId: string) => {
    if (!activeSessionId || cpBusy) return;
    setCpBusy(true);
    try {
      const res = await apiFetch<{ forkedSession: { id: string; title: string } }>(
        `/api/sessions/${activeSessionId}/fork-checkpoint`,
        {
          method: 'POST',
          body: JSON.stringify({ checkpointId }),
        }
      );
      pushToast({ level: 'success', message: `已分叉新会话：${res.forkedSession.title}` });
      setActiveSessionId(res.forkedSession.id);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Fork 会话失败' });
    } finally {
      setCpBusy(false);
    }
  };

  const loadBlackboard = useCallback(async () => {
    if (!activeSessionId) {
      setBb(null);
      return;
    }
    try {
      const data = await apiFetch<BlackboardPayload>(`/api/sessions/${activeSessionId}/blackboard`);
      setBb(data);
    } catch {}
  }, [activeSessionId]);

  useEffect(() => {
    if (open && tab === 'blackboard') {
      void loadBlackboard();
    }
  }, [open, tab, activeSessionId, loadBlackboard]);

  useEffect(() => {
    if (activeSession) {
      setVerifyCmd(activeSession.autoVerifyCmd || '');
      setVisualUrl(activeSession.visualVerify?.url || '');
    }
  }, [activeSession?.id, activeSession?.autoVerifyCmd, activeSession?.visualVerify?.url]);

  const checkAllProviders = async () => {
    setCheckingHealth(true);
    try {
      const ids = ['gemini-web', 'codex', 'workbuddy', 'claude-code', 'gemini-cli', 'openai-compat'];
      const results = await Promise.all(
        ids.map(async (id) => {
          try {
            const h = await apiFetch<any>(`/api/providers/${id}/health`);
            return [id, { online: Boolean(h.online), version: h.version, error: h.error }] as const;
          } catch {
            return [id, { online: false, error: '探测失败' }] as const;
          }
        })
      );
      setHealthMap(Object.fromEntries(results));
    } finally {
      setCheckingHealth(false);
    }
  };

  useEffect(() => {
    if (open && tab === 'agents' && Object.keys(healthMap).length === 0) {
      void checkAllProviders();
    }
  }, [open, tab]);

  if (!open) return null;

  const addPin = async () => {
    if (!activeSessionId || !pinText.trim()) return;
    try {
      await apiFetch(`/api/sessions/${activeSessionId}/blackboard`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'add', text: pinText.trim(), kind: pinKind }),
      });
      setPinText('');
      await loadBlackboard();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '钉选失败' });
    }
  };

  const removePin = async (pinId: string) => {
    if (!activeSessionId) return;
    await apiFetch(`/api/sessions/${activeSessionId}/blackboard`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'remove', pinId }),
    });
    await loadBlackboard();
  };

  const runVerify = async () => {
    if (!activeSessionId || !verifyCmd.trim() || verifying) return;
    setVerifying(true);
    try {
      const res = await apiFetch<{ run: VerificationRun }>(`/api/sessions/${activeSessionId}/verify`, {
        method: 'POST',
        body: JSON.stringify({ command: verifyCmd.trim(), confirmed: true, postToChat: true }),
      });
      pushToast({
        level: res.run.ok ? 'success' : 'warn',
        message: `验证门禁 ${res.run.ok ? 'PASS' : `FAIL (exit ${res.run.exitCode})`}`,
      });
      await loadBlackboard();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '验证执行被策略拦截或失败' });
    } finally {
      setVerifying(false);
    }
  };

  const addLedger = async () => {
    if (!ledgerTitle.trim() || !ledgerSummary.trim()) return;
    try {
      await apiFetch('/api/ledger', {
        method: 'POST',
        body: JSON.stringify({
          title: ledgerTitle.trim(),
          summary: ledgerSummary.trim(),
          workspaceDir: activeSession?.workspaceDir || '',
          sessionId: activeSessionId,
        }),
      });
      setLedgerTitle('');
      setLedgerSummary('');
      pushToast({ level: 'success', message: '已沉淀至项目决策账本' });
      await loadBlackboard();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '写入账本失败' });
    }
  };

  const removeLedger = (entry: LedgerEntry) => {
    askConfirm({
      title: '删除决策账本条目',
      description: `确认移除「${entry.title}」？移除后新会话将不再自动挂载此决策。`,
      confirmLabel: '删除',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/ledger/${entry.id}`, { method: 'DELETE' });
        await loadBlackboard();
      },
    });
  };

  const switchGeminiControl = async (patch: { model?: string; mode?: 'task' | 'chat' }) => {
    try {
      await apiFetch('/api/gemini-web/control', {
        method: 'POST',
        body: JSON.stringify({ sessionId: activeSessionId, ...patch }),
      });
      pushToast({ level: 'success', message: '已同步 Gemini 控制参数' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '切换失败' });
    }
  };

  return (
    <aside className="hidden xl:flex w-[332px] shrink-0 flex-col border-l border-line bg-surface h-full">
      {/* Segmented Control Tab Bar */}
      <div className="p-2.5 border-b border-line">
        <div className="grid grid-cols-3 gap-1 rounded-lg bg-elevated p-1" role="tablist">
          {[
            { id: 'traces' as const, label: '实时追踪', icon: <ClipboardList className="w-3.5 h-3.5" /> },
            { id: 'blackboard' as const, label: '黑板门禁', icon: <BookMarked className="w-3.5 h-3.5" /> },
            { id: 'agents' as const, label: 'Agent', icon: <Bot className="w-3.5 h-3.5" /> },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => openInspectorTab(t.id)}
              className={`flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium transition-all cursor-pointer ${
                tab === t.id
                  ? 'bg-surface text-fg shadow-card'
                  : 'text-fg-muted hover:text-fg-2'
              }`}
            >
              <span className={tab === t.id ? 'text-accent-text' : ''}>{t.icon}</span>
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-3 text-ui">
        {tab === 'traces' && (
          <div className="space-y-2">
            {activeSessionId && (
              <>
                <div className="flex items-center justify-between rounded-lg border border-line bg-canvas/70 px-2.5 py-2">
                  <span className="text-2xs text-fg-muted">离线时间轴复盘</span>
                  <a
                    href={`/api/sessions/${activeSessionId}/replay.html`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-2xs font-medium text-accent-text hover:underline"
                  >
                    打开回放报告 (HTML) →
                  </a>
                </div>
                <div className="rounded-lg border border-line bg-canvas/70 p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-2xs font-medium text-fg-2">检查点时间轴 ({checkpoints.length})</span>
                    <button
                      type="button"
                      disabled={cpBusy}
                      onClick={() => void handleCreateCheckpoint()}
                      className="btn btn-secondary btn-xs"
                    >
                      {cpBusy ? '处理中...' : '+ 打点'}
                    </button>
                  </div>
                  {checkpoints.length === 0 ? (
                    <div className="text-2xs text-fg-faint">暂无检查点（执行轮次时会自动打点）</div>
                  ) : (
                    <div className="space-y-1.5 max-h-40 overflow-y-auto">
                      {checkpoints.slice(0, 6).map((cp) => (
                        <div
                          key={cp.id}
                          className="flex items-center justify-between gap-1.5 rounded bg-elevated px-2 py-1.5 text-2xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-fg">{cp.label}</div>
                            <div className="font-mono text-fg-faint">
                              R{cp.round}
                              {cp.gitHead ? ` · ${cp.gitHead.slice(0, 7)}` : ''}
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={cpBusy}
                              onClick={() => void handleResumeCheckpoint(cp.id)}
                              className="px-1.5 py-0.5 rounded bg-surface hover:bg-hover text-fg-2 cursor-pointer"
                              title="回滚并恢复到此检查点"
                            >
                              恢复
                            </button>
                            <button
                              type="button"
                              disabled={cpBusy}
                              onClick={() => void handleForkCheckpoint(cp.id)}
                              className="px-1.5 py-0.5 rounded bg-accent/15 hover:bg-accent/25 text-accent-text cursor-pointer"
                              title="从此检查点分叉新会话"
                            >
                              Fork
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
            {traces.length === 0 ? (
              <div className="py-12 text-center text-xs text-fg-muted">暂无追踪事件</div>
            ) : (
              traces.slice(0, 80).map((tr) => {
                const dot =
                  tr.level === 'error'
                    ? 'bg-danger'
                    : tr.level === 'warn'
                      ? 'bg-warning'
                      : /完成|PASS|已执行/.test(tr.summary)
                        ? 'bg-success'
                        : 'bg-accent';
                return (
                  <div
                    key={tr.id}
                    className="flex items-start gap-2.5 rounded-lg border border-line bg-canvas/70 px-2.5 py-2"
                  >
                    <span className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${dot}`} />
                    <div className="min-w-0 flex-1">
                      <div className="text-xs text-fg leading-snug break-words">{tr.summary}</div>
                      <div className="mt-1 text-2xs font-mono tabular-nums text-fg-faint">
                        {formatTimeShort(tr.timestamp)}
                        {tr.targetId ? ` · → ${tr.targetId}` : ''}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {tab === 'blackboard' && (
          <>
            {!activeSession ? (
              <div className="py-12 text-center text-xs text-fg-muted">请先选择一个会话</div>
            ) : (
              <>
                {/* Human Pins */}
                <section className="card p-3 space-y-2.5">
                  <div className="flex items-center gap-1.5 section-label">
                    <Pin className="w-3.5 h-3.5 text-accent-text" />
                    <span>人工钉选约束 / 共识</span>
                  </div>
                  {(bb?.pinned || []).length > 0 && (
                    <div className="space-y-1.5">
                      {(bb?.pinned || []).map((p) => (
                        <div
                          key={p.id}
                          className="flex items-start justify-between gap-2 rounded-lg bg-elevated px-2.5 py-2 text-xs"
                        >
                          <span className="leading-relaxed text-fg-2">
                            <span className="chip tone-accent mr-1.5">{p.kind}</span>
                            {p.text}
                          </span>
                          <button
                            type="button"
                            onClick={() => void removePin(p.id)}
                            aria-label="删除钉选"
                            className="p-0.5 text-fg-faint hover:text-danger transition-colors shrink-0"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="flex gap-1.5">
                    <select
                      value={pinKind}
                      onChange={(e) => setPinKind(e.target.value as typeof pinKind)}
                      className="select h-7 text-xs px-1.5 shrink-0"
                    >
                      <option value="consensus">共识</option>
                      <option value="constraint">约束</option>
                      <option value="verification">验证</option>
                    </select>
                    <input
                      value={pinText}
                      onChange={(e) => setPinText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter') void addPin();
                      }}
                      placeholder="钉选一条强约束..."
                      className="input h-7 text-xs flex-1 min-w-0"
                    />
                    <button type="button" onClick={() => void addPin()} className="btn btn-primary btn-sm shrink-0">
                      钉选
                    </button>
                  </div>
                </section>

                {/* Verification Gate */}
                <section className="card p-3 space-y-2.5">
                  <div className="flex items-center gap-1.5 section-label">
                    <Terminal className="w-3.5 h-3.5 text-success" />
                    <span>本地验证门禁 (Action Loop)</span>
                  </div>
                  <div className="flex gap-1.5">
                    <input
                      value={verifyCmd}
                      onChange={(e) => setVerifyCmd(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter') void runVerify();
                      }}
                      placeholder="例如：npm test"
                      className="input h-7 text-xs font-mono flex-1 min-w-0"
                    />
                    <button
                      type="button"
                      disabled={verifying || !verifyCmd.trim()}
                      onClick={() => void runVerify()}
                      className="btn btn-primary btn-sm shrink-0"
                    >
                      <Play className="w-3 h-3 fill-current" /> {verifying ? '运行中' : '运行'}
                    </button>
                  </div>
                  {verifyStreamLogs[activeSession.id] && (
                    <pre className="max-h-28 overflow-y-auto rounded-lg border border-line bg-canvas p-2 font-mono text-2xs text-fg-2">
                      {verifyStreamLogs[activeSession.id]!.slice(-1200)}
                    </pre>
                  )}
                  {(bb?.verificationRuns || []).length > 0 && (
                    <div className="space-y-1">
                      {(bb?.verificationRuns || [])
                        .slice(-4)
                        .reverse()
                        .map((v) => (
                          <div
                            key={v.id}
                            className="flex items-center justify-between gap-2 rounded-lg bg-elevated px-2.5 py-1.5 text-xs"
                          >
                            <span className="flex items-center gap-1.5 truncate font-mono text-fg-2">
                              {v.ok ? (
                                <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                              ) : (
                                <XCircle className="w-3.5 h-3.5 text-danger shrink-0" />
                              )}
                              <span className="truncate">{v.command}</span>
                            </span>
                            <span className="text-2xs font-mono tabular-nums text-fg-faint shrink-0">
                              {v.durationMs}ms
                            </span>
                          </div>
                        ))}
                    </div>
                  )}
                </section>

                {/* v3.2 Playwright Visual Verify Gate */}
                <section className="card p-3 space-y-2.5">
                  <div className="flex items-center gap-1.5 section-label">
                    <Camera className="w-3.5 h-3.5 text-accent-text" />
                    <span>视觉验证门禁 (Playwright Visual Verify)</span>
                  </div>
                  <div className="flex gap-1.5">
                    <input
                      value={visualUrl}
                      onChange={(e) => setVisualUrl(e.target.value)}
                      placeholder="本机页面地址 (如 localhost:5173/)"
                      className="input h-7 text-xs font-mono flex-1 min-w-0"
                    />
                    <button
                      type="button"
                      disabled={visualVerifying || !visualUrl.trim()}
                      onClick={async () => {
                        if (!activeSessionId || !visualUrl.trim() || visualVerifying) return;
                        setVisualVerifying(true);
                        try {
                          const res = await apiFetch<VisualVerifyRun>(`/api/sessions/${activeSessionId}/visual-verify`, {
                            method: 'POST',
                            body: JSON.stringify({ url: visualUrl.trim() }),
                          });
                          pushToast({
                            level: res.ok ? 'success' : 'warn',
                            message: res.ok ? '视觉门禁 PASS' : `视觉门禁 FAIL：${res.summary}`,
                          });
                          await loadBlackboard();
                        } catch (err) {
                          pushToast({ level: 'error', message: err instanceof Error ? err.message : '视觉验收失败' });
                        } finally {
                          setVisualVerifying(false);
                        }
                      }}
                      className="btn btn-secondary btn-sm shrink-0"
                    >
                      {visualVerifying ? '截屏中' : '截屏验收'}
                    </button>
                  </div>
                  {(bb?.visualVerifyRuns || []).length > 0 && (
                    <div className="space-y-2">
                      {(bb?.visualVerifyRuns || []).slice(0, 3).map((vr) => {
                        const isPinned = activeSession?.visualVerify?.pinnedBaselineRunId === vr.id;
                        return (
                          <div key={vr.id} className="rounded-lg bg-elevated p-2 text-xs space-y-1.5 border border-line">
                            <div className="flex items-center justify-between gap-2">
                              <span className={vr.ok ? 'text-success font-medium' : 'text-danger font-medium'}>
                                {vr.ok ? 'PASS' : 'FAIL'} · {vr.viewport.width}x{vr.viewport.height}
                                {typeof vr.diffRatio === 'number' ? ` · Δ${(vr.diffRatio * 100).toFixed(2)}%` : ''}
                              </span>
                              <div className="flex items-center gap-1.5">
                                {vr.screenshotPath && activeSessionId && (
                                  <button
                                    type="button"
                                    disabled={isPinned}
                                    onClick={async () => {
                                      try {
                                        await apiFetch(`/api/sessions/${activeSessionId}/visual-verify/${vr.id}/baseline`, {
                                          method: 'POST',
                                        });
                                        pushToast({ level: 'success', message: '已将该截屏设为黄金基线' });
                                        await loadBlackboard();
                                      } catch (err) {
                                        pushToast({ level: 'error', message: err instanceof Error ? err.message : '设置基线失败' });
                                      }
                                    }}
                                    className="btn btn-secondary btn-xs"
                                  >
                                    {isPinned ? '当前基线' : '设为基线'}
                                  </button>
                                )}
                                <span className="text-2xs font-mono text-fg-faint">{vr.durationMs}ms</span>
                              </div>
                            </div>
                            <div className="text-fg-2 leading-snug">{vr.summary}</div>
                            {vr.screenshotPath && activeSessionId && (
                              <div className={vr.diffPath ? 'grid grid-cols-2 gap-1.5' : ''}>
                                <a
                                  href={`/api/sessions/${activeSessionId}/visual-verify/${vr.id}/screenshot`}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="block overflow-hidden rounded border border-line"
                                  title="当前截屏"
                                >
                                  <img
                                    src={`/api/sessions/${activeSessionId}/visual-verify/${vr.id}/screenshot`}
                                    alt={vr.summary}
                                    className="w-full max-h-28 object-cover object-top"
                                    loading="lazy"
                                  />
                                </a>
                                {vr.diffPath && (
                                  <a
                                    href={`/api/sessions/${activeSessionId}/visual-verify/${vr.id}/diff`}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="block overflow-hidden rounded border border-danger/50"
                                    title="黄金基线像素差异图"
                                  >
                                    <img
                                      src={`/api/sessions/${activeSessionId}/visual-verify/${vr.id}/diff`}
                                      alt="Visual diff"
                                      className="w-full max-h-28 object-cover object-top"
                                      loading="lazy"
                                    />
                                  </a>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* v3.2 Failure Snapshots (One-Click Fork-from-Failure) */}
                {(bb?.failureSnapshots || []).length > 0 && (
                  <section className="card p-3 space-y-2">
                    <div className="section-label">失败现场快照（一键 Fork 重试）</div>
                    <div className="space-y-1.5">
                      {(bb?.failureSnapshots || []).slice(0, 5).map((snap) => (
                        <div
                          key={snap.id}
                          className="rounded-lg bg-elevated p-2.5 text-xs space-y-1.5 border border-danger/20"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-danger font-medium">
                              R{snap.round} · {snap.errorSignature || snap.id}
                            </span>
                            <button
                              type="button"
                              onClick={async () => {
                                if (!activeSessionId) return;
                                try {
                                  const res = await apiFetch<{ session: { id: string; title: string } }>(
                                    `/api/sessions/${activeSessionId}/fork-from-failure`,
                                    {
                                      method: 'POST',
                                      body: JSON.stringify({ snapshotId: snap.id, isolationMode: 'git_worktree' }),
                                    }
                                  );
                                  setActiveSessionId(res.session.id);
                                  pushToast({ level: 'success', message: `已从 R${snap.round} 快照分叉新 Worktree 会话` });
                                } catch (err) {
                                  pushToast({ level: 'error', message: err instanceof Error ? err.message : '分叉失败' });
                                }
                              }}
                              className="btn btn-secondary btn-sm h-6 px-2 text-2xs"
                            >
                              Fork 重试
                            </button>
                          </div>
                          <div className="text-fg-2 line-clamp-2">{snap.reason}</div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* v3.2 Repository Pitfall Memory */}
                {(bb?.pitfalls || []).length > 0 && (
                  <section className="card p-3 space-y-2">
                    <div className="section-label">仓库级 Pitfall 避坑记忆</div>
                    <div className="space-y-1.5">
                      {(bb?.pitfalls || []).slice(0, 5).map((p) => (
                        <div key={p.id} className="rounded-lg bg-elevated p-2.5 text-xs space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-warning truncate">{p.symptom}</span>
                            <span className="chip tone-neutral font-mono shrink-0">{p.hitCount}次</span>
                          </div>
                          <div className="text-fg-2 leading-relaxed">{p.fixSummary}</div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* Decision Ledger */}
                <section className="card p-3 space-y-2.5">
                  <div className="section-label">跨会话项目决策账本</div>
                  {(bb?.workspaceLedger || []).length > 0 && (
                    <div className="space-y-1.5">
                      {(bb?.workspaceLedger || []).map((l) => (
                        <div
                          key={l.id}
                          className="rounded-lg bg-elevated p-2.5 text-xs flex items-start justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-fg">{l.title}</div>
                            <div className="text-fg-2 mt-0.5 leading-relaxed">{l.summary}</div>
                          </div>
                          <button
                            type="button"
                            onClick={() => removeLedger(l)}
                            aria-label="删除条目"
                            className="p-0.5 text-fg-faint hover:text-danger transition-colors shrink-0"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <input
                    value={ledgerTitle}
                    onChange={(e) => setLedgerTitle(e.target.value)}
                    placeholder="决策标题..."
                    className="input h-7 text-xs"
                  />
                  <div className="flex gap-1.5">
                    <input
                      value={ledgerSummary}
                      onChange={(e) => setLedgerSummary(e.target.value)}
                      placeholder="核心结论摘要..."
                      className="input h-7 text-xs flex-1 min-w-0"
                    />
                    <button type="button" onClick={() => void addLedger()} className="btn btn-primary btn-sm shrink-0">
                      沉淀
                    </button>
                  </div>
                </section>
              </>
            )}
          </>
        )}

        {tab === 'agents' && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between px-0.5">
              <span className="section-label">Provider 实时健康度</span>
              <button
                type="button"
                onClick={() => void checkAllProviders()}
                disabled={checkingHealth}
                className="btn btn-secondary btn-sm h-7"
              >
                <RefreshCw className={`w-3 h-3 ${checkingHealth ? 'animate-spin' : ''}`} /> 探测
              </button>
            </div>

            {activeSession && (
              <div className="card p-3 space-y-2">
                <div className="section-label">Gemini Web 快捷切换</div>
                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    value={activeSession.geminiModel}
                    onChange={(e) => void switchGeminiControl({ model: e.target.value })}
                    className="select h-7 text-xs"
                  >
                    <option value="Helium">Helium</option>
                    <option value="Neon">Neon</option>
                    <option value="Carbon">Carbon</option>
                    <option value="auto">auto</option>
                  </select>
                  <select
                    value={activeSession.geminiMode}
                    onChange={(e) => void switchGeminiControl({ mode: e.target.value as 'task' | 'chat' })}
                    className="select h-7 text-xs"
                  >
                    <option value="task">Task 模式</option>
                    <option value="chat">Chat 模式</option>
                  </select>
                </div>
              </div>
            )}

            {agents
              .filter((a) => a.id !== 'you')
              .map((ag) => {
                const health = healthMap[ag.providerId];
                const tone = health?.online
                  ? 'tone-success'
                  : ag.status === 'busy'
                    ? 'tone-warning'
                    : 'tone-neutral';
                return (
                  <div key={ag.id} className="card p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="w-7 h-7 rounded-lg flex items-center justify-center text-2xs font-semibold text-white shrink-0 ring-1 ring-inset ring-white/12"
                          style={{ backgroundColor: ag.color }}
                        >
                          {ag.avatar}
                        </span>
                        <div className="min-w-0">
                          <div className="text-ui font-semibold text-fg truncate">{ag.name}</div>
                          <div className="text-2xs font-mono text-fg-faint truncate">{ag.providerId}</div>
                        </div>
                      </div>
                      <span className={`chip ${tone}`}>
                        {health ? (health.online ? '在线' : '离线') : ag.status}
                      </span>
                    </div>
                    <div className="text-xs text-fg-muted leading-relaxed">{ag.role}</div>
                    {health?.version && (
                      <div className="text-2xs font-mono text-fg-faint">v: {health.version}</div>
                    )}
                    {health?.error && (
                      <div className="text-2xs text-warning truncate" title={health.error}>
                        {health.error}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        )}
      </div>
    </aside>
  );
}
