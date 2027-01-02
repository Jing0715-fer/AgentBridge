import fs from 'node:fs';
import type { Hono } from 'hono';
import { z } from 'zod';
import { LedgerCategorySchema, type LedgerEntry } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { discoverRepoAgentBridgeConfig } from '../control-plane/workspace-profile.js';
import { inspectWorkspaceProjectHealth, listWorkspaceDirectory } from '../git/git-context.js';
import { defaultPortLeaseAllocator } from '../orchestrator/port-lease.js';
import { validateLocalImageRead } from '../security/path-guard.js';
import { getWorkspaceDirs, resolveSafeWorkingDir } from '../security/policy.js';
import { normalizeWorkspaceKey, nowIso, uid } from '../utils/ids.js';

const CreateLedgerSchema = z.object({
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(600),
  category: LedgerCategorySchema.optional(),
  tags: z.array(z.string()).max(8).optional(),
  workspaceDir: z.string().optional(),
  sessionId: z.string().nullable().optional(),
});

function sanitizeRepoPaths(text: string, wsDir?: string): string {
  let out = text;
  if (wsDir) out = out.split(wsDir).join('<WORKSPACE>');
  return out
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<PATH>')
    .replace(/\/(?:Users|home|tmp|var|private|opt|root|mnt|srv|workspace)\/[^\s'"]+/g, '<PATH>');
}

export function registerOpsKnowledgeRoutes(app: Hono, ctx: AppContext): void {
  // Decision Ledger (search registered in ops-benchmarks.ts)
  app.get('/api/ledger', (c) => {
    const ws = c.req.query('workspaceDir') || undefined;
    return c.json({ ledger: ctx.store.listLedger(ws, 100) });
  });

  app.post('/api/ledger', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateLedgerSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    const ws = (parsed.data.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace || '').trim();
    const entry: LedgerEntry = {
      id: uid('ldg'),
      title: parsed.data.title.trim(),
      summary: parsed.data.summary.trim(),
      category: parsed.data.category ?? 'decision',
      tags: parsed.data.tags || [],
      workspaceDir: ws,
      workspaceKey: normalizeWorkspaceKey(ws),
      sourceSessionId: parsed.data.sessionId ?? null,
      active: true,
      createdAt: nowIso(),
    };
    ctx.store.insertLedgerEntry(entry);
    ctx.sse.broadcast('ledger_updated', ctx.store.listLedger(undefined, 100));
    return c.json(entry, 201);
  });

  app.delete('/api/ledger/:id', (c) => {
    const ok = ctx.store.deleteLedgerEntry(c.req.param('id'));
    if (!ok) return c.json({ error: 'Ledger entry not found' }, 404);
    ctx.sse.broadcast('ledger_updated', ctx.store.listLedger(undefined, 100));
    return c.json({ deleted: c.req.param('id') });
  });

  app.post('/api/ledger/dedupe', (c) => {
    const all = ctx.store.listLedger(undefined, 300);
    const seen = new Set<string>();
    const removedIds: string[] = [];
    for (const item of all) {
      const key = `${item.workspaceKey}::${item.title.trim().toLowerCase()}`;
      if (seen.has(key)) {
        if (ctx.store.deleteLedgerEntry(item.id)) removedIds.push(item.id);
      } else {
        seen.add(key);
      }
    }
    ctx.sse.broadcast('ledger_updated', ctx.store.listLedger(undefined, 100));
    return c.json({ ok: true, removedCount: removedIds.length, removedIds });
  });

  app.get('/api/knowledge/summary', (c) => {
    const ws = (c.req.query('workspaceDir') || '').trim() || undefined;
    const ledger = ctx.store.listLedger(ws, 150);
    const pitfalls = ctx.store.listPitfallEntries(ws, 150);
    let compactions: Array<{
      id: string;
      sessionId: string;
      sessionTitle: string;
      messageCount: number;
      mode: string;
      originalChars: number;
      compactedChars: number;
      summaryMarkdown: string;
      createdAt: string;
    }> = [];
    try {
      const tbl = ctx.store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_compactions'")
        .get() as { name?: string } | undefined;
      if (tbl?.name) {
        const titleMap = new Map(ctx.store.listSessions().map((s) => [s.id, s.title]));
        const rows = ctx.store.db
          .prepare('SELECT * FROM session_compactions ORDER BY created_at DESC LIMIT 50')
          .all() as Array<Record<string, unknown>>;
        compactions = rows.map((r) => {
          const sid = String(r.session_id || '');
          return {
            id: String(r.id),
            sessionId: sid,
            sessionTitle: titleMap.get(sid) || sid,
            messageCount: Number(r.message_count || 0),
            mode: String(r.mode || 'deterministic'),
            originalChars: Number(r.original_chars || 0),
            compactedChars: Number(r.compacted_chars || 0),
            summaryMarkdown: String(r.summary_markdown || ''),
            createdAt: String(r.created_at || ''),
          };
        });
      }
    } catch {}
    return c.json({
      counts: { ledger: ledger.length, pitfalls: pitfalls.length, compactions: compactions.length },
      ledger,
      pitfalls,
      compactions,
    });
  });

  // Repository-Level Pitfall Memory
  app.get('/api/pitfalls', (c) => {
    const workspaceDir = (c.req.query('workspaceDir') || '').trim();
    const q = (c.req.query('q') || '').trim();
    const limit = Number(c.req.query('limit') || 30);
    const items =
      workspaceDir && q
        ? ctx.store.searchPitfalls(workspaceDir, q, limit)
        : ctx.store.listPitfallEntries(workspaceDir || undefined, limit);
    return c.json({ pitfalls: items });
  });

  app.post('/api/pitfalls', async (c) => {
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || typeof raw.symptom !== 'string' || typeof raw.fixSummary !== 'string') {
      return c.json({ error: '请提供 symptom 与 fixSummary 字段' }, 400);
    }
    const ws = String(raw.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace || '').trim();
    if (!ws) return c.json({ error: '请提供 workspaceDir' }, 400);
    const entry = ctx.store.upsertPitfallEntry({
      workspaceDir: ws,
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
      errorSignature:
        typeof raw.errorSignature === 'string' && raw.errorSignature.trim() ? raw.errorSignature.trim() : uid('pit_sig'),
      command: typeof raw.command === 'string' ? raw.command : '',
      symptom: raw.symptom,
      fixSummary: raw.fixSummary,
      files: Array.isArray(raw.files) ? raw.files.map(String) : [],
    });
    return c.json(entry, 201);
  });

  app.delete('/api/pitfalls/:id', (c) => {
    const ok = ctx.store.deletePitfallEntry(c.req.param('id'));
    return ok ? c.json({ deleted: c.req.param('id') }) : c.json({ error: 'Pitfall entry not found' }, 404);
  });

  app.get('/api/pitfalls/export', (c) => {
    const workspaceDir = (c.req.query('workspaceDir') || '').trim() || undefined;
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 100)));
    const raw = ctx.store.listPitfallEntries(workspaceDir, limit);
    const items = raw.map((p) => ({
      errorSignature: p.errorSignature,
      command: p.command,
      symptom: sanitizeRepoPaths(p.symptom, workspaceDir),
      fixSummary: sanitizeRepoPaths(p.fixSummary, workspaceDir),
      files: p.files.map((f) => f.replace(/\\/g, '/').split('/').slice(-3).join('/')),
      hitCount: p.hitCount,
    }));
    return c.json({
      schemaVersion: 'agentbridge-pitfalls-v1',
      exportedAt: nowIso(),
      count: items.length,
      items,
    });
  });

  app.post('/api/pitfalls/import', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      targetWorkspaceDir?: string;
      items?: Array<{ errorSignature?: string; command?: string; symptom?: string; fixSummary?: string; files?: string[] }>;
    } | null;
    if (!body || !body.targetWorkspaceDir?.trim() || !Array.isArray(body.items)) {
      return c.json({ error: '请提供 targetWorkspaceDir 与 items 数组' }, 400);
    }
    const targetDir = body.targetWorkspaceDir.trim();
    let imported = 0;
    for (const item of body.items.slice(0, 100)) {
      const sig = String(item.errorSignature || '').trim();
      const fix = String(item.fixSummary || '').trim();
      if (!sig || !fix) continue;
      ctx.store.upsertPitfallEntry({
        workspaceDir: targetDir,
        sessionId: null,
        errorSignature: sig.slice(0, 200),
        command: String(item.command || 'imported').slice(0, 200),
        symptom: String(item.symptom || sig).slice(0, 600),
        fixSummary: fix.slice(0, 800),
        files: Array.isArray(item.files) ? item.files.map(String).slice(0, 12) : [],
      });
      imported++;
    }
    return c.json({ ok: true, imported, targetRepoKey: normalizeWorkspaceKey(targetDir) }, 201);
  });

  app.post('/api/pitfalls/sync-all', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      sourceWorkspaceDir?: string;
      targetWorkspaceDirs?: string[];
      minHitCount?: number;
    };
    const minHitCount = Math.max(1, Number(body.minHitCount || 1));
    const sourceDir = (body.sourceWorkspaceDir || '').trim() || undefined;
    const rawPitfalls = ctx.store.listPitfallEntries(sourceDir, 200).filter((p) => (p.hitCount || 1) >= minHitCount);
    const registeredDirs = ctx.controlPlane.listWorkspaces().map((w) => w.repoDir);
    const targets = Array.from(
      new Set(
        (Array.isArray(body.targetWorkspaceDirs) && body.targetWorkspaceDirs.length > 0
          ? body.targetWorkspaceDirs
          : registeredDirs
        )
          .map((d) => String(d || '').trim())
          .filter((d) => d && (!sourceDir || normalizeWorkspaceKey(d) !== normalizeWorkspaceKey(sourceDir)))
      )
    );

    let totalImported = 0;
    for (const targetDir of targets) {
      for (const p of rawPitfalls) {
        ctx.store.upsertPitfallEntry({
          workspaceDir: targetDir,
          sessionId: null,
          errorSignature: p.errorSignature,
          command: p.command,
          symptom: sanitizeRepoPaths(p.symptom, sourceDir),
          fixSummary: sanitizeRepoPaths(p.fixSummary, sourceDir),
          files: p.files.map((f) => f.replace(/\\/g, '/').split('/').slice(-3).join('/')),
        });
        totalImported++;
      }
    }

    return c.json({
      ok: true,
      sourcePitfalls: rawPitfalls.length,
      syncedWorkspaces: targets.length,
      totalImported,
    });
  });

  // Safe local image preview & workspace inspection / file picker
  app.get('/api/local-image', (c) => {
    const rawPath = c.req.query('path') || '';
    const allowed = getWorkspaceDirs(ctx.store.getConfig());
    const check = validateLocalImageRead(rawPath, allowed);
    if (!check.ok) return c.json({ error: check.error }, check.status as 400 | 403 | 404 | 413);
    try {
      const buf = fs.readFileSync(check.canonicalPath);
      return new Response(buf, {
        status: 200,
        headers: {
          'Content-Type': check.mime,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/api/workspace/inspect', (c) => {
    const rawDir = (c.req.query('dir') || '').trim();
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), rawDir || null);
      return c.json(inspectWorkspaceProjectHealth(safeDir));
    } catch (err) {
      return c.json(
        { ok: false, exists: false, hasProjectMarker: false, markers: [], dir: rawDir, error: err instanceof Error ? err.message : String(err) },
        403
      );
    }
  });

  app.get('/api/workspace/files', (c) => {
    const rawDir = (c.req.query('dir') || '').trim();
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), rawDir || null);
      if (!fs.existsSync(safeDir) || !fs.statSync(safeDir).isDirectory()) {
        return c.json({ error: '目录不存在' }, 404);
      }
      return c.json({ dir: safeDir, entries: listWorkspaceDirectory(safeDir) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }
  });

  app.get('/api/workspaces/discover', (c) => {
    const rawDir = (c.req.query('repoDir') || '').trim();
    if (!rawDir) return c.json({ error: '请提供 repoDir 参数' }, 400);
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), rawDir);
      return c.json(discoverRepoAgentBridgeConfig(safeDir));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Session-level Port Lease Allocator
  app.get('/api/ops/port-leases', (c) => {
    const sessionId = (c.req.query('sessionId') || '').trim() || undefined;
    return c.json({ leases: defaultPortLeaseAllocator.list(sessionId) });
  });

  app.post('/api/sessions/:id/ports/lease', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { label?: string; preferredPort?: number };
    try {
      const lease = await defaultPortLeaseAllocator.acquire(sess.id, body.label || 'dev-server', body.preferredPort);
      return c.json(lease, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  app.delete('/api/sessions/:id/ports', (c) => {
    const sessionId = c.req.param('id');
    return c.json({ ok: true, released: defaultPortLeaseAllocator.releaseSession(sessionId) });
  });
}
