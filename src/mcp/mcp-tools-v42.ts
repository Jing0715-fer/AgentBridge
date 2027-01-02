import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpProfile } from '../shared/schemas.js';

export type HubRequester = (
  pathname: string,
  opts?: { method?: string; body?: unknown; timeoutMs?: number }
) => Promise<unknown>;

export const V42_MCP_READ_ONLY_TOOLS: Tool[] = [
  {
    name: 'bridge_replay_list',
    description: 'List DLP-redacted deterministic Turn Replay snapshots for a session.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, limit: { type: 'number' } },
      required: ['sessionId'],
    },
  },
  {
    name: 'bridge_bandit_stats',
    description: 'Inspect Thompson Sampling Bandit arm statistics (quality, cost, latency) by task class.',
    inputSchema: {
      type: 'object',
      properties: { taskClass: { type: 'string', enum: ['code_fix', 'review', 'plan', 'general'] } },
    },
  },
  {
    name: 'bridge_worker_pool_status',
    description: 'Inspect registered remote workers, online status, and queued/leased jobs.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_list_model_pool',
    description: 'List configured OpenAI-Compatible Model Pool endpoints (excluding secret values) and routing policy.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_resolve_model_route',
    description: 'Dry-run smart model routing for required capabilities (coding/vision/reasoning/fast) and strategy.',
    inputSchema: {
      type: 'object',
      properties: {
        requiredCapabilities: { type: 'array', items: { type: 'string' } },
        preferredStrategy: { type: 'string', enum: ['cost_first', 'latency_first', 'balanced', 'quality_first'] },
      },
    },
  },
  {
    name: 'bridge_list_skills',
    description: 'List built-in and workspace `.agentbridge/skills/*/SKILL.md` skills.',
    inputSchema: {
      type: 'object',
      properties: { repoDir: { type: 'string' } },
    },
  },
  {
    name: 'bridge_match_skills',
    description: 'Match relevant skills for a task text and optional changed files.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        repoDir: { type: 'string' },
        changedFiles: { type: 'array', items: { type: 'string' } },
      },
      required: ['text'],
    },
  },
  {
    name: 'bridge_list_schedules',
    description: 'List all autonomous Cron/interval scheduled jobs and health summary.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_list_eval_suites',
    description: 'List all automated Eval suites and recent evaluation runs.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_finops_quotas',
    description: 'Inspect configured per-workspace FinOps USD quotas and live soft-degrade / hard-block status.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_repo_benchmark_leaderboard',
    description: 'Read the real-world mini-repo benchmark leaderboard comparing static_primary vs bandit_balanced.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number' } },
    },
  },
];

export const V42_MCP_COLLAB_TOOLS: Tool[] = [
  {
    name: 'bridge_steer_session',
    description: 'Send a live steering directive (queue_next or interrupt_now) to guide a running session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        mode: { type: 'string', enum: ['queue_next', 'interrupt_now'] },
        instruction: { type: 'string' },
        targetAgent: { type: 'string' },
      },
      required: ['sessionId', 'instruction'],
    },
  },
  {
    name: 'bridge_distill_skill_preview',
    description: 'Preview a distilled `.agentbridge/skills/<id>/SKILL.md` from a session or workspace pitfalls (read-only preview).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        repoDir: { type: 'string' },
        skillId: { type: 'string' },
        polishWithPool: { type: 'boolean' },
      },
    },
  },
  {
    name: 'bridge_spawn_subsession',
    description: 'Spawn a controlled child sub-session (maxDepth=1, maxChildren=5, <=40% parent budget) that auto-harvests its DLP-redacted summary back to the parent blackboard.',
    inputSchema: {
      type: 'object',
      properties: {
        parentSessionId: { type: 'string' },
        title: { type: 'string' },
        goal: { type: 'string' },
        participants: { type: 'array', items: { type: 'string' } },
        isolateWorktree: { type: 'boolean' },
        autoStart: { type: 'boolean' },
      },
      required: ['parentSessionId', 'title'],
    },
  },
];

export const V42_MCP_FULL_TOOLS: Tool[] = [
  {
    name: 'bridge_run_workflow',
    description: 'Start a declarative staged Workflow Playbook (`.agentbridge/workflows/*.json` or built-in).',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string' },
        input: { type: 'string' },
        repoDir: { type: 'string' },
        isolateWorktree: { type: 'boolean' },
      },
      required: ['workflowId', 'input'],
    },
  },
  {
    name: 'bridge_run_eval_suite',
    description: 'Execute an automated Eval suite synchronously and return candidate pass rates and Pareto frontier.',
    inputSchema: {
      type: 'object',
      properties: {
        suiteId: { type: 'string' },
      },
      required: ['suiteId'],
    },
  },
];

export const V42_MCP_RESOURCES = [
  {
    uri: 'agentbridge://model-pool',
    name: 'Model Pool & Routing Policy',
    mimeType: 'application/json',
    description: 'Configured OpenAI-Compatible model pool endpoints, capabilities, and active routing strategy.',
  },
  {
    uri: 'agentbridge://skills',
    name: 'Workspace & Built-in Skills',
    mimeType: 'application/json',
    description: 'Available `.agentbridge/skills/*/SKILL.md` definitions and trigger globs.',
  },
  {
    uri: 'agentbridge://schedules',
    name: 'Autonomous Cron Schedules',
    mimeType: 'application/json',
    description: 'Scheduled autonomous jobs, next run slots, and failure breaker status.',
  },
];

export function getV42ToolsForProfile(profile: McpProfile): Tool[] {
  if (profile === 'read_only') return V42_MCP_READ_ONLY_TOOLS;
  if (profile === 'collab_only') return [...V42_MCP_READ_ONLY_TOOLS, ...V42_MCP_COLLAB_TOOLS];
  return [...V42_MCP_READ_ONLY_TOOLS, ...V42_MCP_COLLAB_TOOLS, ...V42_MCP_FULL_TOOLS];
}

export async function readV42Resource(uri: string, request: HubRequester): Promise<string | null> {
  if (uri === 'agentbridge://model-pool') {
    return JSON.stringify(await request('/api/model-pool/endpoints'), null, 2);
  }
  if (uri === 'agentbridge://skills') {
    return JSON.stringify(await request('/api/skills'), null, 2);
  }
  if (uri === 'agentbridge://schedules') {
    return JSON.stringify(await request('/api/control-plane/schedules'), null, 2);
  }
  return null;
}

export async function executeV42ToolCall(
  name: string,
  args: Record<string, unknown>,
  request: HubRequester
): Promise<{ handled: boolean; result?: unknown }> {
  switch (name) {
    case 'bridge_list_model_pool':
      return { handled: true, result: await request('/api/model-pool/endpoints') };
    case 'bridge_resolve_model_route':
      return {
        handled: true,
        result: await request('/api/model-pool/resolve', {
          method: 'POST',
          body: {
            requiredCapabilities: args.requiredCapabilities,
            preferredStrategy: args.preferredStrategy,
          },
        }),
      };
    case 'bridge_list_skills': {
      const qs = args.repoDir ? `?repoDir=${encodeURIComponent(String(args.repoDir))}` : '';
      return { handled: true, result: await request(`/api/skills${qs}`) };
    }
    case 'bridge_match_skills':
      return {
        handled: true,
        result: await request('/api/skills/match', {
          method: 'POST',
          body: {
            text: args.text,
            repoDir: args.repoDir,
            changedFiles: args.changedFiles,
          },
        }),
      };
    case 'bridge_list_schedules':
      return { handled: true, result: await request('/api/control-plane/schedules') };
    case 'bridge_list_eval_suites':
      return { handled: true, result: await request('/api/evals/suites') };
    case 'bridge_steer_session':
      return {
        handled: true,
        result: await request(`/api/sessions/${encodeURIComponent(String(args.sessionId || ''))}/steer`, {
          method: 'POST',
          body: {
            mode: args.mode || 'queue_next',
            instruction: args.instruction,
            targetAgent: args.targetAgent,
          },
        }),
      };
    case 'bridge_distill_skill_preview':
      return {
        handled: true,
        result: await request('/api/skills/distill/preview', {
          method: 'POST',
          body: {
            sessionId: args.sessionId,
            repoDir: args.repoDir,
            skillId: args.skillId,
            polishWithPool: Boolean(args.polishWithPool),
          },
        }),
      };
    case 'bridge_spawn_subsession':
      return {
        handled: true,
        result: await request(`/api/sessions/${encodeURIComponent(String(args.parentSessionId || ''))}/spawn-subsession`, {
          method: 'POST',
          body: {
            title: args.title,
            goal: args.goal,
            participants: args.participants,
            isolateWorktree: Boolean(args.isolateWorktree),
            autoStart: Boolean(args.autoStart),
            triggeredByTool: true,
          },
        }),
      };
    case 'bridge_run_workflow':
      return {
        handled: true,
        result: await request(`/api/workflows/${encodeURIComponent(String(args.workflowId || ''))}/run`, {
          method: 'POST',
          body: {
            input: args.input,
            repoDir: args.repoDir,
            isolateWorktree: Boolean(args.isolateWorktree),
          },
          timeoutMs: 120_000,
        }),
      };
    case 'bridge_replay_list': {
      const sid = encodeURIComponent(String(args.sessionId || ''));
      const lim = Number(args.limit || 20);
      return {
        handled: true,
        result: await request(`/api/replay/sessions/${sid}/snapshots?limit=${Number.isFinite(lim) ? lim : 20}`),
      };
    }
    case 'bridge_bandit_stats': {
      const qs = args.taskClass ? `?taskClass=${encodeURIComponent(String(args.taskClass))}` : '';
      return { handled: true, result: await request(`/api/model-pool/bandit/stats${qs}`) };
    }
    case 'bridge_worker_pool_status':
      return { handled: true, result: await request('/api/workers') };
    case 'bridge_finops_quotas':
      return { handled: true, result: await request('/api/finops/quotas') };
    case 'bridge_repo_benchmark_leaderboard': {
      const lim = Number(args.limit || 10);
      return {
        handled: true,
        result: await request(`/api/benchmarks/repo/leaderboard?limit=${Number.isFinite(lim) ? lim : 10}`),
      };
    }
    case 'bridge_run_eval_suite':
      return {
        handled: true,
        result: await request(`/api/evals/suites/${encodeURIComponent(String(args.suiteId || ''))}/run?sync=true`, {
          method: 'POST',
          body: { sync: true },
          timeoutMs: 180_000,
        }),
      };
    default:
      return { handled: false };
  }
}
