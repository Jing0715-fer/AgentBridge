import type { AgentBridgeStore } from '../storage/db.js';
import {
  normalizeQuotaWorkspaceKey,
  type QuotaDegradeStrategy,
  type WorkspaceQuota,
} from '../storage/db-workspace-quotas.js';
import { estimateUsdCost } from './metrics-budget.js';

export type QuotaDecisionStatus = 'ok' | 'soft_degrade' | 'hard_blocked';

export interface WorkspaceQuotaDecision {
  workspaceDir: string;
  status: QuotaDecisionStatus;
  hasQuota: boolean;
  quota: WorkspaceQuota | null;
  dailyUsd: number;
  weeklyUsd: number;
  dailyPct: number;
  weeklyPct: number;
  dailyTurns: number;
  weeklyTurns: number;
  recommendedStrategy: QuotaDegradeStrategy | null;
  reason: string;
}

export function computeWorkspaceSpend(
  store: AgentBridgeStore,
  workspaceDir: string,
  nowMs = Date.now()
): { dailyUsd: number; weeklyUsd: number; dailyTurns: number; weeklyTurns: number } {
  const key = normalizeQuotaWorkspaceKey(workspaceDir);
  const dayCutoff = new Date(nowMs - 86_400_000).toISOString();
  const weekCutoff = new Date(nowMs - 7 * 86_400_000).toISOString();

  const sessions = store.listSessions();
  const sessionWsMap = new Map<string, string>();
  for (const s of sessions) {
    sessionWsMap.set(s.id, s.workspaceDir ? normalizeQuotaWorkspaceKey(s.workspaceDir) : '*');
  }

  const turns = store.listTurnTelemetry({ limit: 5000 });
  let dailyUsd = 0;
  let weeklyUsd = 0;
  let dailyTurns = 0;
  let weeklyTurns = 0;

  for (const t of turns) {
    if (t.createdAt < weekCutoff) continue;
    if (key !== '*') {
      const ws = t.sessionId ? sessionWsMap.get(t.sessionId) : null;
      if (ws !== key) continue;
    }
    const usd = estimateUsdCost(t.providerId, t.estInputTokens, t.estOutputTokens);
    weeklyUsd += usd;
    weeklyTurns += 1;
    if (t.createdAt >= dayCutoff) {
      dailyUsd += usd;
      dailyTurns += 1;
    }
  }

  return {
    dailyUsd: Number(dailyUsd.toFixed(4)),
    weeklyUsd: Number(weeklyUsd.toFixed(4)),
    dailyTurns,
    weeklyTurns,
  };
}

/**
 * M50: Evaluates per-workspace daily/weekly USD spend against configured quotas.
 * - >= 100% (when hardBlockEnabled): hard_blocked -> turn-runner pauses session & records audit entry
 * - >= softDegradePct (default 80%): soft_degrade -> pool-router shifts to cost_first strategy
 */
export function evaluateWorkspaceQuota(
  store: AgentBridgeStore,
  workspaceDir: string,
  nowMs = Date.now()
): WorkspaceQuotaDecision {
  const key = normalizeQuotaWorkspaceKey(workspaceDir);
  const quota = store.quotas.getEffectiveQuota(key);
  const spend = computeWorkspaceSpend(store, key, nowMs);

  if (!quota) {
    return {
      workspaceDir: key,
      status: 'ok',
      hasQuota: false,
      quota: null,
      ...spend,
      dailyPct: 0,
      weeklyPct: 0,
      recommendedStrategy: null,
      reason: '未配置工作区配额上限',
    };
  }

  const dailyPct = Math.round((spend.dailyUsd / Math.max(0.0001, quota.dailyUsdLimit)) * 100);
  const weeklyPct = Math.round((spend.weeklyUsd / Math.max(0.0001, quota.weeklyUsdLimit)) * 100);
  const maxPct = Math.max(dailyPct, weeklyPct);

  if (quota.hardBlockEnabled && (spend.dailyUsd >= quota.dailyUsdLimit || spend.weeklyUsd >= quota.weeklyUsdLimit)) {
    const reasons: string[] = [];
    if (spend.dailyUsd >= quota.dailyUsdLimit) {
      reasons.push(`日消费 $${spend.dailyUsd.toFixed(4)} 已达上限 $${quota.dailyUsdLimit.toFixed(2)}`);
    }
    if (spend.weeklyUsd >= quota.weeklyUsdLimit) {
      reasons.push(`周消费 $${spend.weeklyUsd.toFixed(4)} 已达上限 $${quota.weeklyUsdLimit.toFixed(2)}`);
    }
    return {
      workspaceDir: key,
      status: 'hard_blocked',
      hasQuota: true,
      quota,
      ...spend,
      dailyPct,
      weeklyPct,
      recommendedStrategy: quota.degradeStrategy,
      reason: reasons.join('；'),
    };
  }

  if (maxPct >= quota.softDegradePct) {
    return {
      workspaceDir: key,
      status: 'soft_degrade',
      hasQuota: true,
      quota,
      ...spend,
      dailyPct,
      weeklyPct,
      recommendedStrategy: quota.degradeStrategy,
      reason: `工作区配额水位 ${maxPct}% (>= ${quota.softDegradePct}%)，已自动降级为 ${quota.degradeStrategy}`,
    };
  }

  return {
    workspaceDir: key,
    status: 'ok',
    hasQuota: true,
    quota,
    ...spend,
    dailyPct,
    weeklyPct,
    recommendedStrategy: null,
    reason: `工作区配额健康 (日 ${dailyPct}% / 周 ${weeklyPct}%)`,
  };
}
