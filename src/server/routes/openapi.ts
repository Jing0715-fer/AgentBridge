import { Hono } from 'hono';

export function buildOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'AgentBridge Hub Control Plane API',
      version: '4.9.0',
      description:
        'Multi-agent collaboration workbench, workspace FinOps quota breaker, overnight autonomous flywheel, real-world repo benchmark harness, HMAC-signed remote workers, IM ChatOps approvals, and tamper-evident audit API.',
    },
    servers: [{ url: 'http://127.0.0.1:3880', description: 'Local AgentBridge Hub' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Master token or Scoped API Key (abk_...)',
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/healthz': {
        get: { summary: 'Liveness probe', responses: { '200': { description: 'OK' } } },
      },
      '/metrics': {
        get: { summary: 'Authenticated Prometheus OpenMetrics exposition', responses: { '200': { description: 'text/plain' } } },
      },
      '/api/openapi.json': {
        get: { summary: 'OpenAPI 3.1 contract document', responses: { '200': { description: 'OpenAPI JSON' } } },
      },
      '/api/state': {
        get: { summary: 'Bootstrap full Hub state snapshot', responses: { '200': { description: 'State JSON' } } },
      },
      '/api/sessions': {
        get: { summary: 'List sessions', responses: { '200': { description: 'Sessions list' } } },
        post: { summary: 'Create a new collaboration session', responses: { '201': { description: 'Session created' } } },
      },
      '/api/sessions/{id}/replay/snapshots': {
        get: { summary: 'List deterministic turn replay snapshots for a session', responses: { '200': { description: 'Snapshots' } } },
        post: { summary: 'Capture a DLP-redacted turn replay snapshot', responses: { '201': { description: 'Snapshot created' } } },
      },
      '/api/sessions/{id}/replay/run': {
        post: { summary: 'Execute zero-side-effect deterministic replay and diff', responses: { '201': { description: 'Replay result' } } },
      },
      '/api/replay/diff': {
        get: { summary: 'Compute side-by-side diff between two replay snapshots', responses: { '200': { description: 'Diff summary' } } },
      },
      '/api/workers': {
        get: { summary: 'List registered distributed remote workers', responses: { '200': { description: 'Workers' } } },
      },
      '/api/workers/register': {
        post: { summary: 'Register or refresh a distributed remote worker', responses: { '201': { description: 'Worker registered' } } },
      },
      '/api/workers/jobs': {
        get: { summary: 'List remote worker sandbox jobs', responses: { '200': { description: 'Jobs' } } },
        post: { summary: 'Enqueue a remote worker sandbox job', responses: { '201': { description: 'Job queued' } } },
      },
      '/api/model-pool/bandit/stats': {
        get: { summary: 'List Thompson Sampling Bandit model router statistics', responses: { '200': { description: 'Bandit stats' } } },
      },
      '/api/model-pool/bandit/select': {
        post: { summary: 'Select optimal model arm via quality-cost Bandit', responses: { '200': { description: 'Selected arm' } } },
      },
      '/api/model-pool/bandit/feedback': {
        post: { summary: 'Record quality and cost feedback for a model arm', responses: { '201': { description: 'Updated arm stat' } } },
      },
      '/api/ops/onboarding/demo': {
        post: { summary: 'Initialize zero-API-key onboarding demo sandbox', responses: { '201': { description: 'Demo session created' } } },
      },
      '/api/ops/doctor': {
        get: { summary: 'Run 11-point Governance Doctor health check', responses: { '200': { description: 'Doctor report' } } },
      },
      '/api/ops/doctor/fix': {
        post: { summary: 'Execute safe idempotent Governance Doctor remediations', responses: { '200': { description: 'Remediation report' } } },
      },
      '/api/control-plane/delivery-queue/preflight': {
        post: { summary: 'Run read-only Merge-Train conflict preflight across branches', responses: { '200': { description: 'Preflight report' } } },
      },
      '/api/control-plane/schedules': {
        get: { summary: 'List autonomous scheduled jobs', responses: { '200': { description: 'Schedules' } } },
        post: { summary: 'Create a scheduled job', responses: { '201': { description: 'Created' } } },
      },
      '/api/canary/experiments': {
        get: { summary: 'List Eval-driven canary routing experiments', responses: { '200': { description: 'Experiments' } } },
        post: { summary: 'Create a canary experiment', responses: { '201': { description: 'Created' } } },
      },
      '/api/canary/experiments/{id}/promote': {
        post: { summary: 'Approve and promote a canary policy (requires approver/admin role)', responses: { '200': { description: 'Promoted' } } },
      },
      '/api/canary/experiments/{id}/rollback': {
        post: { summary: 'Rollback a canary experiment to baseline', responses: { '200': { description: 'Rolled back' } } },
      },
      '/api/control-plane/pr-copilot/comment': {
        post: { summary: 'GitHub PR comment bidirectional copilot webhook endpoint', responses: { '200': { description: 'Handled' } } },
      },
      '/api/security/api-keys': {
        get: { summary: 'List scoped API keys with RBAC role and workspace ACL', responses: { '200': { description: 'Keys' } } },
        post: { summary: 'Create scoped API key with role and allowedRepoDirs', responses: { '201': { description: 'Key created' } } },
      },
      '/api/security/api-keys/{id}/rotate': {
        post: { summary: 'Zero-downtime dual-active rotation of a scoped API key', responses: { '201': { description: 'Key rotated' } } },
      },
      '/api/security/audit/verify-chain': {
        get: { summary: 'Verify SHA-256 hash-chained tamper-evident security audit ledger', responses: { '200': { description: 'Chain verification result' } } },
      },
      '/api/security/audit/anchor': {
        post: { summary: 'Create an external audit hash-chain anchor checkpoint', responses: { '201': { description: 'Anchor created' } } },
      },
      '/api/flywheel/cases': {
        get: { summary: 'List Failure-to-Eval-to-Bandit flywheel cases and summary', responses: { '200': { description: 'Flywheel cases list' } } },
      },
      '/api/flywheel/promote': {
        post: { summary: 'Promote failed Turn Replay snapshot into regression Eval case', responses: { '201': { description: 'Flywheel case promoted' } } },
      },
      '/api/flywheel/cases/{id}/sweep': {
        post: { summary: 'Run offline candidate-arm replay sweep and update Bandit priors', responses: { '200': { description: 'Sweep completed' } } },
      },
      '/api/flywheel/cases/{id}/crystallize': {
        post: { summary: 'Crystallize winning flywheel lesson into drift-guarded memory', responses: { '201': { description: 'Lesson crystallized' } } },
      },
      '/api/flywheel/overnight/run': {
        post: { summary: 'Trigger overnight autonomous failure-to-eval-to-bandit sweep under quota guard', responses: { '201': { description: 'Overnight report' } } },
      },
      '/api/flywheel/overnight/reports': {
        get: { summary: 'List overnight autonomous flywheel morning digest reports', responses: { '200': { description: 'Overnight reports' } } },
      },
      '/api/finops/quotas': {
        get: { summary: 'List workspace FinOps USD quota policies and live spend status', responses: { '200': { description: 'Quotas' } } },
        put: { summary: 'Upsert workspace daily/weekly USD quota and hard-breaker policy', responses: { '200': { description: 'Quota saved' } } },
      },
      '/api/finops/quotas/status': {
        get: { summary: 'Evaluate live workspace FinOps quota decision (ok/soft_degrade/hard_blocked)', responses: { '200': { description: 'Quota decision' } } },
      },
      '/api/benchmarks/repo/run': {
        post: { summary: 'Run offline reproducible mini-repo benchmark (static_primary vs bandit_balanced)', responses: { '201': { description: 'Benchmark run' } } },
      },
      '/api/benchmarks/repo/leaderboard': {
        get: { summary: 'Retrieve cost-quality real-world repo benchmark leaderboard', responses: { '200': { description: 'Leaderboard runs' } } },
      },
      '/api/workers/jobs/{jobId}/logs': {
        post: { summary: 'Append DLP-redacted live log chunk for a remote worker job', responses: { '201': { description: 'Log entry' } } },
      },
      '/api/workers/jobs/{jobId}/logs/stream': {
        get: { summary: 'Stream remote worker job logs via SSE or JSON snapshot', responses: { '200': { description: 'SSE/JSON log stream' } } },
      },
      '/api/approvals/chatops/card': {
        post: { summary: 'Build Slack Block Kit or Feishu Interactive Card approval payload', responses: { '201': { description: 'Card payload' } } },
      },
      '/api/approvals/chatops/callback': {
        post: { summary: 'Execute signed Slack/Feishu IM ChatOps approval callback', responses: { '200': { description: 'Callback executed' } } },
      },
    },
  };
}

export function createOpenApiRoutes(): Hono {
  const app = new Hono();
  app.get('/api/openapi.json', (c) => {
    return c.json(buildOpenApiDocument());
  });
  return app;
}
