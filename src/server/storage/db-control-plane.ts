import type { DatabaseSync } from 'node:sqlite';
import {
  BudgetPolicySchema,
  DEFAULT_BUDGET_POLICY,
  type BudgetPolicy,
  type ControlPlaneEvent,
  type DeliveryRecord,
  type IsolationMode,
  type RegisteredWorkspace,
  type TriggerRule,
} from '../../shared/schemas.js';
import { normalizeWorkspaceKey, nowIso, safeJsonParse, uid } from '../utils/ids.js';

export class ControlPlaneRepo {
  constructor(private readonly db: DatabaseSync) {}

  addDeliveryRecord(input: Omit<DeliveryRecord, 'id' | 'createdAt'>): DeliveryRecord {
    const rec: DeliveryRecord = {
      id: uid('dlv'),
      createdAt: nowIso(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO delivery_records(
          id, session_id, kind, repo_dir, branch_name, commit_hash, pr_url,
          title, verified, allow_unverified, files_json, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.sessionId,
        rec.kind,
        rec.repoDir,
        rec.branchName,
        rec.commitHash,
        rec.prUrl,
        rec.title,
        rec.verified ? 1 : 0,
        rec.allowUnverified ? 1 : 0,
        JSON.stringify(rec.files || []),
        rec.createdAt
      );
    return rec;
  }

  listDeliveryRecords(opts: { sessionId?: string; limit?: number } = {}): DeliveryRecord[] {
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
    const rows = (
      opts.sessionId
        ? this.db
            .prepare('SELECT * FROM delivery_records WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
            .all(opts.sessionId, limit)
        : this.db.prepare('SELECT * FROM delivery_records ORDER BY created_at DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      kind: String(r.kind) as DeliveryRecord['kind'],
      repoDir: String(r.repo_dir),
      branchName: String(r.branch_name),
      commitHash: r.commit_hash ? String(r.commit_hash) : null,
      prUrl: r.pr_url ? String(r.pr_url) : null,
      title: String(r.title || ''),
      verified: Boolean(r.verified),
      allowUnverified: Boolean(r.allow_unverified),
      files: safeJsonParse<string[]>(r.files_json as string, []),
      createdAt: String(r.created_at),
    }));
  }

  listRegisteredWorkspaces(): RegisteredWorkspace[] {
    const rows = this.db.prepare('SELECT * FROM workspaces ORDER BY updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      repoDir: String(r.repo_dir),
      defaultVerifyCmd: String(r.default_verify_cmd || 'npm test'),
      defaultPreset: String(r.default_preset || 'dev_pipeline') as RegisteredWorkspace['defaultPreset'],
      defaultIsolation: (r.default_isolation === 'shared' ? 'shared' : 'git_worktree') as IsolationMode,
      enabled: Boolean(r.enabled),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getRegisteredWorkspace(id: string): RegisteredWorkspace | null {
    return this.listRegisteredWorkspaces().find((w) => w.id === id) ?? null;
  }

  findRegisteredWorkspaceByRepoDir(repoDir: string): RegisteredWorkspace | null {
    const key = normalizeWorkspaceKey(repoDir);
    return this.listRegisteredWorkspaces().find((w) => normalizeWorkspaceKey(w.repoDir) === key) ?? null;
  }

  upsertRegisteredWorkspace(w: RegisteredWorkspace): RegisteredWorkspace {
    this.db
      .prepare(
        `INSERT INTO workspaces(
          id, name, repo_dir, default_verify_cmd, default_preset, default_isolation, enabled, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          repo_dir = excluded.repo_dir,
          default_verify_cmd = excluded.default_verify_cmd,
          default_preset = excluded.default_preset,
          default_isolation = excluded.default_isolation,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`
      )
      .run(
        w.id,
        w.name,
        w.repoDir,
        w.defaultVerifyCmd,
        w.defaultPreset,
        w.defaultIsolation,
        w.enabled ? 1 : 0,
        w.createdAt,
        w.updatedAt
      );
    return w;
  }

  deleteRegisteredWorkspace(id: string): boolean {
    const res = this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  listTriggerRules(workspaceId?: string): TriggerRule[] {
    const rows = (
      workspaceId
        ? this.db.prepare('SELECT * FROM trigger_rules WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId)
        : this.db.prepare('SELECT * FROM trigger_rules ORDER BY created_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      workspaceId: String(r.workspace_id),
      kind: String(r.kind) as TriggerRule['kind'],
      eventFilter: String(r.event_filter || ''),
      verifyCmd: String(r.verify_cmd || ''),
      preset: String(r.preset || 'dev_pipeline') as TriggerRule['preset'],
      participants: safeJsonParse<string[]>(r.participants_json as string, ['gemini', 'codex', 'workbuddy']),
      autoStart: Boolean(r.auto_start),
      cooldownSec: Number(r.cooldown_sec || 600),
      budgetPolicy: BudgetPolicySchema.parse(
        safeJsonParse<Partial<BudgetPolicy>>(r.budget_policy_json as string, DEFAULT_BUDGET_POLICY)
      ),
      enabled: Boolean(r.enabled),
      lastTriggeredAt: r.last_triggered_at ? String(r.last_triggered_at) : null,
      triggerCount: Number(r.trigger_count || 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getTriggerRule(id: string): TriggerRule | null {
    return this.listTriggerRules().find((r) => r.id === id) ?? null;
  }

  upsertTriggerRule(rule: TriggerRule): TriggerRule {
    const budget = BudgetPolicySchema.parse(rule.budgetPolicy ?? DEFAULT_BUDGET_POLICY);
    this.db
      .prepare(
        `INSERT INTO trigger_rules(
          id, name, workspace_id, kind, event_filter, verify_cmd, preset, participants_json,
          auto_start, cooldown_sec, budget_policy_json, enabled, last_triggered_at, trigger_count,
          created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          workspace_id = excluded.workspace_id,
          kind = excluded.kind,
          event_filter = excluded.event_filter,
          verify_cmd = excluded.verify_cmd,
          preset = excluded.preset,
          participants_json = excluded.participants_json,
          auto_start = excluded.auto_start,
          cooldown_sec = excluded.cooldown_sec,
          budget_policy_json = excluded.budget_policy_json,
          enabled = excluded.enabled,
          last_triggered_at = excluded.last_triggered_at,
          trigger_count = excluded.trigger_count,
          updated_at = excluded.updated_at`
      )
      .run(
        rule.id,
        rule.name,
        rule.workspaceId,
        rule.kind,
        rule.eventFilter,
        rule.verifyCmd,
        rule.preset,
        JSON.stringify(rule.participants),
        rule.autoStart ? 1 : 0,
        rule.cooldownSec,
        JSON.stringify(budget),
        rule.enabled ? 1 : 0,
        rule.lastTriggeredAt,
        rule.triggerCount,
        rule.createdAt,
        rule.updatedAt
      );
    return rule;
  }

  deleteTriggerRule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM trigger_rules WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  addControlPlaneEvent(input: Omit<ControlPlaneEvent, 'id' | 'createdAt'>): ControlPlaneEvent {
    const ev: ControlPlaneEvent = {
      id: uid('cpe'),
      createdAt: nowIso(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO control_plane_events(
          id, workspace_id, rule_id, kind, dedupe_key, status, summary, session_id, payload_json, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ev.id,
        ev.workspaceId,
        ev.ruleId,
        ev.kind,
        ev.dedupeKey,
        ev.status,
        ev.summary,
        ev.sessionId,
        ev.payload ? JSON.stringify(ev.payload) : null,
        ev.createdAt
      );
    this.db
      .prepare(
        'DELETE FROM control_plane_events WHERE id NOT IN (SELECT id FROM control_plane_events ORDER BY created_at DESC LIMIT 500)'
      )
      .run();
    return ev;
  }

  listControlPlaneEvents(limit = 100): ControlPlaneEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM control_plane_events ORDER BY created_at DESC LIMIT ?')
      .all(Math.min(500, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: r.workspace_id ? String(r.workspace_id) : null,
      ruleId: r.rule_id ? String(r.rule_id) : null,
      kind: String(r.kind) as ControlPlaneEvent['kind'],
      dedupeKey: String(r.dedupe_key),
      status: String(r.status) as ControlPlaneEvent['status'],
      summary: String(r.summary),
      sessionId: r.session_id ? String(r.session_id) : null,
      payload: safeJsonParse<Record<string, unknown> | null>(r.payload_json as string, null),
      createdAt: String(r.created_at),
    }));
  }

  hasRecentControlPlaneDedupeKey(dedupeKey: string, windowMs = 10 * 60 * 1000): boolean {
    if (!dedupeKey) return false;
    const cutoff = new Date(Date.now() - windowMs).toISOString();
    const row = this.db
      .prepare(
        "SELECT id FROM control_plane_events WHERE dedupe_key = ? AND status = 'triggered' AND created_at >= ? LIMIT 1"
      )
      .get(dedupeKey, cutoff) as { id?: string } | undefined;
    return Boolean(row?.id);
  }
}
