import { Hono } from 'hono';
import type { AppContext } from '../app-context.js';
import { diffReplaySnapshots, runDeterministicReplay } from '../orchestrator/replay-engine.js';
import type { ReplayToolCall } from '../storage/db-replay.js';

export function createReplayRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/sessions/:id/replay/snapshots', (c) => {
    const sessionId = c.req.param('id');
    const limit = Number(c.req.query('limit') || 30);
    const snapshots = ctx.store.replay.listBySession(sessionId, Number.isFinite(limit) ? limit : 30);
    return c.json({ ok: true, sessionId, snapshots });
  });

  app.post('/api/sessions/:id/replay/snapshots', async (c) => {
    const sessionId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      turnIndex?: number;
      agentId?: string;
      modelId?: string;
      promptText?: string;
      contextLayers?: Record<string, unknown>;
      toolCalls?: ReplayToolCall[];
      outputText?: string;
      verifyOk?: boolean | null;
      estimatedUsd?: number;
      durationMs?: number;
    };
    const snap = ctx.store.replay.capture({
      sessionId,
      turnIndex: Number(body.turnIndex ?? 1),
      agentId: String(body.agentId || 'codex'),
      modelId: String(body.modelId || 'gpt-6-luna'),
      promptText: body.promptText,
      contextLayers: body.contextLayers,
      toolCalls: body.toolCalls,
      outputText: String(body.outputText || ''),
      verifyOk: body.verifyOk ?? null,
      estimatedUsd: Number(body.estimatedUsd ?? 0),
      durationMs: Number(body.durationMs ?? 0),
    });
    return c.json({ ok: true, snapshot: snap }, 201);
  });

  app.post('/api/sessions/:id/replay/run', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      snapshotId?: string;
      mode?: 'offline_mock' | 'live_override';
      overrideModel?: string;
      overrideSystemPrompt?: string;
    };
    if (!body.snapshotId) {
      return c.json({ ok: false, error: '缺少必填字段 snapshotId' }, 400);
    }
    try {
      const actor = ctx.auth.resolveActor(c);
      const result = runDeterministicReplay(ctx, body.snapshotId, {
        mode: body.mode === 'live_override' ? 'live_override' : 'offline_mock',
        overrideModel: body.overrideModel,
        overrideSystemPrompt: body.overrideSystemPrompt,
        actorId: actor.actorId,
      });
      return c.json({ ok: true, ...result }, 201);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.get('/api/replay/diff', (c) => {
    const aId = String(c.req.query('a') || '').trim();
    const bId = String(c.req.query('b') || '').trim();
    if (!aId || !bId) {
      return c.json({ ok: false, error: '请提供查询参数 a 与 b（快照 ID）' }, 400);
    }
    const snapA = ctx.store.replay.getById(aId);
    const snapB = ctx.store.replay.getById(bId);
    if (!snapA || !snapB) {
      return c.json({ ok: false, error: '快照不存在' }, 404);
    }
    return c.json({ ok: true, diff: diffReplaySnapshots(snapA, snapB) });
  });

  return app;
}
