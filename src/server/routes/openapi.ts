import { Hono } from 'hono';

export function buildOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'AgentBridge Hub Control Plane API',
      version: '4.6.0',
      description:
        'Multi-agent collaboration workbench, governance control plane, scheduler, canary optimizer, sandbox runner, and tamper-evident audit API.',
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
      '/api/ops/onboarding/demo': {
        post: { summary: 'Initialize zero-API-key onboarding demo sandbox', responses: { '201': { description: 'Demo session created' } } },
      },
      '/api/ops/doctor': {
        get: { summary: 'Run 9-point Governance Doctor health check', responses: { '200': { description: 'Doctor report' } } },
      },
      '/api/ops/doctor/fix': {
        post: { summary: 'Execute safe idempotent Governance Doctor remediations', responses: { '200': { description: 'Remediation report' } } },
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
      '/api/security/audit/verify-chain': {
        get: { summary: 'Verify SHA-256 hash-chained tamper-evident security audit ledger', responses: { '200': { description: 'Chain verification result' } } },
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
