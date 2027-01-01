import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AgentBridgeStore } from '../src/server/storage/db.js';
import { migrateLegacyDataIfNeeded } from '../src/server/storage/migrate-legacy.js';
import { createIsolatedTestHub } from './helpers/test-server.js';

describe('SQLite Storage, Legacy Migration & Runtime Reconciliation', () => {
  it('idempotently migrates legacy state.json + history.jsonl, heals stuck states, and scrubs test pollution', async () => {
    const hub = await createIsolatedTestHub({
      seedDataFn: (dataDir, workspaceDir) => {
        const legacyState = {
          config: {
            geminiModel: 'Neon',
            writePolicy: { mode: 'approval_required', defaultWorkspace: workspaceDir, allowedDirs: [workspaceDir] },
          },
          channels: [{ id: 'general-hub', name: 'general-hub', topic: 'Main', createdAt: '2026-12-30T00:00:00Z' }],
          agents: [
            { id: 'you', name: 'Human', handle: 'you', status: 'online', lastAction: 'idle', lastSeen: '2026-12-30T00:00:00Z' },
            { id: 'codex', name: 'Codex', handle: 'codex', status: 'busy', lastAction: 'codex_running', lastSeen: '2026-12-30T00:00:00Z' },
          ],
          sessions: [
            {
              id: 'sess_real_1',
              title: '真实架构讨论',
              goal: '升级存储层到 SQLite',
              workspaceDir,
              channelId: 'general-hub',
              participants: ['gemini', 'codex'],
              status: 'running',
              maxRounds: 6,
              currentRound: 2,
              geminiRoomId: 'room_legacy_99',
              codexConversationId: 'thr_legacy_88',
              createdAt: '2026-12-30T00:00:00Z',
              updatedAt: '2026-12-30T00:00:00Z',
            },
            {
              id: 'sess_polluted',
              title: '__v21_regression_test__',
              goal: 'polluted test session',
              channelId: 'general-hub',
              participants: ['gemini'],
              status: 'idle',
              createdAt: '2026-12-30T00:00:00Z',
              updatedAt: '2026-12-30T00:00:00Z',
            },
          ],
          messages: [
            {
              id: 'msg_real_1',
              channelId: 'general-hub',
              sessionId: 'sess_real_1',
              senderId: 'you',
              content: '请评估 SQLite WAL 方案与全文索引性能',
              mentions: ['codex'],
              deliveries: [{ targetId: 'codex', transport: 'codex-cli', status: 'thinking', at: '2026-12-30T00:01:00Z' }],
              createdAt: '2026-12-30T00:01:00Z',
            },
            {
              id: 'msg_orphan',
              channelId: 'general-hub',
              sessionId: 'sess_deleted_old',
              senderId: 'codex',
              content: 'orphan message',
              createdAt: '2026-12-30T00:02:00Z',
            },
          ],
          pendingWrites: [
            {
              id: 'wr_real_1',
              sessionId: 'sess_real_1',
              targetPath: path.join(workspaceDir, 'plan.md'),
              content: '# Architecture Plan',
              status: 'pending',
              requestedBy: 'codex',
              createdAt: '2026-12-30T00:03:00Z',
            },
            {
              id: 'wr_polluted',
              sessionId: 'sess_polluted',
              targetPath: path.join(workspaceDir, 'ADR-__v21_regression_test__.md'),
              content: 'junk',
              status: 'auto_approved',
              requestedBy: 'orchestrator',
              createdAt: '2026-12-30T00:03:00Z',
            },
          ],
          decisionLedger: [
            {
              id: 'ldg_real_1',
              title: '采用 Node 22 内置 SQLite',
              summary: '免 Windows C++ 原生编译依赖',
              workspaceDir,
              createdAt: '2026-12-30T00:04:00Z',
            },
          ],
        };
        fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(legacyState), 'utf8');
        fs.writeFileSync(
          path.join(dataDir, 'history.jsonl'),
          `${JSON.stringify({
            recordType: 'message',
            id: 'msg_hist_extra',
            channelId: 'general-hub',
            sessionId: 'sess_real_1',
            senderId: 'codex',
            content: 'FTS5 search works great with English keywords',
            createdAt: '2026-12-30T00:05:00Z',
          })}\n`,
          'utf8'
        );
      },
    });

    try {
      // Check backup exists
      const backupsDir = path.join(hub.dataDir, 'backups');
      const entries = fs.readdirSync(backupsDir);
      assert.ok(entries.some((e) => e.startsWith('legacy-migration-')));

      // Verify state via API
      const st = (await (await fetch(`${hub.url}/api/state`, { headers: hub.authHeaders })).json()) as any;
      assert.equal(st.sessions.length, 1);
      assert.equal(st.sessions[0].id, 'sess_real_1');
      // Healed running -> paused
      assert.equal(st.sessions[0].status, 'paused');
      // Preserved provider threads
      assert.equal(st.sessions[0].providerThreads.gemini, 'room_legacy_99');
      assert.equal(st.sessions[0].providerThreads.codex, 'thr_legacy_88');

      // Healed codex busy -> online
      const codex = st.agents.find((a: any) => a.id === 'codex');
      assert.equal(codex.status, 'online');

      // Scrubbed polluted write proposal, kept real one
      assert.equal(st.writeProposals.length, 1);
      assert.equal(st.writeProposals[0].id, 'wr_real_1');

      // Healed thinking delivery -> interrupted
      const msg1 = st.messages.find((m: any) => m.id === 'msg_real_1');
      assert.equal(msg1.deliveries[0].status, 'interrupted');

      // FTS5 English search + CJK Chinese substring search both work
      const enSearch = (await (
        await fetch(`${hub.url}/api/history/search?q=FTS5`, { headers: hub.authHeaders })
      ).json()) as any;
      assert.equal(enSearch.totalMatched, 1);

      const zhSearch = (await (
        await fetch(`${hub.url}/api/history/search?q=${encodeURIComponent('全文索引')}`, { headers: hub.authHeaders })
      ).json()) as any;
      assert.equal(zhSearch.totalMatched, 1);

      // Re-running migration is idempotent (does not duplicate)
      const secondStore = new AgentBridgeStore(hub.dataDir, hub.workspaceDir);
      const rerun = migrateLegacyDataIfNeeded(secondStore);
      assert.equal(rerun.migrated, false);
      secondStore.close();

      // Cascade delete cleans messages cleanly
      const del = await fetch(`${hub.url}/api/sessions/sess_real_1`, {
        method: 'DELETE',
        headers: hub.authHeaders,
      });
      assert.equal(del.status, 200);
      const afterMsgs = (await (
        await fetch(`${hub.url}/api/messages?sessionId=sess_real_1`, { headers: hub.authHeaders })
      ).json()) as any;
      assert.equal(afterMsgs.count, 0);
    } finally {
      await hub.close();
    }
  });
});
