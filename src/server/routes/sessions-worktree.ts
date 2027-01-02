import type { Hono } from 'hono';
import type { AppContext } from '../app-context.js';
import { previewMergeTrain } from '../git/merge-train.js';
import type { WorktreeMergeStrategy } from '../git/worktree-manager.js';

export function registerSessionWorktreeRoutes(app: Hono, ctx: AppContext): void {
  // ==================== M1: SESSION GIT WORKTREE SANDBOX ====================

  app.post('/api/sessions/:id/worktree/provision', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { baseRepoDir?: string; baseRef?: string };
    try {
      const res = await ctx.worktrees.provision(c.req.param('id'), {
        baseRepoDir: body.baseRepoDir,
        baseRef: body.baseRef,
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/sessions/:id/worktree/diff', async (c) => {
    try {
      const diff = await ctx.worktrees.getDiff(c.req.param('id'));
      return c.json(diff);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/worktree/merge', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      strategy?: WorktreeMergeStrategy;
      commitMessage?: string;
      cleanup?: boolean;
      confirmed?: boolean;
      autoCommitDirty?: boolean;
      force?: boolean;
    };
    const strategy: WorktreeMergeStrategy =
      body.strategy === 'cherry_pick' || body.strategy === 'ff_only' ? body.strategy : 'squash';
    try {
      const sid = c.req.param('id');
      // M41: Merge-Train conflict preflight guard before worktree merge (bypass with force: true)
      if (!body.force) {
        const wt = ctx.store.getSessionWorktree(sid);
        if (wt && wt.status === 'active') {
          const peers = ctx.store
            .listSessionWorktrees('active')
            .filter((w) => w.baseRepoDir === wt.baseRepoDir);
          if (peers.length >= 2) {
            const branches = peers.map((w) => w.branchName).filter(Boolean);
            const preflight = await previewMergeTrain(ctx.store, wt.baseRepoDir, branches);
            const hit = preflight.pairwise.find(
              (p) => (p.branchA === wt.branchName || p.branchB === wt.branchName) && !p.clean
            );
            if (hit) {
              return c.json(
                {
                  error: `Merge-Train 预检发现并发分支冲突（${hit.conflictFiles.join(', ') || '重叠变更'}），请先解决冲突或传入 force: true`,
                  preflight,
                },
                409
              );
            }
          }
        }
      }
      const res = await ctx.worktrees.merge(sid, {
        strategy,
        commitMessage: body.commitMessage,
        cleanup: body.cleanup,
        confirmed: Boolean(body.confirmed),
        autoCommitDirty: body.autoCommitDirty,
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/sessions/:id/worktree', async (c) => {
    const deleteBranch = c.req.query('deleteBranch') === 'true' || c.req.query('deleteBranch') === '1';
    const status = c.req.query('status') === 'abandoned' ? 'abandoned' : 'removed';
    try {
      const res = await ctx.worktrees.remove(c.req.param('id'), { deleteBranch, status });
      return c.json(res);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
}
