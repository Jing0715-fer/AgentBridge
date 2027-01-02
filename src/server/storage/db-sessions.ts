import type { DatabaseSync } from 'node:sqlite';
import {
  BudgetPolicySchema,
  DEFAULT_BUDGET_POLICY,
  PendingPlanSchema,
  VisualVerifyConfigSchema,
  type BudgetPolicy,
  type IsolationMode,
  type PendingPlan,
  type Session,
  type SessionTask,
  type SessionWorktree,
  type VisualVerifyConfig,
} from '../../shared/schemas.js';
import { nowIso, safeJsonParse } from '../utils/ids.js';

/**
 * Modular repository owning sessions, session_tasks (v4.1 Task DAG), and session_worktrees.
 */
export class SessionsRepo {
  constructor(private readonly db: DatabaseSync) {}

  private mapSessionRow(r: Record<string, unknown>): Session {
    const rawPending = safeJsonParse<unknown>(r.pending_plan_json as string, null);
    const parsedPending = rawPending ? PendingPlanSchema.safeParse(rawPending) : null;
    return {
      id: String(r.id),
      title: String(r.title),
      autoTitle: Boolean(r.auto_title),
      goal: String(r.goal || ''),
      workspaceDir: String(r.workspace_dir || ''),
      channelId: String(r.channel_id || 'general-hub'),
      participants: safeJsonParse<string[]>(r.participants_json as string, ['gemini']),
      sessionMode: (r.session_mode as Session['sessionMode']) || 'multi_agent',
      geminiModel: String(r.gemini_model || 'Helium'),
      geminiMode: r.gemini_mode === 'chat' ? 'chat' : 'task',
      systemPrompt: String(r.system_prompt || ''),
      mode: r.mode === 'manual_mcp' ? 'manual_mcp' : 'unattended',
      executionEngine: (r.execution_engine as Session['executionEngine']) || 'autonomous',
      debatePreset: (r.debate_preset as Session['debatePreset']) || 'balanced',
      autoVerifyCmd: String(r.auto_verify_cmd || ''),
      requireVerifyBeforeConsensus: Boolean(r.require_verify_before_consensus),
      silentContract: Boolean(r.silent_contract),
      maxRounds: Number(r.max_rounds || 6),
      currentRound: Number(r.current_round || 0),
      cooldownSec: Number(r.cooldown_sec || 3),
      status: (r.status as Session['status']) || 'idle',
      currentSpeaker: r.current_speaker ? String(r.current_speaker) : null,
      turnEpoch: Number(r.turn_epoch || 0),
      stepOnly: Boolean(r.step_only),
      consecutiveErrors: Number(r.consecutive_errors || 0),
      consensusVotes: safeJsonParse<string[]>(r.consensus_votes_json as string, []),
      consensusScores: safeJsonParse<Record<string, number>>(r.consensus_scores_json as string, {}),
      providerThreads: safeJsonParse<Record<string, string>>(r.provider_threads_json as string, {}),
      geminiConversationUrl: r.gemini_conversation_url ? String(r.gemini_conversation_url) : null,
      geminiPromptInjectedAt: r.gemini_prompt_injected_at ? String(r.gemini_prompt_injected_at) : null,
      agentCursors: safeJsonParse<Session['agentCursors']>(r.agent_cursors_json as string, {}),
      activeBlindBatch: safeJsonParse<Session['activeBlindBatch']>(r.active_blind_batch_json as string, null),
      lastAutoVerifyFingerprint: r.last_auto_verify_fingerprint ? String(r.last_auto_verify_fingerprint) : null,
      forkedFromSessionId: r.forked_from_session_id ? String(r.forked_from_session_id) : null,
      forkedAtMessageId: r.forked_at_message_id ? String(r.forked_at_message_id) : null,
      digest: safeJsonParse<Session['digest']>(r.digest_json as string, null),
      isolationMode: (r.isolation_mode === 'git_worktree' ? 'git_worktree' : 'shared') as IsolationMode,
      worktree: safeJsonParse<SessionWorktree | null>(r.worktree_json as string, null),
      budgetPolicy: BudgetPolicySchema.parse(
        safeJsonParse<Partial<BudgetPolicy>>(r.budget_policy_json as string, DEFAULT_BUDGET_POLICY)
      ),
      visualVerify: r.visual_verify_json
        ? VisualVerifyConfigSchema.parse(
            safeJsonParse<Partial<VisualVerifyConfig>>(r.visual_verify_json as string, { enabled: false })
          )
        : null,
      requirePlanApproval: Boolean(r.require_plan_approval),
      pendingPlan: parsedPending && parsedPending.success ? parsedPending.data : null,
      parentSessionId: r.parent_session_id ? String(r.parent_session_id) : null,
      depth: Number(r.depth || 0),
      allowAutoSpawnSubsessions: r.allow_auto_spawn === undefined || r.allow_auto_spawn === null ? true : Boolean(r.allow_auto_spawn),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listSessions(): Session[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapSessionRow(r));
  }

  listChildSessions(parentSessionId: string): Session[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at ASC')
      .all(parentSessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionRow(r));
  }

  getSession(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSessionRow(row) : null;
  }

  upsertSession(s: Session): Session {
    const budget = BudgetPolicySchema.parse(s.budgetPolicy ?? DEFAULT_BUDGET_POLICY);
    const pendingPlan: PendingPlan | null = s.pendingPlan ? PendingPlanSchema.parse(s.pendingPlan) : null;
    this.db
      .prepare(
        `INSERT INTO sessions(
          id, title, auto_title, goal, workspace_dir, channel_id, participants_json,
          session_mode, gemini_model, gemini_mode, system_prompt, mode, execution_engine,
          debate_preset, auto_verify_cmd, require_verify_before_consensus, silent_contract, max_rounds,
          current_round, cooldown_sec, status, current_speaker, turn_epoch, step_only,
          consecutive_errors, consensus_votes_json, consensus_scores_json,
          provider_threads_json, gemini_conversation_url, gemini_prompt_injected_at,
          agent_cursors_json, active_blind_batch_json, last_auto_verify_fingerprint,
          forked_from_session_id, forked_at_message_id, digest_json,
          isolation_mode, worktree_json, budget_policy_json, visual_verify_json,
          require_plan_approval, pending_plan_json, parent_session_id, depth, allow_auto_spawn, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          auto_title = excluded.auto_title,
          goal = excluded.goal,
          workspace_dir = excluded.workspace_dir,
          channel_id = excluded.channel_id,
          participants_json = excluded.participants_json,
          session_mode = excluded.session_mode,
          gemini_model = excluded.gemini_model,
          gemini_mode = excluded.gemini_mode,
          system_prompt = excluded.system_prompt,
          mode = excluded.mode,
          execution_engine = excluded.execution_engine,
          debate_preset = excluded.debate_preset,
          auto_verify_cmd = excluded.auto_verify_cmd,
          require_verify_before_consensus = excluded.require_verify_before_consensus,
          silent_contract = excluded.silent_contract,
          max_rounds = excluded.max_rounds,
          current_round = excluded.current_round,
          cooldown_sec = excluded.cooldown_sec,
          status = excluded.status,
          current_speaker = excluded.current_speaker,
          turn_epoch = excluded.turn_epoch,
          step_only = excluded.step_only,
          consecutive_errors = excluded.consecutive_errors,
          consensus_votes_json = excluded.consensus_votes_json,
          consensus_scores_json = excluded.consensus_scores_json,
          provider_threads_json = excluded.provider_threads_json,
          gemini_conversation_url = excluded.gemini_conversation_url,
          gemini_prompt_injected_at = excluded.gemini_prompt_injected_at,
          agent_cursors_json = excluded.agent_cursors_json,
          active_blind_batch_json = excluded.active_blind_batch_json,
          last_auto_verify_fingerprint = excluded.last_auto_verify_fingerprint,
          forked_from_session_id = excluded.forked_from_session_id,
          forked_at_message_id = excluded.forked_at_message_id,
          digest_json = excluded.digest_json,
          isolation_mode = excluded.isolation_mode,
          worktree_json = excluded.worktree_json,
          budget_policy_json = excluded.budget_policy_json,
          visual_verify_json = excluded.visual_verify_json,
          require_plan_approval = excluded.require_plan_approval,
          pending_plan_json = excluded.pending_plan_json,
          parent_session_id = excluded.parent_session_id,
          depth = excluded.depth,
          allow_auto_spawn = excluded.allow_auto_spawn,
          updated_at = excluded.updated_at`
      )
      .run(
        s.id,
        s.title,
        s.autoTitle ? 1 : 0,
        s.goal,
        s.workspaceDir,
        s.channelId,
        JSON.stringify(s.participants),
        s.sessionMode,
        s.geminiModel,
        s.geminiMode,
        s.systemPrompt,
        s.mode,
        s.executionEngine,
        s.debatePreset,
        s.autoVerifyCmd,
        s.requireVerifyBeforeConsensus ? 1 : 0,
        s.silentContract ? 1 : 0,
        s.maxRounds,
        s.currentRound,
        s.cooldownSec,
        s.status,
        s.currentSpeaker,
        s.turnEpoch,
        s.stepOnly ? 1 : 0,
        s.consecutiveErrors,
        JSON.stringify(s.consensusVotes || []),
        JSON.stringify(s.consensusScores || {}),
        JSON.stringify(s.providerThreads || {}),
        s.geminiConversationUrl,
        s.geminiPromptInjectedAt,
        JSON.stringify(s.agentCursors || {}),
        s.activeBlindBatch ? JSON.stringify(s.activeBlindBatch) : null,
        s.lastAutoVerifyFingerprint,
        s.forkedFromSessionId,
        s.forkedAtMessageId,
        s.digest ? JSON.stringify(s.digest) : null,
        s.isolationMode || 'shared',
        s.worktree ? JSON.stringify(s.worktree) : null,
        JSON.stringify(budget),
        s.visualVerify ? JSON.stringify(VisualVerifyConfigSchema.parse(s.visualVerify)) : null,
        s.requirePlanApproval ? 1 : 0,
        pendingPlan ? JSON.stringify(pendingPlan) : null,
        s.parentSessionId ?? null,
        Number(s.depth ?? 0),
        s.allowAutoSpawnSubsessions === false ? 0 : 1,
        s.createdAt,
        s.updatedAt
      );
    return s;
  }

  deleteSessionRows(id: string): boolean {
    this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM arenas WHERE branch_a_session_id = ? OR branch_b_session_id = ?').run(id, id);
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  // ==================== SESSION TASKS (v4.1 Task DAG) ====================

  private mapTaskRow(r: Record<string, unknown>): SessionTask {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      title: String(r.title),
      description: String(r.description || ''),
      ownerAgent: String(r.owner_agent),
      dependsOn: safeJsonParse<string[]>(r.depends_on_json as string, []),
      files: safeJsonParse<string[]>(r.files_json as string, []),
      status: (r.status as SessionTask['status']) || 'pending',
      resultSummary: String(r.result_summary || ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listSessionTasks(sessionId: string): SessionTask[] {
    const rows = this.db
      .prepare('SELECT * FROM session_tasks WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  getSessionTask(sessionId: string, taskId: string): SessionTask | null {
    const row = this.db
      .prepare('SELECT * FROM session_tasks WHERE session_id = ? AND id = ?')
      .get(sessionId, taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTaskRow(row) : null;
  }

  upsertSessionTask(task: SessionTask): SessionTask {
    const ts = task.updatedAt || nowIso();
    this.db
      .prepare(
        `INSERT INTO session_tasks(
          id, session_id, title, description, owner_agent, depends_on_json, files_json,
          status, result_summary, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          owner_agent = excluded.owner_agent,
          depends_on_json = excluded.depends_on_json,
          files_json = excluded.files_json,
          status = excluded.status,
          result_summary = excluded.result_summary,
          updated_at = excluded.updated_at`
      )
      .run(
        task.id,
        task.sessionId,
        task.title,
        task.description || '',
        task.ownerAgent.toLowerCase(),
        JSON.stringify(task.dependsOn || []),
        JSON.stringify(task.files || []),
        task.status,
        task.resultSummary || '',
        task.createdAt,
        ts
      );
    return { ...task, updatedAt: ts };
  }

  deleteSessionTask(sessionId: string, taskId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM session_tasks WHERE session_id = ? AND id = ?')
      .run(sessionId, taskId);
    return Number(res.changes || 0) > 0;
  }

  clearSessionTasks(sessionId: string): void {
    this.db.prepare('DELETE FROM session_tasks WHERE session_id = ?').run(sessionId);
  }

  // ==================== SESSION WORKTREES ====================

  upsertSessionWorktree(sessionId: string, wt: SessionWorktree): SessionWorktree {
    this.db
      .prepare(
        `INSERT INTO session_worktrees(
          session_id, base_repo_dir, worktree_path, branch_name, base_commit, status, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          base_repo_dir = excluded.base_repo_dir,
          worktree_path = excluded.worktree_path,
          branch_name = excluded.branch_name,
          base_commit = excluded.base_commit,
          status = excluded.status`
      )
      .run(sessionId, wt.baseRepoDir, wt.worktreePath, wt.branchName, wt.baseCommit, wt.status, wt.createdAt);
    return wt;
  }

  getSessionWorktree(sessionId: string): (SessionWorktree & { sessionId: string }) | null {
    const r = this.db.prepare('SELECT * FROM session_worktrees WHERE session_id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      sessionId: String(r.session_id),
      baseRepoDir: String(r.base_repo_dir),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      baseCommit: String(r.base_commit),
      status: String(r.status) as SessionWorktree['status'],
      createdAt: String(r.created_at),
    };
  }

  listSessionWorktrees(status?: SessionWorktree['status']): Array<SessionWorktree & { sessionId: string }> {
    const rows = (
      status
        ? this.db.prepare('SELECT * FROM session_worktrees WHERE status = ? ORDER BY created_at DESC').all(status)
        : this.db.prepare('SELECT * FROM session_worktrees ORDER BY created_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      baseRepoDir: String(r.base_repo_dir),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      baseCommit: String(r.base_commit),
      status: String(r.status) as SessionWorktree['status'],
      createdAt: String(r.created_at),
    }));
  }

  deleteSessionWorktree(sessionId: string): boolean {
    const res = this.db.prepare('DELETE FROM session_worktrees WHERE session_id = ?').run(sessionId);
    return Number(res.changes || 0) > 0;
  }
}
