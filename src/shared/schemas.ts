import { z } from 'zod';

// ==================== ENUMS & PRIMITIVES ====================

export const PermissionTierSchema = z.enum([
  'read_only',
  'approval_required',
  'auto_allow_workspace',
  'full_access',
]);
export type PermissionTier = z.infer<typeof PermissionTierSchema>;

export const SessionStatusSchema = z.enum([
  'idle',
  'running',
  'waiting_agent',
  'awaiting_approval',
  'verifying',
  'paused',
  'completed',
  'stopped',
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const OrchestrationModeSchema = z.enum([
  'round_robin',
  'parallel_blind',
  'dynamic_router',
  'manual',
]);
export type OrchestrationMode = z.infer<typeof OrchestrationModeSchema>;

export const ExecutionEngineSchema = z.enum([
  'autonomous',
  'parallel_blind',
  'dynamic_router',
  'mcp_inbox',
  'bridge_push',
  'sandbox',
]);
export type ExecutionEngine = z.infer<typeof ExecutionEngineSchema>;

export const DebatePresetIdSchema = z.enum([
  'balanced',
  'red_blue',
  'code_review',
  'feasibility_audit',
  'dev_pipeline',
]);
export type DebatePresetId = z.infer<typeof DebatePresetIdSchema>;

export const SessionModeIdSchema = z.enum([
  'multi_agent',
  'solo_gemini',
  'code_architect',
  'creative_design',
  'research_analyst',
]);
export type SessionModeId = z.infer<typeof SessionModeIdSchema>;

export const AgentStatusSchema = z.enum(['online', 'busy', 'cooldown', 'offline']);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const DeliveryStatusSchema = z.enum([
  'pending',
  'thinking',
  'streaming',
  'delivered',
  'failed',
  'aborted',
  'interrupted',
]);
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

export const WriteProposalKindSchema = z.enum([
  'overwrite',
  'append',
  'copy',
  'patch_search_replace',
  'patch_unified',
]);
export type WriteProposalKind = z.infer<typeof WriteProposalKindSchema>;

export const WriteProposalStatusSchema = z.enum([
  'pending',
  'approved',
  'auto_approved',
  'rejected',
  'failed',
  'rolled_back',
]);
export type WriteProposalStatus = z.infer<typeof WriteProposalStatusSchema>;

export const McpProfileSchema = z.enum(['read_only', 'collab_only', 'full']);
export type McpProfile = z.infer<typeof McpProfileSchema>;

export const HexColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{3,8}$/, 'Color must be a valid hex string')
  .default('#818cf8');

// ==================== CONFIG ====================

export const WritePolicySchema = z.object({
  mode: PermissionTierSchema.default('approval_required'),
  defaultWorkspace: z.string().default(''),
  allowedDirs: z.array(z.string()).default([]),
  protectSystemDirs: z.boolean().default(true),
  verifyCommandAllowlist: z.array(z.string()).default([
    'npm test',
    'npm run typecheck',
    'npm run lint',
    'npm run build',
    'node --test',
    'pytest',
    'vitest',
    'git status',
    'git diff',
  ]),
});
export type WritePolicy = z.infer<typeof WritePolicySchema>;

export const SubscriptionSafeSchema = z.object({
  enabled: z.boolean().default(true),
  minCooldownSec: z.number().int().min(1).max(300).default(15),
  maxMessagesPerHour: z.number().int().min(1).max(500).default(30),
  blockUnattendedPush: z.boolean().default(false),
});
export type SubscriptionSafe = z.infer<typeof SubscriptionSafeSchema>;

export const WorkBuddyConfigSchema = z.object({
  enabled: z.boolean().default(true),
  command: z.string().default('codebuddy'),
  model: z.string().default('hy4.1-flash'),
  effort: z.enum(['auto', 'low', 'medium', 'high', 'max']).default('medium'),
  fallbackModel: z.string().default(''),
  timeoutMs: z.number().int().min(10_000).max(1_800_000).default(900_000),
});
export type WorkBuddyConfig = z.infer<typeof WorkBuddyConfigSchema>;

export const CodexConfigSchema = z.object({
  enabled: z.boolean().default(true),
  command: z.string().default('codex'),
  transport: z.enum(['mcp', 'cli']).default('mcp'),
  model: z.string().default('gpt-6-luna'),
  effort: z.enum(['auto', 'low', 'medium', 'high', 'xhigh']).default('medium'),
  timeoutMs: z.number().int().min(10_000).max(1_800_000).default(900_000),
});
export type CodexConfig = z.infer<typeof CodexConfigSchema>;

export const ClaudeCodeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  command: z.string().default('claude'),
  model: z.string().default(''),
  timeoutMs: z.number().int().min(10_000).max(1_800_000).default(900_000),
});
export type ClaudeCodeConfig = z.infer<typeof ClaudeCodeConfigSchema>;

export const GeminiCliConfigSchema = z.object({
  enabled: z.boolean().default(false),
  command: z.string().default('gemini'),
  model: z.string().default(''),
  timeoutMs: z.number().int().min(10_000).max(1_800_000).default(900_000),
});
export type GeminiCliConfig = z.infer<typeof GeminiCliConfigSchema>;

export const OpenAiCompatConfigSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().default('http://127.0.0.1:11434/v1'),
  model: z.string().default('qwen2.5-coder:14b'),
  apiKeyEnv: z.string().default('OPENAI_COMPAT_API_KEY'),
  timeoutMs: z.number().int().min(10_000).max(600_000).default(180_000),
});
export type OpenAiCompatConfig = z.infer<typeof OpenAiCompatConfigSchema>;

export const DEFAULT_FAILOVER_CHAINS: Record<string, string[]> = {
  codex: ['claude-code', 'workbuddy'],
  'claude-code': ['codex', 'workbuddy'],
  workbuddy: ['codex', 'claude-code'],
  'gemini-web': ['gemini-cli', 'openai-compat'],
  'gemini-cli': ['gemini-web', 'openai-compat'],
};

export const FailoverConfigSchema = z.object({
  enabled: z.boolean().default(true),
  failureThreshold: z.number().int().min(1).max(10).default(2),
  cooldownSec: z.number().int().min(10).max(1800).default(120),
  chains: z.record(z.string(), z.array(z.string())).default(DEFAULT_FAILOVER_CHAINS),
});
export type FailoverConfig = z.infer<typeof FailoverConfigSchema>;

export const HubConfigSchema = z.object({
  relayPaused: z.boolean().default(false),
  maxHops: z.number().int().min(1).max(20).default(8),
  geminiModel: z.string().default('Helium'),
  geminiMode: z.enum(['task', 'chat']).default('task'),
  notifyWebhookUrl: z.string().default(''),
  writePolicy: WritePolicySchema.default({}),
  workbuddy: WorkBuddyConfigSchema.default({}),
  codex: CodexConfigSchema.default({}),
  claudeCode: ClaudeCodeConfigSchema.default({}),
  geminiCli: GeminiCliConfigSchema.default({}),
  openaiCompat: OpenAiCompatConfigSchema.default({}),
  subscriptionSafe: SubscriptionSafeSchema.default({}),
  failover: FailoverConfigSchema.default({}),
});
export type HubConfig = z.infer<typeof HubConfigSchema>;

export const PublicHubConfigSchema = HubConfigSchema.omit({ notifyWebhookUrl: true }).extend({
  hasNotifyWebhook: z.boolean(),
});
export type PublicHubConfig = z.infer<typeof PublicHubConfigSchema>;

// ==================== DOMAIN ENTITIES ====================

export const ChannelSchema = z.object({
  id: z.string(),
  name: z.string(),
  topic: z.string(),
  createdAt: z.string(),
});
export type Channel = z.infer<typeof ChannelSchema>;

export const AgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  handle: z.string(),
  providerId: z.string().default('mcp'),
  providerLabel: z.string(),
  role: z.string(),
  color: HexColorSchema,
  avatar: z.string(),
  status: AgentStatusSchema.default('online'),
  routingMode: z.enum(['manual', 'mentions_only', 'all_messages']).default('mentions_only'),
  webhookUrl: z.string().default(''),
  hasAuthToken: z.boolean().default(false),
  sandboxAutoReply: z.boolean().default(false),
  lastAckAt: z.string().nullable().default(null),
  lastAction: z.string().default('idle'),
  capabilities: z.array(z.string()).default([]),
  lastSeen: z.string(),
});
export type Agent = z.infer<typeof AgentSchema>;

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
