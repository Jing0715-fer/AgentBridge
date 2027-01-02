import { useEffect, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Pin,
  Play,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  BlackboardPin,
  FailureSnapshot,
  LedgerCategory,
  LedgerEntry,
  PitfallEntry,
  Session,
  SessionTask,
  StateTransition,
  VerificationRun,
  VisualVerifyRun,
} from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { ContextXRayCard } from './ContextXRayCard';
import { SessionBudgetCard } from './SessionBudgetCard';
import { SessionTaskBoard } from './SessionTaskBoard';

export interface BlackboardPayload {
  pinned: BlackboardPin[];
  verificationRuns: VerificationRun[];
  visualVerifyRuns?: VisualVerifyRun[];
  failureSnapshots?: FailureSnapshot[];
  stateTransitions: StateTransition[];
  tasks?: SessionTask[];
  workspaceLedger: LedgerEntry[];
  pitfalls?: PitfallEntry[];
  digest: unknown;
}

const CATEGORY_TONES: Record<LedgerCategory, { label: string; tone: string }> = {
  architecture: { label: '架构', tone: 'tone-accent' },
  convention: { label: '约定', tone: 'tone-info' },
  pitfall: { label: '避坑', tone: 'tone-warning' },
  decision: { label: '决策', tone: 'tone-neutral' },
};

export function InspectorBlackboardTab({
  activeSession,
  bb,
  onReload,
}: {
  activeSession: Session | null;
  bb: BlackboardPayload | null;
  onReload: () => Promise<void>;
}) {
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const verifyStreamLogs = useAppStore((s) => s.verifyStreamLogs);
  const pushToast = useAppStore((s) => s.pushToast);
  const askConfirm = useAppStore((s) => s.askConfirm);

  const [pinText, setPinText] = useState('');
  const [pinKind, setPinKind] = useState<'consensus' | 'constraint' | 'verification'>('consensus');
  const [verifyCmd, setVerifyCmd] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [visualUrl, setVisualUrl] = useState('');
  const [visualVerifying, setVisualVerifying] = useState(false);
  const [ledgerTitle, setLedgerTitle] = useState('');
  const [ledgerSummary, setLedgerSummary] = useState('');
  const [ledgerCategory, setLedgerCategory] = useState<LedgerCategory>('decision');
  const [ledgerQuery, setLedgerQuery] = useState('');
  const [searchedLedger, setSearchedLedger] = useState<LedgerEntry[] | null>(null);
  const [distilling, setDistilling] = useState(false);

  useEffect(() => {
    if (activeSession) {
      setVerifyCmd(activeSession.autoVerifyCmd || '');
      setVisualUrl(activeSession.visualVerify?.url || '');
      setLedgerQuery('');
      setSearchedLedger(null);
    }
  }, [activeSession?.id, activeSession?.autoVerifyCmd, activeSession?.visualVerify?.url]);

  if (!activeSession) {
    return <div className="py-12 text-center text-xs text-fg-muted">请先选择一个会话</div>;
  }

  const activeSessionId = activeSession.id;

  const addPin = async () => {
    if (!pinText.trim()) return;
    try {
      await apiFetch(`/api/sessions/${activeSessionId}/blackboard`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'add', text: pinText.trim(), kind: pinKind }),
      });
      setPinText('');
      await onReload();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '钉选失败' });
    }
  };

  const removePin = async (pinId: string) => {
    await apiFetch(`/api/sessions/${activeSessionId}/blackboard`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'remove', pinId }),
    });
    await onReload();
  };

  const runVerify = async () => {
    if (!verifyCmd.trim() || verifying) return;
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
      await onReload();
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
          category: ledgerCategory,
          workspaceDir: activeSession.workspaceDir || '',
          sessionId: activeSessionId,
        }),
      });
      setLedgerTitle('');
      setLedgerSummary('');
      setSearchedLedger(null);
      pushToast({ level: 'success', message: '已沉淀至项目决策账本' });
      await onReload();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '写入账本失败' });
    }
  };

  const searchLedger = async (q: string) => {
    setLedgerQuery(q);
    if (!q.trim()) {
      setSearchedLedger(null);
      return;
    }
    try {
      const params = new URLSearchParams({ q: q.trim(), limit: '10' });
      if (activeSession.workspaceDir) params.set('workspaceDir', activeSession.workspaceDir);
      const res = await apiFetch<{ ledger: LedgerEntry[] }>(`/api/ledger/search?${params.toString()}`);
      setSearchedLedger(res.ledger || []);
    } catch {}
  };

  const distillDigestToLedger = async () => {
    if (distilling) return;
    setDistilling(true);
    try {
      const res = await apiFetch<{ created: LedgerEntry[]; skippedDuplicates: number }>(
        `/api/sessions/${activeSessionId}/digest-to-ledger`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      pushToast({
        level: 'success',
        message:
          res.created.length > 0
            ? `已蒸馏 ${res.created.length} 条会话记忆至账本`
            : '当前会话结论已在账本中，无需重复沉淀',
      });
      setSearchedLedger(null);
      await onReload();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '蒸馏记忆失败' });
    } finally {
      setDistilling(false);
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
        setSearchedLedger(null);
        await onReload();
      },
    });
  };

  const displayedLedger = searchedLedger ?? bb?.workspaceLedger ?? [];

  return (
    <>
      {/* M10 Live Session Budget Progress */}
      <SessionBudgetCard sessionId={activeSessionId} round={activeSession.currentRound} />

      {/* M24 Context X-Ray Budget Inspector & Rolling Compaction */}
      <ContextXRayCard sessionId={activeSessionId} />

      {/* M6 Lightweight Task DAG Board */}
      <SessionTaskBoard session={activeSession} initialTasks={bb?.tasks || []} />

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
                  className="p-0.5 text-fg-faint hover:text-danger transition-colors shrink-0 cursor-pointer"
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
        {verifyStreamLogs[activeSessionId] && (
          <pre className="max-h-28 overflow-y-auto rounded-lg border border-line bg-canvas p-2 font-mono text-2xs text-fg-2">
            {verifyStreamLogs[activeSessionId]!.slice(-1200)}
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
                  <span className="text-2xs font-mono tabular-nums text-fg-faint shrink-0">{v.durationMs}ms</span>
                </div>
              ))}
          </div>
        )}
      </section>

      {/* Playwright Visual Verify Gate */}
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
              if (!visualUrl.trim() || visualVerifying) return;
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
                await onReload();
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
              const isPinned = activeSession.visualVerify?.pinnedBaselineRunId === vr.id;
              return (
                <div key={vr.id} className="rounded-lg bg-elevated p-2 text-xs space-y-1.5 border border-line">
                  <div className="flex items-center justify-between gap-2">
                    <span className={vr.ok ? 'text-success font-medium' : 'text-danger font-medium'}>
                      {vr.ok ? 'PASS' : 'FAIL'} · {vr.viewport.width}x{vr.viewport.height}
                      {typeof vr.diffRatio === 'number' ? ` · Δ${(vr.diffRatio * 100).toFixed(2)}%` : ''}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {vr.screenshotPath && (
                        <button
                          type="button"
                          disabled={isPinned}
                          onClick={async () => {
                            try {
                              await apiFetch(`/api/sessions/${activeSessionId}/visual-verify/${vr.id}/baseline`, {
                                method: 'POST',
                              });
                              pushToast({ level: 'success', message: '已将该截屏设为黄金基线' });
                              await onReload();
                            } catch (err) {
                              pushToast({ level: 'error', message: err instanceof Error ? err.message : '设置基线失败' });
                            }
                          }}
                          className="btn btn-secondary btn-sm h-6 px-2 text-2xs"
                        >
                          {isPinned ? '当前基线' : '设为基线'}
                        </button>
                      )}
                      <span className="text-2xs font-mono tabular-nums text-fg-faint">{vr.durationMs}ms</span>
                    </div>
                  </div>
                  <div className="text-fg-2 leading-snug">{vr.summary}</div>
                  {vr.screenshotPath && (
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

      {/* Failure Snapshots */}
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

      {/* Repository Pitfall Memory */}
      {(bb?.pitfalls || []).length > 0 && (
        <section className="card p-3 space-y-2">
          <div className="section-label">仓库级 Pitfall 避坑记忆</div>
          <div className="space-y-1.5">
            {(bb?.pitfalls || []).slice(0, 5).map((p) => (
              <div key={p.id} className="rounded-lg bg-elevated p-2.5 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-warning truncate">{p.symptom}</span>
                  <span className="chip tone-neutral font-mono tabular-nums shrink-0">{p.hitCount}次</span>
                </div>
                <div className="text-fg-2 leading-relaxed">{p.fixSummary}</div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* M7 FTS5 Searchable Decision Ledger + One-Click Digest Distillation */}
      <section className="card p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="section-label">跨会话记忆账本 (FTS5)</div>
          <button
            type="button"
            disabled={distilling}
            onClick={() => void distillDigestToLedger()}
            className="btn btn-secondary btn-sm h-6 px-2 text-2xs"
            title="一键将本会话 Digest 共识蒸馏沉淀到决策账本"
          >
            <Sparkles className="w-3 h-3 text-accent-text" /> {distilling ? '沉淀中' : '从摘要沉淀'}
          </button>
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-fg-faint absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            value={ledgerQuery}
            onChange={(e) => void searchLedger(e.target.value)}
            placeholder="FTS5 检索历史架构决策 / 约定..."
            className="input h-7 text-xs pl-7"
          />
        </div>

        {displayedLedger.length > 0 && (
          <div className="space-y-1.5">
            {displayedLedger.map((l) => {
              const meta = CATEGORY_TONES[l.category || 'decision'] || CATEGORY_TONES.decision;
              return (
                <div
                  key={l.id}
                  className="rounded-lg bg-elevated p-2.5 text-xs flex items-start justify-between gap-2"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className={`chip ${meta.tone}`}>{meta.label}</span>
                      <span className="font-semibold text-fg">{l.title}</span>
                    </div>
                    <div className="text-fg-2 leading-relaxed">{l.summary}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeLedger(l)}
                    aria-label="删除条目"
                    className="p-0.5 text-fg-faint hover:text-danger transition-colors shrink-0 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex gap-1.5">
          <select
            value={ledgerCategory}
            onChange={(e) => setLedgerCategory(e.target.value as LedgerCategory)}
            className="select h-7 text-xs px-1.5 shrink-0"
          >
            <option value="decision">决策</option>
            <option value="architecture">架构</option>
            <option value="convention">约定</option>
            <option value="pitfall">避坑</option>
          </select>
          <input
            value={ledgerTitle}
            onChange={(e) => setLedgerTitle(e.target.value)}
            placeholder="记忆标题..."
            className="input h-7 text-xs flex-1 min-w-0"
          />
        </div>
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
  );
}
