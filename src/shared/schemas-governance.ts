import { z } from 'zod';
import { DebatePresetIdSchema } from './schemas-core.js';
import { BudgetPolicySchema, DEFAULT_BUDGET_POLICY, IsolationModeSchema } from './schemas-session.js';
export const LedgerCategorySchema = z.enum(['architecture', 'pitfall', 'convention', 'decision']);
export type LedgerCategory = z.infer<typeof LedgerCategorySchema>;

export const LedgerEntrySchema = z.object({
  id: z.string(),
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(600),
  category: LedgerCategorySchema.optional(),
  tags: z.array(z.string()).default([]),
  workspaceDir: z.string().default(''),
  workspaceKey: z.string().default('global'),
  sourceSessionId: z.string().nullable().default(null),
  active: z.boolean().default(true),
  createdAt: z.string(),
});
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

export const ArenaRecordSchema = z.object({
  id: z.string(),
  sourceSessionId: z.string(),
  goal: z.string(),
  branchASessionId: z.string(),
  branchALabel: z.string(),
  branchBSessionId: z.string(),
  branchBLabel: z.string(),
  winner: z.enum(['A', 'B', 'tie']).nullable().default(null),
  notes: z.string().default(''),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ArenaRecord = z.infer<typeof ArenaRecordSchema>;

export const WatchdogSchema = z.object({
  id: z.string(),
  name: z.string(),
  workspaceDir: z.string(),
  command: z.string(),
  intervalSec: z.number().int().min(60).max(86400).default(300),
  enabled: z.boolean().default(true),
  runCount: z.number().int().nonnegative().default(0),
  failCount: z.number().int().nonnegative().default(0),
  lastRunAt: z.string().nullable().default(null),
  lastOk: z.boolean().nullable().default(null),
  lastExitCode: z.number().int().nullable().default(null),
  lastDurationMs: z.number().int().nullable().default(null),
  lastOutput: z.string().default(''),
  createdAt: z.string(),
});
export type Watchdog = z.infer<typeof WatchdogSchema>;

export const TraceEventSchema = z.object({
  id: z.string(),
  level: z.enum(['info', 'warn', 'error']).default('info'),
  sessionId: z.string().nullable().default(null),
  messageId: z.string().nullable().default(null),
  senderId: z.string().nullable().default(null),
  targetId: z.string().nullable().default(null),
  summary: z.string(),
  timestamp: z.string(),
});
export type TraceEvent = z.infer<typeof TraceEventSchema>;

export const BehaviorEventSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  action: z.string(),
  channelId: z.string().nullable().default(null),
  sessionId: z.string().nullable().default(null),
  targetId: z.string().nullable().default(null),
  level: z.enum(['info', 'warn', 'error']).default('info'),
  detail: z.string(),
  meta: z.record(z.string(), z.unknown()).nullable().default(null),
  timestamp: z.string(),
});
export type BehaviorEvent = z.infer<typeof BehaviorEventSchema>;

export const ContextStatsSchema = z.object({
  mode: z.enum(['empty', 'git_diff_only', 'delta', 'full_window']),
  hasBrief: z.boolean(),
  hasGitDiff: z.boolean(),
  includedCount: z.number().int().nonnegative(),
  totalSessionMessages: z.number().int().nonnegative(),
  foldedBlocks: z.number().int().nonnegative(),
  contextChars: z.number().int().nonnegative(),
  estimatedFullChars: z.number().int().nonnegative(),
});
export type ContextStats = z.infer<typeof ContextStatsSchema>;

export const TelemetryEventSchema = z.object({
  id: z.string(),
  sessionId: z.string().nullable(),
  agentId: z.string(),
  providerId: z.string(),
  ok: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  contextMode: z.string().default('empty'),
  contextChars: z.number().int().nonnegative().default(0),
  estimatedFullChars: z.number().int().nonnegative().default(0),
  inputTokens: z.number().int().nonnegative().nullable().default(null),
  outputTokens: z.number().int().nonnegative().nullable().default(null),
  errorCode: z.string().nullable().default(null),
  createdAt: z.string(),
});
export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;

export const ActiveTurnSchema = z.object({
  turnId: z.string(),
  sessionId: z.string().nullable(),
  agentId: z.string(),
  providerId: z.string(),
  roundNumber: z.number().int().nullable(),
  startedAt: z.string(),
  streamPreview: z.string().default(''),
  statusText: z.string().default('Thinking...'),
});
export type ActiveTurn = z.infer<typeof ActiveTurnSchema>;

// ==================== v3.1: TELEMETRY, DELIVERY & CONTROL PLANE ====================

export const TurnTelemetrySchema = z.object({
  id: z.string(),
  sessionId: z.string().nullable(),
  messageId: z.string().nullable().default(null),
  agentId: z.string(),
  providerId: z.string(),
  model: z.string().default(''),
  debatePreset: z.string().default('balanced'),
  durationMs: z.number().int().nonnegative(),
  promptChars: z.number().int().nonnegative().default(0),
  replyChars: z.number().int().nonnegative().default(0),
  estInputTokens: z.number().int().nonnegative().default(0),
  estOutputTokens: z.number().int().nonnegative().default(0),
  estimated: z.boolean().default(true),
  contextSavedChars: z.number().int().nonnegative().default(0),
  verifyPassed: z.boolean().nullable().default(null),
  createdAt: z.string(),
});
export type TurnTelemetry = z.infer<typeof TurnTelemetrySchema>;

export const DeliveryRecordSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  kind: z.enum(['commit', 'pr_draft', 'worktree_merge']),
  repoDir: z.string(),
  branchName: z.string(),
  commitHash: z.string().nullable().default(null),
  prUrl: z.string().nullable().default(null),
  title: z.string().default(''),
  verified: z.boolean().default(false),
  allowUnverified: z.boolean().default(false),
  files: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type DeliveryRecord = z.infer<typeof DeliveryRecordSchema>;

export const RegisteredWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  repoDir: z.string().min(1),
  defaultVerifyCmd: z.string().default('npm test'),
  defaultPreset: DebatePresetIdSchema.default('dev_pipeline'),
  defaultIsolation: IsolationModeSchema.default('git_worktree'),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RegisteredWorkspace = z.infer<typeof RegisteredWorkspaceSchema>;

export const TriggerKindSchema = z.enum(['cron_verify', 'git_hook', 'webhook']);
export type TriggerKind = z.infer<typeof TriggerKindSchema>;

export const TriggerRuleSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  workspaceId: z.string(),
  kind: TriggerKindSchema,
  eventFilter: z.string().default(''),
  verifyCmd: z.string().default(''),
  preset: DebatePresetIdSchema.default('dev_pipeline'),
  participants: z.array(z.string()).default(['gemini', 'codex', 'workbuddy']),
  autoStart: z.boolean().default(false),
  cooldownSec: z.number().int().min(60).max(86400).default(600),
  budgetPolicy: BudgetPolicySchema.default(DEFAULT_BUDGET_POLICY),
  enabled: z.boolean().default(true),
  lastTriggeredAt: z.string().nullable().default(null),
  triggerCount: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TriggerRule = z.infer<typeof TriggerRuleSchema>;

export const ControlPlaneEventSchema = z.object({
  id: z.string(),
  workspaceId: z.string().nullable().default(null),
  ruleId: z.string().nullable().default(null),
  kind: TriggerKindSchema,
  dedupeKey: z.string(),
  status: z.enum(['triggered', 'ignored_loop_guard', 'ignored_cooldown', 'ignored_concurrency', 'ignored_duplicate', 'ignored_no_rule', 'failed']),
  summary: z.string(),
  sessionId: z.string().nullable().default(null),
  payload: z.record(z.string(), z.unknown()).nullable().default(null),
  createdAt: z.string(),
});
export type ControlPlaneEvent = z.infer<typeof ControlPlaneEventSchema>;

// ==================== v3.2: FAILURE SNAPSHOTS & PITFALL MEMORY ====================

export const FailureSnapshotSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  round: z.number().int().nonnegative(),
  reason: z.string(),
  gitHead: z.string().nullable().default(null),
  dirtyDiff: z.string().default(''),
  verifyRunId: z.string().nullable().default(null),
  errorSignature: z.string().default(''),
  errorExcerpt: z.string().default(''),
  createdAt: z.string(),
});
export type FailureSnapshot = z.infer<typeof FailureSnapshotSchema>;

export const PitfallEntrySchema = z.object({
  id: z.string(),
  repoKey: z.string(),
  sessionId: z.string().nullable().default(null),
  errorSignature: z.string(),
  command: z.string().default(''),
  symptom: z.string(),
  fixSummary: z.string(),
  files: z.array(z.string()).default([]),
  hitCount: z.number().int().positive().default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PitfallEntry = z.infer<typeof PitfallEntrySchema>;

// ==================== v4.1: PROVIDER CIRCUIT BREAKER & EXTERNAL MCP REGISTRY ====================

export const CircuitStateSchema = z.enum(['closed', 'open', 'half_open']);
export type CircuitState = z.infer<typeof CircuitStateSchema>;

export const ProviderCircuitStatusSchema = z.object({
  providerId: z.string(),
  state: CircuitStateSchema,
  consecutiveFailures: z.number().int().nonnegative(),
  openedAt: z.string().nullable(),
  nextRetryAt: z.string().nullable(),
  lastError: z.string().nullable(),
  totalTrips: z.number().int().nonnegative(),
  totalFailovers: z.number().int().nonnegative(),
});
export type ProviderCircuitStatus = z.infer<typeof ProviderCircuitStatusSchema>;

export const ExternalMcpTransportSchema = z.enum(['stdio', 'streamable_http']);
export type ExternalMcpTransport = z.infer<typeof ExternalMcpTransportSchema>;

export const ExternalMcpToolSummarySchema = z.object({
  name: z.string(),
  description: z.string().default(''),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});
export type ExternalMcpToolSummary = z.infer<typeof ExternalMcpToolSummarySchema>;

export const ExternalMcpServerSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  transport: ExternalMcpTransportSchema,
  command: z.string().default(''),
  args: z.array(z.string()).default([]),
  url: z.string().default(''),
  enabled: z.boolean().default(true),
  readOnly: z.boolean().default(true),
  lastStatus: z.enum(['unknown', 'online', 'error']).default('unknown'),
  lastError: z.string().nullable().default(null),
  cachedTools: z.array(ExternalMcpToolSummarySchema).default([]),
  lastProbedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ExternalMcpServer = z.infer<typeof ExternalMcpServerSchema>;
