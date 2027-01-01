import { startAgentBridgeServer } from './app.js';

process.on('unhandledRejection', (reason) => {
  console.error('[AgentBridge] Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[AgentBridge] Uncaught exception:', err);
});

const { instance, port, url, close } = await startAgentBridgeServer();

console.log(`[AgentBridge v3] Listening at ${url} (port ${port})`);
if (instance.migration.migrated) {
  console.log(
    `[AgentBridge v3] Migrated legacy state → SQLite: ${instance.migration.importedSessions} sessions, ${instance.migration.importedMessages} messages, ${instance.migration.importedWrites} writes (scrubbed ${instance.migration.scrubbedTestItems} test artifacts; backup: ${instance.migration.backupDir})`
  );
}
if (
  instance.reconciled.healedSessions > 0 ||
  instance.reconciled.healedAgents > 0 ||
  instance.reconciled.healedDeliveries > 0
) {
  console.log(
    `[AgentBridge v3] Reconciled stale runtime state: ${instance.reconciled.healedSessions} sessions, ${instance.reconciled.healedAgents} agents, ${instance.reconciled.healedDeliveries} deliveries`
  );
}

// Non-blocking background Gemini Web MCP auto-check
if (instance.ctx.geminiWeb.enabled && instance.ctx.geminiWeb.autoStartEnabled) {
  void instance.ctx.geminiWeb.ensureRunning(18_000).then((r) => {
    if (r.ok) console.log('[AgentBridge v3] Gemini Web MCP is online.');
  });
}

let shuttingDown = false;
async function shutdown(sig: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[AgentBridge v3] Received ${sig}, draining active turns and closing SQLite...`);
  const forceExit = setTimeout(() => process.exit(1), 5000);
  if (typeof forceExit.unref === 'function') forceExit.unref();
  try {
    await close();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
