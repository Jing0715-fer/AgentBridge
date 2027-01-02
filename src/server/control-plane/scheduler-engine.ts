import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import type {
  ScheduledJob,
  ScheduledJobRun,
  ScheduledJobType,
  ScheduleTriggerSource,
} from '../storage/db-schedules.js';
import { buildCostTrends } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import { computeNextCronRun, validateCronExpression } from './cron-parser.js';
import { runGovernanceDoctor } from './doctor.js';
import { dispatchOutboundEvent } from './outbound-webhook.js';
import { executeBuiltInJob, type JobExecResult } from './scheduler-jobs.js';
import { discoverRepoAgentBridgeConfig } from './workspace-profile.js';

const execFileAsync = promisify(execFile);

export type CustomJobExecutor = (job: ScheduledJob) => Promise<JobExecResult>;

export interface SyncRepoSchedulesResult {
  repoDir: string;
  hasRepoConfig: boolean;
  upserted: ScheduledJob[];
  disabled: ScheduledJob[];
}

export function computeNextRunIso(
  spec: { scheduleKind: 'cron' | 'interval'; cronExpr: string | null; intervalMs: number | null; timezone?: string },
  fromDate = new Date()
): string {
  if (spec.scheduleKind === 'cron') {
    if (!spec.cronExpr) throw new Error('cron 模式必须提供 cronExpr');
    return computeNextCronRun(spec.cronExpr, fromDate, spec.timezone || 'local').toISOString();
  }
  const ms = Math.max(1000, Number(spec.intervalMs || 60_000));
  return new Date(fromDate.getTime() + ms).toISOString();
}

export async function getRepoHeadCommit(repoDir: string): Promise<string | null> {
  if (!repoDir || !repoDir.trim()) return null;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      timeout: 5000,
      windowsHide: true,
    });
    const sha = stdout.trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Module 5.2: Idempotently synchronizes `.agentbridge.json` schedules[] into SQLite.
 * Removed entries are soft-disabled (`enabled = false`) to preserve historical audit runs.
 */
export function syncRepoSchedules(store: AgentBridgeStore, repoDir: string): SyncRepoSchedulesResult {
  const resolved = path.resolve(repoDir);
  const discovered = discoverRepoAgentBridgeConfig(resolved);
  const repoHash = crypto.createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 12);

  const existing = store.schedules.listJobs({ source: 'repo_config', repoDir: resolved });
  const existingById = new Map(existing.map((j) => [j.id, j]));
  const activeIds = new Set<string>();
  const upserted: ScheduledJob[] = [];
  const disabled: ScheduledJob[] = [];
  const now = new Date();
  const ts = now.toISOString();

  if (discovered.hasRepoConfig) {
    for (const item of discovered.config.schedules || []) {
      const scheduleKind: 'cron' | 'interval' = item.cron ? 'cron' : 'interval';
      let normalizedCron: string | null = null;
      let intervalMs: number | null = null;

      if (scheduleKind === 'cron') {
        const v = validateCronExpression(item.cron || '');
        if (!v.ok) throw new Error(`.agentbridge.json schedule "${item.id}" 无效 Cron: ${v.error}`);
        normalizedCron = v.normalized;
      } else {
        intervalMs = Math.max(1000, Number(item.intervalMs || 300_000));
      }

      const id = `repo:${repoHash}:${item.id}`;
      activeIds.add(id);
      const prev = existingById.get(id);
      const nextRunAt = item.enabled
        ? computeNextRunIso({ scheduleKind, cronExpr: normalizedCron, intervalMs, timezone: item.timezone }, now)
        : null;

      const job: ScheduledJob = {
        id,
        name: item.name,
        enabled: item.enabled,
        source: 'repo_config',
        repoDir: resolved,
        jobType: item.jobType,
        scheduleKind,
        cronExpr: normalizedCron,
        intervalMs,
        timezone: item.timezone || 'local',
        misfirePolicy: item.misfirePolicy || 'skip',
        onlyWhenRepoChanged: Boolean(item.onlyWhenRepoChanged),
        lastSeenCommit: prev?.lastSeenCommit ?? null,
        maxDailyUsd: item.maxDailyUsd ?? null,
        requireDoctorOk: Boolean(item.requireDoctorOk),
        maxConsecutiveFailures: item.maxConsecutiveFailures ?? 3,
        consecutiveFailures: prev?.consecutiveFailures ?? 0,
        payload: item.payload || {},
        nextRunAt,
        lastRunAt: prev?.lastRunAt ?? null,
        lastStatus: prev?.lastStatus ?? null,
        createdAt: prev?.createdAt ?? ts,
        updatedAt: ts,
      };
      upserted.push(store.schedules.upsertJob(job));
    }
  }

  // Soft-disable schedules removed from `.agentbridge.json`
  for (const old of existing) {
    if (!activeIds.has(old.id) && old.enabled) {
      const next = store.schedules.upsertJob({
        ...old,
        enabled: false,
        nextRunAt: null,
        updatedAt: ts,
      });
      disabled.push(next);
    }
  }

  return { repoDir: resolved, hasRepoConfig: discovered.hasRepoConfig, upserted, disabled };
}

/**
 * Budget-aware, single-flight, misfire-capable autonomous scheduler engine.
 */
export class SchedulerEngine {
  private readonly runningJobIds = new Set<string>();
  private readonly customExecutors = new Map<ScheduledJobType, CustomJobExecutor>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker,
    private readonly orchestrator: Orchestrator
  ) {}

  registerExecutor(jobType: ScheduledJobType, executor: CustomJobExecutor): void {
    this.customExecutors.set(jobType, executor);
  }

  clearCustomExecutors(): void {
    this.customExecutors.clear();
  }

  isRunning(jobId: string): boolean {
    return this.runningJobIds.has(jobId);
  }

  runningCount(): number {
    return this.runningJobIds.size;
  }

  start(tickMs = 5_000): void {
    if (this.timer || this.disposed) return;
    void this.reconcileMisfires();
    const safeTick = Math.max(250, tickMs);
    this.timer = setInterval(() => {
      void this.tickNow();
    }, safeTick);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.runningJobIds.clear();
  }

  /**
   * Startup misfire handler: advances 'skip' jobs to next future slot and fires 'run_once' jobs once.
   */
  async reconcileMisfires(now = new Date()): Promise<ScheduledJobRun[]> {
    const due = this.store.schedules.listDueJobs(now.toISOString());
    const runs: ScheduledJobRun[] = [];
    for (const job of due) {
      const nextRunAt = computeNextRunIso(job, now);
      this.store.schedules.upsertJob({ ...job, nextRunAt, updatedAt: now.toISOString() });
      if (job.misfirePolicy === 'run_once') {
        const r = await this.runJob(job.id, 'misfire');
        if (r) runs.push(r);
      }
    }
    return runs;
  }

  /**
   * Executes all enabled jobs whose `nextRunAt <= now`. Awaits completion for deterministic tests.
   */
  async tickNow(now = new Date()): Promise<ScheduledJobRun[]> {
    if (this.disposed) return [];
    const due = this.store.schedules.listDueJobs(now.toISOString());
    if (due.length === 0) return [];
    const results = await Promise.all(
      due.map((job) => {
        const src: ScheduleTriggerSource = job.scheduleKind === 'cron' ? 'cron' : 'interval';
        return this.runJob(job.id, src);
      })
    );
    return results.filter((r): r is ScheduledJobRun => r !== null);
  }

  private recordSkippedRun(
    job: ScheduledJob,
    triggerSource: ScheduleTriggerSource,
    status: 'skipped_locked' | 'skipped_unchanged' | 'skipped_budget' | 'skipped_doctor',
    summary: string,
    repoCommit: string | null = null
  ): ScheduledJobRun {
    const ts = nowIso();
    const run: ScheduledJobRun = {
      id: uid('srun'),
      jobId: job.id,
      triggerSource,
      status,
      startedAt: ts,
      finishedAt: ts,
      durationMs: 0,
      sessionId: null,
      estimatedUsd: 0,
      repoCommit,
      summary,
      error: null,
    };
    this.store.schedules.insertRun(run);
    this.store.schedules.upsertJob({
      ...job,
      lastRunAt: ts,
      lastStatus: status,
      updatedAt: ts,
    });
    return run;
  }

  async runJob(jobId: string, triggerSource: ScheduleTriggerSource = 'manual'): Promise<ScheduledJobRun | null> {
    const job = this.store.schedules.getJob(jobId);
    if (!job) return null;

    // Advance nextRunAt up front for periodic triggers so ticks never double-fire
    const now = new Date();
    const nowStr = now.toISOString();
    let workingJob = job;
    if (triggerSource !== 'manual' && job.enabled) {
      try {
        const nextRunAt = computeNextRunIso(job, now);
        workingJob = this.store.schedules.upsertJob({ ...job, nextRunAt, updatedAt: nowStr });
      } catch {
        // keep existing nextRunAt if malformed
      }
    }

    // Gate 0: Single-flight reentrancy lock
    if (this.runningJobIds.has(jobId)) {
      return this.recordSkippedRun(
        workingJob,
        triggerSource,
        'skipped_locked',
        `任务「${workingJob.name}」正在执行中，已防重入跳过`
      );
    }

    this.runningJobIds.add(jobId);
    try {
      const effectiveRepoDir =
        workingJob.repoDir ||
        (typeof workingJob.payload.repoDir === 'string' ? workingJob.payload.repoDir : '') ||
        (typeof workingJob.payload.workspaceDir === 'string' ? workingJob.payload.workspaceDir : '') ||
        this.store.getConfig().writePolicy.defaultWorkspace;

      // Gate 1: Git HEAD change gate (periodic triggers only; manual always runs and refreshes commit)
      let currentCommit: string | null = null;
      if (workingJob.onlyWhenRepoChanged && effectiveRepoDir) {
        currentCommit = await getRepoHeadCommit(effectiveRepoDir);
        if (
          triggerSource !== 'manual' &&
          currentCommit &&
          workingJob.lastSeenCommit &&
          currentCommit === workingJob.lastSeenCommit
        ) {
          return this.recordSkippedRun(
            workingJob,
            triggerSource,
            'skipped_unchanged',
            `仓库 HEAD (${currentCommit.slice(0, 8)}) 未变更，跳过本次触发`,
            currentCommit
          );
        }
      }

      // Gate 2: FinOps daily USD budget gate
      if (workingJob.maxDailyUsd !== null && workingJob.maxDailyUsd > 0) {
        const trend = buildCostTrends(this.store, { days: 1, dailyUsdThreshold: workingJob.maxDailyUsd });
        const todayUsd = trend.series[trend.series.length - 1]?.estimatedUsd ?? 0;
        if (todayUsd >= workingJob.maxDailyUsd) {
          const msg = `当日 FinOps 消费 $${todayUsd.toFixed(4)} 已达上限 $${workingJob.maxDailyUsd.toFixed(4)}，跳过任务「${workingJob.name}」`;
          const tr = this.store.addTrace({
            level: 'warn',
            sessionId: null,
            messageId: null,
            senderId: 'scheduler-budget',
            targetId: workingJob.id,
            summary: msg,
          });
          this.sse.broadcast('trace', tr);
          return this.recordSkippedRun(workingJob, triggerSource, 'skipped_budget', msg, currentCommit);
        }
      }

      // Gate 3: Governance Doctor health gate
      if (workingJob.requireDoctorOk) {
        const report = runGovernanceDoctor(this.store, { repoDir: effectiveRepoDir });
        if (!report.ok) {
          const failedIds = report.checks
            .filter((c) => c.status === 'fail')
            .map((c) => c.id)
            .join(', ');
          return this.recordSkippedRun(
            workingJob,
            triggerSource,
            'skipped_doctor',
            `Governance Doctor 存在失败项 (${failedIds})，跳过任务「${workingJob.name}」`,
            currentCommit
          );
        }
      }

      // Execute job
      const startedMs = Date.now();
      const startedAt = nowIso();
      const run: ScheduledJobRun = {
        id: uid('srun'),
        jobId: workingJob.id,
        triggerSource,
        status: 'running',
        startedAt,
        finishedAt: null,
        durationMs: null,
        sessionId: null,
        estimatedUsd: 0,
        repoCommit: currentCommit,
        summary: null,
        error: null,
      };
      this.store.schedules.insertRun(run);

      let result: JobExecResult;
      try {
        const custom = this.customExecutors.get(workingJob.jobType);
        result = custom
          ? await custom(workingJob)
          : await executeBuiltInJob(
              { store: this.store, sse: this.sse, orchestrator: this.orchestrator },
              workingJob
            );
      } catch (err) {
        result = {
          ok: false,
          estimatedUsd: 0,
          summary: `任务执行异常: ${err instanceof Error ? err.message : String(err)}`,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const finishedAt = nowIso();
      const durationMs = Math.max(0, Date.now() - startedMs);
      const finalStatus: 'succeeded' | 'failed' = result.ok ? 'succeeded' : 'failed';

      const finalRun =
        this.store.schedules.updateRun(run.id, {
          status: finalStatus,
          finishedAt,
          durationMs,
          sessionId: result.sessionId ?? null,
          estimatedUsd: Number(result.estimatedUsd || 0),
          repoCommit: currentCommit,
          summary: result.summary.slice(0, 800),
          error: result.error ? String(result.error).slice(0, 600) : null,
        }) ?? {
          ...run,
          status: finalStatus,
          finishedAt,
          durationMs,
          sessionId: result.sessionId ?? null,
          estimatedUsd: Number(result.estimatedUsd || 0),
          summary: result.summary,
          error: result.error ?? null,
        };

      const latest = this.store.schedules.getJob(workingJob.id) ?? workingJob;
      if (finalStatus === 'succeeded') {
        this.store.schedules.upsertJob({
          ...latest,
          consecutiveFailures: 0,
          lastRunAt: finishedAt,
          lastStatus: 'succeeded',
          lastSeenCommit: currentCommit ?? latest.lastSeenCommit,
          updatedAt: finishedAt,
        });
        await dispatchOutboundEvent(this.store, 'schedule.completed', {
          jobId: latest.id,
          jobName: latest.name,
          jobType: latest.jobType,
          runId: finalRun.id,
          durationMs,
          estimatedUsd: finalRun.estimatedUsd,
          summary: finalRun.summary,
        }).catch(() => {});
      } else {
        const nextFails = latest.consecutiveFailures + 1;
        const tripped = nextFails >= latest.maxConsecutiveFailures;
        this.store.schedules.upsertJob({
          ...latest,
          enabled: tripped ? false : latest.enabled,
          nextRunAt: tripped ? null : latest.nextRunAt,
          consecutiveFailures: nextFails,
          lastRunAt: finishedAt,
          lastStatus: 'failed',
          updatedAt: finishedAt,
        });
        await dispatchOutboundEvent(this.store, 'schedule.failed', {
          jobId: latest.id,
          jobName: latest.name,
          jobType: latest.jobType,
          runId: finalRun.id,
          consecutiveFailures: nextFails,
          error: finalRun.error || finalRun.summary,
        }).catch(() => {});

        if (tripped) {
          const tr = this.store.addTrace({
            level: 'warn',
            sessionId: null,
            messageId: null,
            senderId: 'scheduler-breaker',
            targetId: latest.id,
            summary: `定时任务「${latest.name}」连续失败 ${nextFails}/${latest.maxConsecutiveFailures} 次，已自动熔断暂停`,
          });
          this.sse.broadcast('trace', tr);
          await dispatchOutboundEvent(this.store, 'schedule.paused', {
            jobId: latest.id,
            jobName: latest.name,
            threshold: latest.maxConsecutiveFailures,
            consecutiveFailures: nextFails,
            lastError: finalRun.error || finalRun.summary,
          }).catch(() => {});
        }
      }

      return finalRun;
    } finally {
      this.runningJobIds.delete(jobId);
    }
  }
}
