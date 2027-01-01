import type { Hono } from 'hono';
import type { AppContext } from '../app-context.js';
import {
  buildCostAttribution,
  buildProviderParetoBenchmarks,
  recommendParetoProvider,
} from '../telemetry/metrics-budget.js';

export function registerOpsBenchmarkRoutes(app: Hono, ctx: AppContext): void {
  // v3.5: Provider Pareto Frontier Benchmarks
  app.get('/api/benchmarks/providers', (c) => {
    return c.json(buildProviderParetoBenchmarks(ctx.store));
  });

  // v3.6: Pareto Auto-Router recommendation
  app.get('/api/orchestrator/recommend-provider', (c) => {
    const raw = c.req.query('candidates') || '';
    const candidates = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return c.json(recommendParetoProvider(ctx.store, candidates.length > 0 ? candidates : undefined));
  });

  // v3.8: FinOps Cost Attribution (by Workspace, Session & Provider)
  app.get('/api/benchmarks/cost-attribution', (c) => {
    return c.json(buildCostAttribution(ctx.store));
  });
}
