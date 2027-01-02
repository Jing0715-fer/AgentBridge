import type { SchedulerEngine } from './control-plane/scheduler-engine.js';
import type { ControlPlaneTriggerEngine } from './control-plane/trigger-engine.js';
import type { DeliveryService } from './git/delivery-service.js';
import type { WorktreeManager } from './git/worktree-manager.js';
import type { ExternalMcpRegistry } from './mcp/external-mcp-registry.js';
import type { ArenaService, WatchdogManager } from './orchestrator/arena-watchdog.js';
import type { Orchestrator } from './orchestrator/orchestrator.js';
import type { WriteService } from './policy/write-service.js';
import type { GeminiWebProvider, ProviderRegistry } from './providers/index.js';
import type { ProviderResilienceManager } from './providers/resilience.js';
import type { ActiveTurnRegistry } from './runners/process-runner.js';
import type { AuthService } from './security/auth.js';
import type { SseBroker } from './sse/broker.js';
import type { AgentBridgeStore } from './storage/db.js';

export interface AppContext {
  store: AgentBridgeStore;
  auth: AuthService;
  sse: SseBroker;
  providers: ProviderRegistry;
  resilience: ProviderResilienceManager;
  geminiWeb: GeminiWebProvider;
  activeTurns: ActiveTurnRegistry;
  writes: WriteService;
  worktrees: WorktreeManager;
  delivery: DeliveryService;
  orchestrator: Orchestrator;
  arenas: ArenaService;
  watchdogs: WatchdogManager;
  controlPlane: ControlPlaneTriggerEngine;
  scheduler: SchedulerEngine;
  externalMcp: ExternalMcpRegistry;
  publicDir: string;
  host: string;
  port: number;
  getPublicBaseUrl: () => string;
}
