import type { ExternalMcpRegistry } from '../mcp/external-mcp-registry.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { SecurityAuditRepo } from '../storage/db-security-audit.js';
import { ClaudeCodeProvider } from './claude-code.js';
import { CodexProvider } from './codex.js';
import { GeminiCliProvider } from './gemini-cli.js';
import { GeminiWebProvider } from './gemini-web.js';
import { OpenAiCompatProvider } from './openai-compat.js';
import { ProviderRegistry } from './registry.js';
import { WorkBuddyProvider } from './workbuddy.js';

export function createDefaultProviderRegistry(
  blobs: BlobStore,
  opts?: {
    geminiUrl?: string;
    geminiEnabled?: boolean;
    geminiAutoStart?: boolean;
    externalMcp?: ExternalMcpRegistry;
    security?: SecurityAuditRepo;
  }
): { registry: ProviderRegistry; geminiWeb: GeminiWebProvider } {
  const registry = new ProviderRegistry();
  const geminiWeb = new GeminiWebProvider(blobs, {
    url: opts?.geminiUrl,
    enabled: opts?.geminiEnabled,
    autoStart: opts?.geminiAutoStart,
  });
  registry.register(geminiWeb);
  registry.register(new CodexProvider());
  registry.register(new WorkBuddyProvider());
  registry.register(new ClaudeCodeProvider());
  registry.register(new GeminiCliProvider());
  registry.register(new OpenAiCompatProvider(opts?.externalMcp, undefined, opts?.security));
  return { registry, geminiWeb };
}

export * from './types.js';
export * from './registry.js';
export { GeminiWebProvider, CodexProvider, WorkBuddyProvider, ClaudeCodeProvider, GeminiCliProvider, OpenAiCompatProvider };
