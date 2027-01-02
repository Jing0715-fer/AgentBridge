import { z } from 'zod';
import {
  DebatePresetIdSchema,
  DeliveryStatusSchema,
  ExecutionEngineSchema,
  SessionModeIdSchema,
  SessionStatusSchema,
  WriteProposalKindSchema,
  WriteProposalStatusSchema,
} from './schemas-core.js';
export const BlackboardPinSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  text: z.string().min(1).max(400),
  kind: z.enum(['consensus', 'constraint', 'verification']).default('consensus'),
  by: z.string().default('you'),
  createdAt: z.string(),
});
export type BlackboardPin = z.infer<typeof BlackboardPinSchema>;

export const VerificationRunSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  command: z.string(),
  cwd: z.string(),
  exitCode: z.number().int(),
  ok: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean().default(false),
  at: z.string(),
});
export type VerificationRun = z.infer<typeof VerificationRunSchema>;

export const StateTransitionSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  fromStatus: z.string(),
  toStatus: z.string(),
  round: z.number().int().nonnegative(),
  maxRounds: z.number().int().positive(),
  speaker: z.string().nullable(),
  reason: z.string(),
  at: z.string(),
});
export type StateTransition = z.infer<typeof StateTransitionSchema>;

export const SessionDigestSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  goal: z.string(),
  debatePreset: z.string(),
  rounds: z.number().int().nonnegative(),
  maxRounds: z.number().int().positive(),
  participants: z.array(z.string()),
  consensusVotes: z.array(z.string()),
  consensus: z.array(z.string()),
  openDivergences: z.array(z.string()),
  actionItems: z.array(z.string()),
  verifiedChecks: z.array(
    z.object({
      command: z.string(),
      exitCode: z.number().int(),
      passed: z.boolean(),
      at: z.string(),
    })
  ),
  generatedAt: z.string(),
});
export type SessionDigest = z.infer<typeof SessionDigestSchema>;

export const SessionTaskStatusSchema = z.enum(['pending', 'running', 'completed', 'failed', 'skipped']);
export type SessionTaskStatus = z.infer<typeof SessionTaskStatusSchema>;

export const PendingPlanTaskSchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(160),
  description: z.string().max(1200).default(''),
  ownerAgent: z.string().min(1).max(40),
  dependsOn: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
});
export type PendingPlanTask = z.infer<typeof PendingPlanTaskSchema>;

export const PendingPlanSchema = z.object({
  summary: z.string().max(1600).default(''),
  tasks: z.array(PendingPlanTaskSchema).default([]),
  proposedBy: z.string(),
  proposedAt: z.string(),
  sourceMessageId: z.string().nullable().default(null),
});
export type PendingPlan = z.infer<typeof PendingPlanSchema>;

export const SessionTaskSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  title: z.string().min(1).max(160),
  description: z.string().max(1200).default(''),
  ownerAgent: z.string().min(1).max(40),
  dependsOn: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
  status: SessionTaskStatusSchema.default('pending'),
  resultSummary: z.string().default(''),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SessionTask = z.infer<typeof SessionTaskSchema>;

export const BlindBatchSchema = z.object({
  id: z.string(),
  round: z.number().int().positive(),
  expected: z.array(z.string()),
  received: z.array(z.string()),
  failed: z.array(z.string()),
  startedAt: z.string(),
  completedAt: z.string().nullable().default(null),
  kind: z.enum(['blind', 'task_dag']).optional(),
  taskMap: z.record(z.string(), z.string()).optional(),
});
export type BlindBatch = z.infer<typeof BlindBatchSchema>;

export const IsolationModeSchema = z.enum(['shared', 'git_worktree']);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

export const SessionWorktreeStatusSchema = z.enum(['active', 'merged', 'abandoned', 'removed']);
export type SessionWorktreeStatus = z.infer<typeof SessionWorktreeStatusSchema>;

export const SessionWorktreeSchema = z.object({
  baseRepoDir: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  baseCommit: z.string(),
  status: SessionWorktreeStatusSchema,
  createdAt: z.string(),
});
export type SessionWorktree = z.infer<typeof SessionWorktreeSchema>;

export const BudgetPolicySchema = z.object({
  maxTotalDurationSec: z.number().int().min(30).max(7200).default(900),
  maxEstimatedTokens: z.number().int().min(2000).max(2_000_000).default(150_000),
  maxConsecutiveFailures: z.number().int().min(1).max(10).default(3),
  maxEstimatedUsd: z.number().min(0.01).max(1000).default(5),
});
export type BudgetPolicy = z.infer<typeof BudgetPolicySchema>;

export const DEFAULT_BUDGET_POLICY: BudgetPolicy = {
  maxTotalDurationSec: 900,
  maxEstimatedTokens: 150_000,
  maxConsecutiveFailures: 3,
  maxEstimatedUsd: 5,
};

export const VisualVerifyConfigSchema = z.object({
  enabled: z.boolean().default(false),
  url: z.string().default(''),
  viewportWidth: z.number().int().min(320).max(2560).default(1440),
  viewportHeight: z.number().int().min(480).max(2160).default(900),
  assertSelectors: z.array(z.string().min(1).max(200)).max(20).default([]),
  maskSelectors: z.array(z.string().min(1).max(200)).max(20).default([]),
  previewCmd: z.string().max(400).default(''),
  previewReadyTimeoutMs: z.number().int().min(1_500).max(60_000).default(12_000),
  pinnedBaselineRunId: z.string().nullable().optional(),
  forbidConsoleErrors: z.boolean().default(true),
  forbidHorizontalOverflow: z.boolean().default(true),
  compareBaseline: z.boolean().default(true),
  diffThreshold: z.number().min(0).max(1).default(0.02),
  waitAfterLoadMs: z.number().int().min(0).max(10_000).default(300),
  timeoutMs: z.number().int().min(3_000).max(60_000).default(20_000),
  pythonBin: z.string().default(''),
});
export type VisualVerifyConfig = z.infer<typeof VisualVerifyConfigSchema>;

export const VisualVerifyRunSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  url: z.string(),
  viewport: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  ok: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  screenshotPath: z.string().nullable().default(null),
  baselineRunId: z.string().nullable().optional(),
  diffPath: z.string().nullable().optional(),
  diffRatio: z.number().min(0).max(1).nullable().optional(),
  diffPixels: z.number().int().nonnegative().nullable().optional(),
  consoleErrors: z.array(z.string()).default([]),
  pageErrors: z.array(z.string()).default([]),
  missingSelectors: z.array(z.string()).default([]),
  horizontalOverflowPx: z.number().int().nonnegative().default(0),
  summary: z.string().default(''),
  reviewerPrompt: z.string().default(''),
  at: z.string(),
});
export type VisualVerifyRun = z.infer<typeof VisualVerifyRunSchema>;

export const SessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  autoTitle: z.boolean().default(true),
  goal: z.string().default(''),
  workspaceDir: z.string().default(''),
  channelId: z.string().default('general-hub'),
  participants: z.array(z.string()).min(1),
  sessionMode: SessionModeIdSchema.default('multi_agent'),
  geminiModel: z.string().default('Helium'),
  geminiMode: z.enum(['task', 'chat']).default('task'),
  systemPrompt: z.string().default(''),
  mode: z.enum(['manual_mcp', 'unattended']).default('unattended'),
  executionEngine: ExecutionEngineSchema.default('autonomous'),
  debatePreset: DebatePresetIdSchema.default('balanced'),
  autoVerifyCmd: z.string().default(''),
  requireVerifyBeforeConsensus: z.boolean().default(false),
  silentContract: z.boolean().default(false),
  maxRounds: z.number().int().min(1).max(30).default(6),
  currentRound: z.number().int().min(0).default(0),
  cooldownSec: z.number().int().min(1).max(120).default(3),
  status: SessionStatusSchema.default('idle'),
  currentSpeaker: z.string().nullable().default(null),
  turnEpoch: z.number().int().nonnegative().default(0),
  stepOnly: z.boolean().default(false),
  consecutiveErrors: z.number().int().nonnegative().default(0),
  consensusVotes: z.array(z.string()).default([]),
  consensusScores: z.record(z.string(), z.number()).default({}),
  providerThreads: z.record(z.string(), z.string()).default({}),
  geminiConversationUrl: z.string().nullable().default(null),
  geminiPromptInjectedAt: z.string().nullable().default(null),
  agentCursors: z
    .record(
      z.string(),
      z.object({
        lastMessageId: z.string(),
        lastCreatedAt: z.string(),
        updatedAt: z.string(),
      })
    )
    .default({}),
  activeBlindBatch: BlindBatchSchema.nullable().default(null),
  lastAutoVerifyFingerprint: z.string().nullable().default(null),
  forkedFromSessionId: z.string().nullable().default(null),
  forkedAtMessageId: z.string().nullable().default(null),
  digest: SessionDigestSchema.nullable().default(null),
  isolationMode: IsolationModeSchema.default('shared'),
  worktree: SessionWorktreeSchema.nullable().default(null),
  budgetPolicy: BudgetPolicySchema.default(DEFAULT_BUDGET_POLICY),
  visualVerify: VisualVerifyConfigSchema.nullable().optional(),
  requirePlanApproval: z.boolean().optional(),
  pendingPlan: PendingPlanSchema.nullable().optional(),
  parentSessionId: z.string().nullable().optional(),
  depth: z.number().int().min(0).max(1).optional(),
  allowAutoSpawnSubsessions: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Session = z.infer<typeof SessionSchema>;

export const DeliverySchema = z.object({
  id: z.string(),
  messageId: z.string(),
  targetAgentId: z.string(),
  transport: z.string(),
  status: DeliveryStatusSchema,
  durationMs: z.number().int().nonnegative().nullable().default(null),
  error: z.string().nullable().default(null),
  at: z.string(),
});
export type Delivery = z.infer<typeof DeliverySchema>;

export const MessageSchema = z.object({
  id: z.string(),
  channelId: z.string(),
  sessionId: z.string().nullable(),
  senderId: z.string(),
  content: z.string(),
  mentions: z.array(z.string()).default([]),
  replyTo: z.string().nullable().default(null),
  threadId: z.string().nullable().default(null),
  hopCount: z.number().int().nonnegative().default(0),
  roundNumber: z.number().int().nonnegative().nullable().default(null),
  sourceTransport: z.string().default('web'),
  payload: z.record(z.string(), z.unknown()).nullable().default(null),
  deliveries: z.array(DeliverySchema).default([]),
  createdAt: z.string(),
});
export type Message = z.infer<typeof MessageSchema>;

export const DiffSummarySchema = z.object({
  isNewFile: z.boolean(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  hunks: z.number().int().nonnegative(),
  truncated: z.boolean(),
  diffText: z.string(),
});
export type DiffSummary = z.infer<typeof DiffSummarySchema>;

export const WriteProposalSchema = z.object({
  id: z.string(),
  sessionId: z.string().nullable().default(null),
  messageId: z.string().nullable().default(null),
  requestedBy: z.string(),
  targetPath: z.string(),
  sourcePath: z.string().nullable().default(null),
  kind: WriteProposalKindSchema.default('overwrite'),
  status: WriteProposalStatusSchema.default('pending'),
  sizeBytes: z.number().int().nonnegative().default(0),
  bytesWritten: z.number().int().nonnegative().default(0),
  existsBefore: z.boolean().default(false),
  preWriteSha256: z.string().nullable().default(null),
  postWriteSha256: z.string().nullable().default(null),
  backupBlobId: z.string().nullable().default(null),
  contentBlobId: z.string().nullable().default(null),
  preview: z.string().default(''),
  diff: DiffSummarySchema.nullable().default(null),
  reason: z.string().default(''),
  rejectReason: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  resolvedBy: z.string().nullable().default(null),
  createdAt: z.string(),
  resolvedAt: z.string().nullable().default(null),
  rolledBackAt: z.string().nullable().default(null),
});
export type WriteProposal = z.infer<typeof WriteProposalSchema>;
