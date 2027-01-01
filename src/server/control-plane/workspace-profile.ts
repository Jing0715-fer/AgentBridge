import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const RepoAgentBridgeConfigSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  tags: z.array(z.string().min(1).max(40)).max(12).default([]),
  defaultVerifyCmd: z.string().max(500).optional(),
  previewCmd: z.string().max(500).optional(),
  previewUrl: z.string().max(500).optional(),
  maskSelectors: z.array(z.string().min(1).max(160)).max(20).default([]),
  allowedGlobs: z.array(z.string().min(1).max(160)).max(30).default([]),
  maxFilesChanged: z.number().int().min(1).max(200).optional(),
});

export type RepoAgentBridgeConfig = z.infer<typeof RepoAgentBridgeConfigSchema>;

export interface DiscoveredWorkspaceProfile {
  repoDir: string;
  configPath: string | null;
  hasRepoConfig: boolean;
  config: RepoAgentBridgeConfig;
}

/**
 * Discovers and validates an optional `.agentbridge.json` file at the root of a repository.
 */
export function discoverRepoAgentBridgeConfig(repoDir: string): DiscoveredWorkspaceProfile {
  const cfgPath = path.join(repoDir, '.agentbridge.json');
  if (!fs.existsSync(cfgPath) || !fs.statSync(cfgPath).isFile()) {
    return {
      repoDir,
      configPath: null,
      hasRepoConfig: false,
      config: RepoAgentBridgeConfigSchema.parse({}),
    };
  }
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const parsed = RepoAgentBridgeConfigSchema.parse(raw);
  return {
    repoDir,
    configPath: cfgPath,
    hasRepoConfig: true,
    config: parsed,
  };
}
