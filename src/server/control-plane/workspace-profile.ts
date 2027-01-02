import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BudgetPolicySchema, type BudgetPolicy } from '../../shared/schemas.js';
import type { BlastRadiusPolicy } from '../orchestrator/blast-radius-guard.js';

export const RepoSandboxConfigSchema = z.object({
  backend: z.enum(['host', 'docker', 'podman']).optional(),
  image: z.string().min(2).max(128).optional(),
  network: z.enum(['none', 'bridge']).optional(),
  memoryMb: z.number().int().min(128).max(8192).optional(),
  cpus: z.number().min(0.5).max(8).optional(),
  pidsLimit: z.number().int().min(32).max(512).optional(),
  requireSandbox: z.boolean().optional(),
});

export const RepoBlastRadiusConfigSchema = z.object({
  maxFilesChanged: z.number().int().min(1).max(200).optional(),
  allowedGlobs: z.array(z.string().min(1).max(160)).max(30).optional(),
  lockSensitiveFiles: z.boolean().optional(),
  blockTestTampering: z.boolean().optional(),
});

export const RepoScheduleItemSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/, 'Schedule id 仅允许字母数字与 . _ -'),
  name: z.string().min(1).max(100),
  jobType: z.enum([
    'ops.backup_verify',
    'ops.db_vacuum',
    'ops.webhook_replay_failed',
    'ops.doctor_digest',
    'session.run',
    'workflow.run',
    'eval.run',
  ]),
  cron: z.string().max(80).optional(),
  intervalMs: z.number().int().min(1_000).max(30 * 86_400_000).optional(),
  timezone: z.string().max(64).default('local'),
  enabled: z.boolean().default(true),
  misfirePolicy: z.enum(['skip', 'run_once']).default('skip'),
  onlyWhenRepoChanged: z.boolean().default(false),
  maxDailyUsd: z.number().positive().max(10_000).optional(),
  requireDoctorOk: z.boolean().default(false),
  maxConsecutiveFailures: z.number().int().min(1).max(20).default(3),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type RepoScheduleItem = z.infer<typeof RepoScheduleItemSchema>;

export const RepoAgentBridgeConfigSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  tags: z.array(z.string().min(1).max(40)).max(12).default([]),
  defaultVerifyCmd: z.string().max(500).optional(),
  previewCmd: z.string().max(500).optional(),
  previewUrl: z.string().max(500).optional(),
  maskSelectors: z.array(z.string().min(1).max(160)).max(20).default([]),
  allowedGlobs: z.array(z.string().min(1).max(160)).max(30).default([]),
  maxFilesChanged: z.number().int().min(1).max(200).optional(),
  blastRadius: RepoBlastRadiusConfigSchema.optional(),
  budgetPolicy: BudgetPolicySchema.partial().optional(),
  sandbox: RepoSandboxConfigSchema.optional(),
  schedules: z.array(RepoScheduleItemSchema).max(30).default([]),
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

/**
 * v3.9 Policy-as-Code: merges `.agentbridge.json` blast-radius defaults with explicit request overrides.
 */
export function resolveRepoBlastRadiusPolicy(
  repoDir: string | null | undefined,
  override?: BlastRadiusPolicy
): BlastRadiusPolicy | undefined {
  let repoPolicy: BlastRadiusPolicy = {};
  if (repoDir && repoDir.trim()) {
    try {
      const discovered = discoverRepoAgentBridgeConfig(repoDir);
      if (discovered.hasRepoConfig) {
        const cfg = discovered.config;
        const br = cfg.blastRadius || {};
        const maxFilesChanged = br.maxFilesChanged ?? cfg.maxFilesChanged;
        const allowedGlobs = br.allowedGlobs ?? (cfg.allowedGlobs.length > 0 ? cfg.allowedGlobs : undefined);
        repoPolicy = {
          ...(maxFilesChanged !== undefined ? { maxFilesChanged } : {}),
          ...(allowedGlobs !== undefined ? { allowedGlobs } : {}),
          ...(br.lockSensitiveFiles !== undefined ? { lockSensitiveFiles: br.lockSensitiveFiles } : {}),
          ...(br.blockTestTampering !== undefined ? { blockTestTampering: br.blockTestTampering } : {}),
        };
      }
    } catch {
      // Ignore malformed .agentbridge.json during best-effort policy resolution
    }
  }
  const merged: BlastRadiusPolicy = { ...repoPolicy, ...(override || {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * v3.9 Policy-as-Code: merges `.agentbridge.json` budget defaults with explicit session overrides.
 */
export function resolveRepoBudgetPolicy(
  repoDir: string | null | undefined,
  override?: Partial<BudgetPolicy>
): Partial<BudgetPolicy> {
  let repoBudget: Partial<BudgetPolicy> = {};
  if (repoDir && repoDir.trim()) {
    try {
      const discovered = discoverRepoAgentBridgeConfig(repoDir);
      if (discovered.hasRepoConfig && discovered.config.budgetPolicy) {
        repoBudget = discovered.config.budgetPolicy;
      }
    } catch {
      // Ignore malformed .agentbridge.json during best-effort budget resolution
    }
  }
  return { ...repoBudget, ...(override || {}) };
}
