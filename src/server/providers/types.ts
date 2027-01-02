import type { HubConfig, PermissionTier } from '../../shared/schemas.js';

export interface ProviderCapabilities {
  statefulResume: boolean;
  streaming: boolean;
  sandboxModes: boolean;
  efforts: boolean;
  localFiles: boolean;
  imageGen: boolean;
  vision?: boolean;
}

export interface ResolvedTurnAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  localFilePath?: string;
  dataUrl?: string;
  visionCaption?: string | null;
  visionModel?: string | null;
}

export interface ModelInfo {
  id: string;
  label: string;
  source: 'local' | 'config' | 'builtin' | 'remote';
}

export interface ProviderHealth {
  providerId: string;
  installed: boolean;
  online: boolean;
  authenticated?: boolean;
  version: string | null;
  transport?: string;
  error: string | null;
  meta?: Record<string, unknown>;
}

export interface ProviderStreamEvent {
  type: 'status' | 'delta' | 'tool' | 'thinking';
  text: string;
  stream?: 'stdout' | 'stderr' | 'delta' | 'status';
}

export interface ProviderTurnContext {
  prompt: string;
  fallbackFullPrompt?: string;
  cwd: string;
  config: HubConfig;
  permissionTier: PermissionTier;
  model?: string;
  effort?: string;
  transport?: 'mcp' | 'cli';
  sandboxOverride?: 'read-only' | 'workspace-write' | 'danger-full-access';
  skipPermissionsOverride?: boolean;
  fallbackModel?: string;
  jsonOutput?: boolean;
  conversationId?: string | null;
  /** Gemini Web room metadata */
  sessionMeta?: {
    sessionId: string;
    title: string;
    goal: string;
    channelName: string;
    senderId: string;
    rules: string;
    geminiMode: 'task' | 'chat';
    geminiConversationUrl?: string | null;
    files?: string[];
  };
  timeoutMs?: number;
  attachments?: ResolvedTurnAttachment[];
  signal?: AbortSignal;
  onStream?: (ev: ProviderStreamEvent) => void;
}

export interface ProviderTurnResult {
  ok: boolean;
  providerId: string;
  transport: string;
  text: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  cwd: string;
  model: string;
  effort?: string;
  conversationId?: string | null;
  conversationUrl?: string | null;
  images?: Array<{ path?: string; url?: string; name?: string }>;
  inputTokens?: number | null;
  outputTokens?: number | null;
  aborted?: boolean;
  timedOut?: boolean;
  error: string | null;
  meta?: Record<string, unknown>;
}

export interface AgentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  checkHealth(config: HubConfig, signal?: AbortSignal): Promise<ProviderHealth>;
  listModels(config: HubConfig, workspaceDir?: string): Promise<ModelInfo[]>;
  runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult>;
}
