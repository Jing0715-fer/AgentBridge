import { DEFAULT_BUDGET_POLICY, SessionSchema, type Session } from '../../shared/schemas.js';
import { dispatchApprovalRequiredWebhook } from '../control-plane/chatops-approvals.js';
import type { WorktreeManager } from '../git/worktree-manager.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { executeVerificationCommand } from '../orchestrator/verification-gate.js';
import type { ModelPoolRouter } from '../providers/pool-router.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import type { WorkflowRunRecord, WorkflowStageRunRecord } from '../storage/db-workflows.js';
import { recordTurnTelemetry } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import { matchSkillsForContext } from './skill-loader.js';
import {
  BUILTIN_WORKFLOWS,
  loadWorkspaceWorkflows,
  WorkflowDefinitionSchema,
  WorkflowStageSchema,
  type WorkflowDefinition,
  type WorkflowStageDef,
} from './workflow-presets.js';

export { BUILTIN_WORKFLOWS, loadWorkspaceWorkflows, WorkflowDefinitionSchema, WorkflowStageSchema };
export type { WorkflowDefinition, WorkflowStageDef };

export interface WorkflowRunDetail {
  run: WorkflowRunRecord;
  stages: WorkflowStageRunRecord[];
}

export class WorkflowEngine {
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(
    private readonly store: AgentBridgeStore,
    private readonly providers: ProviderRegistry,
    private readonly modelPool: ModelPoolRouter,
    private readonly sse: SseBroker,
    private readonly orchestrator: Orchestrator,
    private readonly worktrees?: WorktreeManager
  ) {}

  listWorkflows(repoDir?: string | null): WorkflowDefinition[] {
    return loadWorkspaceWorkflows(repoDir);
  }

  getWorkflow(workflowId: string, repoDir?: string | null): WorkflowDefinition | null {
    return this.listWorkflows(repoDir).find((w) => w.id === workflowId) ?? null;
  }

  getRunDetail(runId: string): WorkflowRunDetail | null {
    const run = this.store.workflows.getRun(runId);
    return run ? { run, stages: this.store.workflows.listStageRuns(runId) } : null;
  }

  async startWorkflow(opts: {
    workflowId: string;
    input: string;
    repoDir?: string | null;
    isolateWorktree?: boolean;
    sync?: boolean;
  }): Promise<WorkflowRunDetail> {
    const cfg = this.store.getConfig();
    const repoDir = resolveSafeWorkingDir(cfg, opts.repoDir, cfg.writePolicy.defaultWorkspace);
    const def = this.getWorkflow(opts.workflowId, repoDir);
    if (!def) throw new Error(`Workflow 不存在: ${opts.workflowId}`);

    const ts = nowIso();
    const sess: Session = SessionSchema.parse({
      id: uid('sess'),
      channelId: 'general-hub',
      title: `Workflow: ${def.name}`,
      autoTitle: false,
      goal: opts.input.slice(0, 300),
      workspaceDir: repoDir,
      participants: ['gemini', 'codex', 'workbuddy'],
      mode: 'unattended',
      executionEngine: 'autonomous',
      debatePreset: 'dev_pipeline',
      sessionMode: 'multi_agent',
      geminiModel: cfg.geminiModel,
      geminiMode: cfg.geminiMode,
      maxRounds: Math.max(4, def.stages.length * 2),
      cooldownSec: 2,
      status: 'running',
      budgetPolicy: { ...DEFAULT_BUDGET_POLICY },
      createdAt: ts,
      updatedAt: ts,
    });
    this.store.upsertSession(sess);
    this.sse.broadcast('session_created', sess);

    if ((opts.isolateWorktree ?? def.isolateWorktree) && this.worktrees) {
      try {
        await this.worktrees.provision(sess.id);
      } catch {}
    }

    const runId = uid('wfrun');
    const run = this.store.workflows.upsertRun({
      id: runId,
      workflowId: def.id,
      workflowName: def.name,
      sessionId: sess.id,
      repoDir,
      status: 'running',
      currentStageIndex: 0,
      totalStages: def.stages.length,
      inputPrompt: opts.input,
      context: { workflowDef: def, prevOutput: '' },
      error: null,
      createdAt: ts,
      updatedAt: ts,
      finishedAt: null,
    });

    for (let i = 0; i < def.stages.length; i += 1) {
      const st = def.stages[i]!;
      this.store.workflows.upsertStageRun({
        id: `${runId}_s${i}`,
        runId,
        stageIndex: i,
        stageId: st.id,
        stageName: st.name,
        agentId: st.agentId || (st.capabilityTag ? `pool:auto:${st.capabilityTag}` : 'codex'),
        resolvedProvider: null,
        skillIds: st.skillIds,
        gate: st.gate,
        status: 'pending',
        attempts: 0,
        outputSummary: null,
        gateEvidence: null,
        startedAt: null,
        finishedAt: null,
      });
    }

    this.sse.broadcast('workflow_updated', { runId, status: run.status, workflowId: def.id });
    const execPromise = this.advanceFromStage(runId, 0);
    if (opts.sync) await execPromise;
    else void execPromise.catch(() => {});
    return this.getRunDetail(runId)!;
  }

  async approveGate(runId: string, note?: string, sync = true): Promise<WorkflowRunDetail> {
    const detail = this.getRunDetail(runId);
    if (!detail) throw new Error('Workflow 运行记录不存在');
    if (detail.run.status !== 'awaiting_gate') throw new Error(`当前状态为 ${detail.run.status}，不在门禁挂起状态`);

    const idx = detail.run.currentStageIndex;
    const stage = detail.stages[idx];
    if (stage) {
      this.store.workflows.upsertStageRun({
        ...stage,
        status: 'passed',
        gateEvidence: { ...(stage.gateEvidence || {}), approvedAt: nowIso(), note: note || '' },
        finishedAt: nowIso(),
      });
    }

    const nextIdx = idx + 1;
    const ctxObj = { ...detail.run.context };
    if (note?.trim()) {
      ctxObj.prevOutput = `${String(ctxObj.prevOutput || '')}\n\n[人工审批补充意见]\n${note.trim()}`.trim();
    }

    const done = nextIdx >= detail.run.totalStages;
    this.store.workflows.upsertRun({
      ...detail.run,
      status: done ? 'completed' : 'running',
      currentStageIndex: nextIdx,
      context: ctxObj,
      updatedAt: nowIso(),
      finishedAt: done ? nowIso() : null,
    });
    this.sse.broadcast('workflow_updated', { runId, action: 'gate_approved', stageIndex: idx });

    if (!done) {
      const p = this.advanceFromStage(runId, nextIdx);
      if (sync) await p;
      else void p.catch(() => {});
    }
    return this.getRunDetail(runId)!;
  }

  async rejectGate(runId: string, feedback: string, sync = true): Promise<WorkflowRunDetail> {
    const detail = this.getRunDetail(runId);
    if (!detail) throw new Error('Workflow 运行记录不存在');
    if (detail.run.status !== 'awaiting_gate') throw new Error(`当前状态为 ${detail.run.status}，不可驳回`);
    const idx = detail.run.currentStageIndex;
    this.store.workflows.upsertRun({
      ...detail.run,
      status: 'running',
      context: { ...detail.run.context, stageFeedback: feedback.trim() },
      updatedAt: nowIso(),
    });
    const p = this.advanceFromStage(runId, idx);
    if (sync) await p;
    else void p.catch(() => {});
    return this.getRunDetail(runId)!;
  }

  abortRun(runId: string): WorkflowRunDetail {
    const detail = this.getRunDetail(runId);
    if (!detail) throw new Error('Workflow 运行记录不存在');
    this.activeControllers.get(runId)?.abort();
    this.activeControllers.delete(runId);
    this.store.workflows.upsertRun({
      ...detail.run,
      status: 'aborted',
      error: '已被用户手动中止',
      updatedAt: nowIso(),
      finishedAt: nowIso(),
    });
    this.sse.broadcast('workflow_updated', { runId, status: 'aborted' });
    return this.getRunDetail(runId)!;
  }

  private resolveStageProvider(stage: WorkflowStageDef): { providerId: string; model?: string } {
    if (stage.capabilityTag) {
      const routed = this.modelPool.resolveEndpoint({ requiredCapabilities: [stage.capabilityTag] });
      if (routed.providerId) return { providerId: routed.providerId, model: routed.model || undefined };
    }
    if (stage.agentId) {
      if (stage.agentId.startsWith('pool:auto')) {
        const resolved = this.modelPool.resolveAutoProviderId(stage.agentId);
        if (resolved) return { providerId: resolved };
      }
      if (this.providers.get(stage.agentId)) return { providerId: stage.agentId };
      const ag = this.store.getAgent(stage.agentId);
      if (ag) {
        const pid = ag.providerId.startsWith('pool:auto')
          ? this.modelPool.resolveAutoProviderId(ag.providerId) || ag.providerId
          : ag.providerId;
        return { providerId: pid };
      }
    }
    const anyPool = this.modelPool.resolveEndpoint({});
    return anyPool.providerId
      ? { providerId: anyPool.providerId, model: anyPool.model || undefined }
      : { providerId: 'codex' };
  }

  private async advanceFromStage(runId: string, startIndex: number): Promise<void> {
    const ctrl = new AbortController();
    this.activeControllers.set(runId, ctrl);
    try {
      for (let i = startIndex; ; i += 1) {
        const detail = this.getRunDetail(runId);
        if (!detail || detail.run.status === 'aborted') return;
        const def = detail.run.context.workflowDef as WorkflowDefinition | undefined;
        if (!def || i >= def.stages.length) {
          this.store.workflows.upsertRun({
            ...detail.run,
            status: 'completed',
            currentStageIndex: def ? def.stages.length : i,
            updatedAt: nowIso(),
            finishedAt: nowIso(),
          });
          this.sse.broadcast('workflow_updated', { runId, status: 'completed' });
          return;
        }

        const stageDef = def.stages[i]!;
        const stageRec = detail.stages[i]!;
        const cfg = this.store.getConfig();
        const repoDir = detail.run.repoDir || cfg.writePolicy.defaultWorkspace;
        const maxAttempts = 1 + (stageDef.onFail === 'retry' ? stageDef.maxRetries : 0);

        let stagePassed = false;
        let lastOutput = '';
        let lastError: string | null = null;
        let gateEvidence: Record<string, unknown> | null = null;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (ctrl.signal.aborted) return;
          const target = this.resolveStageProvider(stageDef);
          const provider = this.providers.get(target.providerId);
          this.store.workflows.upsertRun({ ...detail.run, status: 'running', currentStageIndex: i, updatedAt: nowIso() });
          this.store.workflows.upsertStageRun({
            ...stageRec,
            resolvedProvider: target.providerId,
            status: 'running',
            attempts: attempt,
            startedAt: stageRec.startedAt || nowIso(),
          });
          this.sse.broadcast('workflow_updated', { runId, stageIndex: i, status: 'running', provider: target.providerId });

          const rendered = stageDef.promptTemplate
            .replace(/\{\{input\}\}/g, detail.run.inputPrompt)
            .replace(/\{\{prevOutput\}\}/g, String(detail.run.context.prevOutput || '(无前置输出)'));
          const skillPack = matchSkillsForContext({
            repoDir,
            text: `${rendered}\n${detail.run.inputPrompt}`,
            explicitIds: stageDef.skillIds,
            maxAuto: 1,
          });
          const feedback = String(detail.run.context.stageFeedback || '');
          const fullPrompt = [
            skillPack.promptBlock,
            rendered,
            feedback ? `【人工反馈修订】\n${feedback}` : '',
            lastError ? `【上次未过门禁，请修复】\n${lastError}` : '',
          ]
            .filter(Boolean)
            .join('\n\n');

          if (!provider) {
            lastError = `未找到可用 Provider: ${target.providerId}`;
            continue;
          }

          const res = await provider.runTurn({
            prompt: fullPrompt,
            cwd: repoDir,
            config: cfg,
            permissionTier: cfg.writePolicy.mode,
            model: target.model,
            signal: ctrl.signal,
          });

          recordTurnTelemetry(this.store, {
            sessionId: detail.run.sessionId,
            messageId: null,
            agentId: stageRec.agentId,
            providerId: target.providerId,
            model: res.model || target.model || '',
            debatePreset: `workflow:${def.id}`,
            ok: res.ok,
            durationMs: res.durationMs,
            promptChars: fullPrompt.length,
            replyChars: res.text.length,
            contextMode: 'full',
            contextChars: skillPack.promptBlock.length,
            estimatedFullChars: fullPrompt.length,
            nativeInputTokens: res.inputTokens ?? null,
            nativeOutputTokens: res.outputTokens ?? null,
            errorCode: res.ok ? null : res.error || `exit_${res.exitCode}`,
          });

          if (!res.ok) {
            lastError = res.error || '阶段执行失败';
            continue;
          }

          lastOutput = res.text;
          this.store.insertMessage({
            id: uid('msg'),
            channelId: 'general-hub',
            sessionId: detail.run.sessionId,
            senderId: stageRec.agentId.replace(/^pool:auto:/, '') || 'workflow',
            content: `**[Workflow · ${stageDef.name}]**\n\n${res.text}`,
            mentions: [],
            replyTo: null,
            threadId: null,
            hopCount: 0,
            roundNumber: i + 1,
            sourceTransport: 'workflow',
            payload: { workflowRunId: runId, stageId: stageDef.id, providerId: target.providerId },
            deliveries: [],
            createdAt: nowIso(),
          });

          if (stageDef.gate === 'manual_confirm' || stageDef.gate === 'plan_approval') {
            this.store.workflows.upsertStageRun({
              ...stageRec,
              resolvedProvider: target.providerId,
              status: 'awaiting_gate',
              attempts: attempt,
              outputSummary: lastOutput.slice(0, 1000),
              gateEvidence: { gate: stageDef.gate, pausedAt: nowIso() },
            });
            this.store.workflows.upsertRun({
              ...detail.run,
              status: 'awaiting_gate',
              currentStageIndex: i,
              context: { ...detail.run.context, prevOutput: lastOutput, stageFeedback: '' },
              updatedAt: nowIso(),
            });
            this.sse.broadcast('workflow_updated', { runId, stageIndex: i, status: 'awaiting_gate' });
            void dispatchApprovalRequiredWebhook(this.store, {
              kind: 'workflow_gate',
              targetId: runId,
              sessionId: detail.run.sessionId,
              title: `Workflow 门禁: ${def.name} · ${stageDef.name}`,
              summary: lastOutput.slice(0, 220),
              approveAction: 'approve_workflow',
              rejectAction: 'reject_workflow',
            }).catch(() => {});
            return;
          }

          if (stageDef.gate === 'verify_green') {
            const cmd = (stageDef.verifyCommand || 'npm test').trim();
            try {
              const vRun = await executeVerificationCommand({
                sessionId: detail.run.sessionId,
                command: cmd,
                cwd: repoDir,
                sessionWorkspaceDir: repoDir,
                config: cfg,
                timeoutMs: 120_000,
                signal: ctrl.signal,
              });
              this.store.addVerificationRun(vRun);
              gateEvidence = {
                gate: 'verify_green',
                command: cmd,
                ok: vRun.ok,
                exitCode: vRun.exitCode,
                durationMs: vRun.durationMs,
                output: [vRun.stdout, vRun.stderr].filter(Boolean).join('\n').slice(0, 800),
              };
              if (!vRun.ok) {
                lastError = `验证命令失败 (exit ${vRun.exitCode})`;
                continue;
              }
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
              gateEvidence = { gate: 'verify_green', command: cmd, ok: false, error: lastError };
              continue;
            }
          }

          stagePassed = true;
          break;
        }

        const refreshed = this.store.workflows.getRun(runId);
        if (!refreshed || refreshed.status === 'aborted') return;

        if (!stagePassed) {
          this.store.workflows.upsertStageRun({
            ...stageRec,
            status: 'failed',
            outputSummary: lastOutput.slice(0, 600) || null,
            gateEvidence: gateEvidence || { error: lastError },
            finishedAt: nowIso(),
          });
          this.store.workflows.upsertRun({
            ...refreshed,
            status: 'failed',
            error: lastError || `阶段 ${stageDef.name} 失败`,
            updatedAt: nowIso(),
            finishedAt: nowIso(),
          });
          this.sse.broadcast('workflow_updated', { runId, stageIndex: i, status: 'failed' });
          return;
        }

        this.store.workflows.upsertStageRun({
          ...stageRec,
          status: 'passed',
          outputSummary: lastOutput.slice(0, 1000),
          gateEvidence: gateEvidence || { gate: stageDef.gate, ok: true },
          finishedAt: nowIso(),
        });
        this.store.workflows.upsertRun({
          ...refreshed,
          currentStageIndex: i + 1,
          context: { ...refreshed.context, prevOutput: lastOutput, stageFeedback: '' },
          updatedAt: nowIso(),
        });
        this.sse.broadcast('workflow_updated', { runId, stageIndex: i, status: 'passed' });
      }
    } finally {
      this.activeControllers.delete(runId);
    }
  }
}
