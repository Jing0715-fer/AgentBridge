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
