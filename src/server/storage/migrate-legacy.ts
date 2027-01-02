import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_BUDGET_POLICY,
  HubConfigSchema,
  type ArenaRecord,
  type BlackboardPin,
  type Channel,
  type Delivery,
  type LedgerEntry,
  type Message,
  type Session,
  type StateTransition,
  type VerificationRun,
  type Watchdog,
  type WriteProposal,
} from '../../shared/schemas.js';
import { normalizeWorkspaceKey, nowIso, safeJsonParse, sha256, uid } from '../utils/ids.js';
import type { AgentBridgeStore, StoredAgent } from './db.js';

const TEST_POLLUTION_MARKERS = ['__v21_regression_test__', '__v22_wd__', '__v23_'];

function isTestPollutionText(value: unknown): boolean {
  const s = String(value ?? '');
  return TEST_POLLUTION_MARKERS.some((m) => s.includes(m));
}

export interface MigrationSummary {
  migrated: boolean;
  backupDir: string | null;
  importedSessions: number;
  importedMessages: number;
  importedWrites: number;
  importedLedger: number;
  scrubbedTestItems: number;
}

/**
 * Idempotently imports legacy `data/state.json` and `data/history.jsonl` into SQLite on first boot,
 * creating a full backup first, healing stuck runtime states, externalizing large blobs,
 * and scrubbing regression-test pollution.
 */
export function migrateLegacyDataIfNeeded(store: AgentBridgeStore): MigrationSummary {
  if (store.getMeta('legacy_migrated_v3') === '1') {
    return {
      migrated: false,
      backupDir: null,
      importedSessions: 0,
      importedMessages: 0,
      importedWrites: 0,
      importedLedger: 0,
      scrubbedTestItems: 0,
    };
  }

  const stateFile = path.join(store.dataDir, 'state.json');
  const historyFile = path.join(store.dataDir, 'history.jsonl');
  if (!fs.existsSync(stateFile) && !fs.existsSync(historyFile)) {
    store.setMeta('legacy_migrated_v3', '1');
    return {
      migrated: false,
      backupDir: null,
      importedSessions: 0,
      importedMessages: 0,
      importedWrites: 0,
      importedLedger: 0,
      scrubbedTestItems: 0,
    };
  }

  // 1. Always preserve untouched backup before migrating
  const stamp = nowIso().replace(/[:.]/g, '-').slice(0, 19);
  const backupDir = path.join(store.blobs.backupsDir, `legacy-migration-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true });
  if (fs.existsSync(stateFile)) {
    fs.copyFileSync(stateFile, path.join(backupDir, 'state.json'));
  }
  if (fs.existsSync(historyFile)) {
    fs.copyFileSync(historyFile, path.join(backupDir, 'history.jsonl'));
  }

  const legacyState = fs.existsSync(stateFile)
    ? safeJsonParse<Record<string, unknown> | null>(fs.readFileSync(stateFile, 'utf8'), null)
    : null;

  let importedSessions = 0;
  let importedMessages = 0;
  let importedWrites = 0;
  let importedLedger = 0;
  let scrubbedTestItems = 0;

  store.transaction(() => {
    if (legacyState) {
      // Config
      if (legacyState.config && typeof legacyState.config === 'object') {
        const lc = legacyState.config as Record<string, Record<string, unknown> | undefined>;
        const merged = HubConfigSchema.safeParse({
          ...store.getConfig(),
          ...lc,
          writePolicy: {
            ...store.getConfig().writePolicy,
            ...(lc.writePolicy || {}),
          },
          workbuddy: {
            ...store.getConfig().workbuddy,
            ...(lc.workbuddy || {}),
          },
          codex: {
            ...store.getConfig().codex,
            ...(lc.codex || {}),
          },
          subscriptionSafe: {
            ...store.getConfig().subscriptionSafe,
            ...(lc.subscriptionSafe || {}),
          },
        });
        if (merged.success) {
          store.saveConfig(merged.data);
        }
      }

      // Channels
      for (const ch of Array.isArray(legacyState.channels) ? legacyState.channels : []) {
        if (!ch?.id) continue;
        const channel: Channel = {
          id: String(ch.id),
          name: String(ch.name || ch.id),
          topic: String(ch.topic || ''),
          createdAt: String(ch.createdAt || nowIso()),
        };
        store.upsertChannel(channel);
      }

      // Agents (heal stale busy status)
      for (const ag of Array.isArray(legacyState.agents) ? legacyState.agents : []) {
        if (!ag?.id) continue;
        const id = String(ag.id).toLowerCase();
        const providerId =
          id === 'you'
            ? 'human'
            : id === 'gemini'
              ? 'gemini-web'
              : id === 'codex'
                ? 'codex'
                : id === 'workbuddy'
                  ? 'workbuddy'
                  : id === 'claude'
                    ? 'claude-code'
                    : 'mcp';
        const rawStatus = String(ag.status || 'online');
        const healedStatus = rawStatus === 'busy' ? 'online' : (['online', 'offline', 'cooldown'].includes(rawStatus) ? rawStatus : 'online');
        const stored: StoredAgent = {
          id,
          name: String(ag.name || id),
          handle: String(ag.handle || id).toLowerCase(),
          providerId,
          providerLabel: String(ag.provider || ag.providerLabel || providerId),
          role: String(ag.role || ''),
          color: /^#[0-9a-fA-F]{3,8}$/.test(String(ag.color || '')) ? String(ag.color) : '#818cf8',
          avatar: String(ag.avatar || id.slice(0, 2).toUpperCase()),
          status: healedStatus as StoredAgent['status'],
          routingMode: (['manual', 'mentions_only', 'all_messages'].includes(ag.routingMode)
            ? ag.routingMode
            : 'mentions_only') as StoredAgent['routingMode'],
          webhookUrl: String(ag.webhookUrl || ''),
          authToken: String(ag.authToken || ''),
          hasAuthToken: Boolean(ag.authToken),
          sandboxAutoReply: Boolean(ag.sandboxAutoReply),
          lastAckAt: ag.lastAckAt ? String(ag.lastAckAt) : null,
          lastAction: String(ag.lastAction || 'idle').endsWith('_running') ? 'idle' : String(ag.lastAction || 'idle'),
          capabilities: Array.isArray(ag.capabilities) ? ag.capabilities.map(String) : [],
          lastSeen: String(ag.lastSeen || nowIso()),
        };
        store.upsertAgent(stored);
      }

      // Sessions
      const validSessionIds = new Set<string>();
      const legacyRooms = (legacyState.geminiWebRooms || {}) as Record<string, string>;
      for (const s of Array.isArray(legacyState.sessions) ? legacyState.sessions : []) {
        if (!s?.id) continue;
        if (isTestPollutionText(s.title) || isTestPollutionText(s.goal)) {
          scrubbedTestItems += 1;
          continue;
        }
        const providerThreads: Record<string, string> = {};
        const geminiRoomId = s.geminiRoomId || legacyRooms[`session:${s.id}`];
        if (geminiRoomId) providerThreads.gemini = String(geminiRoomId);
        if (s.codexConversationId) providerThreads.codex = String(s.codexConversationId);

        const rawStatus = String(s.status || 'idle');
        const healedStatus =
          rawStatus === 'running' || rawStatus === 'waiting_agent' || rawStatus === 'verifying'
            ? 'paused'
            : (['idle', 'paused', 'completed', 'stopped'].includes(rawStatus) ? rawStatus : 'idle');

        const session: Session = {
          id: String(s.id),
          title: String(s.title || '未命名会话'),
          autoTitle: Boolean(s.autoTitle),
          goal: String(s.goal || ''),
          workspaceDir: String(s.workspaceDir || ''),
          channelId: String(s.channelId || 'general-hub'),
          participants: Array.isArray(s.participants) && s.participants.length > 0 ? s.participants.map(String) : ['gemini'],
          sessionMode: (['multi_agent', 'solo_gemini', 'code_architect', 'creative_design', 'research_analyst'].includes(s.sessionMode)
            ? s.sessionMode
            : 'multi_agent') as Session['sessionMode'],
          geminiModel: String(s.geminiModel || 'Helium'),
          geminiMode: s.geminiMode === 'chat' ? 'chat' : 'task',
          systemPrompt: String(s.systemPrompt || ''),
          mode: s.mode === 'manual_mcp' ? 'manual_mcp' : 'unattended',
          executionEngine: (['autonomous', 'parallel_blind', 'dynamic_router', 'mcp_inbox', 'bridge_push', 'sandbox'].includes(s.executionEngine)
            ? s.executionEngine
            : 'autonomous') as Session['executionEngine'],
          debatePreset: (['balanced', 'red_blue', 'code_review', 'feasibility_audit', 'dev_pipeline'].includes(s.debatePreset)
            ? s.debatePreset
            : 'balanced') as Session['debatePreset'],
          autoVerifyCmd: String(s.autoVerifyCmd || ''),
          requireVerifyBeforeConsensus: Boolean(s.requireVerifyBeforeConsensus),
          silentContract: Boolean(s.silentContract),
          maxRounds: Math.min(30, Math.max(1, Number(s.maxRounds || 6))),
          currentRound: Math.max(0, Number(s.currentRound || 0)),
          cooldownSec: Math.min(120, Math.max(1, Number(s.cooldownSec || 3))),
          status: healedStatus as Session['status'],
          currentSpeaker: null,
          turnEpoch: 1,
          stepOnly: false,
          consecutiveErrors: 0,
          consensusVotes: Array.isArray(s.consensusVotes) ? s.consensusVotes.map(String) : [],
          consensusScores: {},
          providerThreads,
          geminiConversationUrl: s.geminiConversationUrl ? String(s.geminiConversationUrl) : null,
          geminiPromptInjectedAt: s.geminiPromptInjectedAt ? String(s.geminiPromptInjectedAt) : null,
          agentCursors: s.agentCursors && typeof s.agentCursors === 'object' ? s.agentCursors : {},
          activeBlindBatch: null,
          lastAutoVerifyFingerprint: null,
          forkedFromSessionId: s.forkedFromSessionId ? String(s.forkedFromSessionId) : null,
          forkedAtMessageId: s.forkedAtMessageId ? String(s.forkedAtMessageId) : null,
          digest: s.digest || null,
          isolationMode: 'shared',
          worktree: null,
          budgetPolicy: { ...DEFAULT_BUDGET_POLICY },
          createdAt: String(s.createdAt || nowIso()),
          updatedAt: String(s.updatedAt || nowIso()),
        };

        store.upsertSession(session);
        validSessionIds.add(session.id);
        importedSessions += 1;

        for (const pin of Array.isArray(s.blackboardPinned) ? s.blackboardPinned : []) {
          if (!pin?.text) continue;
          const record: BlackboardPin = {
            id: String(pin.id || uid('pin')),
            sessionId: session.id,
            text: String(pin.text).slice(0, 400),
            kind: (['consensus', 'constraint', 'verification'].includes(pin.kind) ? pin.kind : 'consensus') as BlackboardPin['kind'],
            by: String(pin.by || 'you'),
            createdAt: String(pin.createdAt || nowIso()),
          };
          store.addBlackboardPin(record);
        }

        for (const vr of Array.isArray(s.verificationRuns) ? s.verificationRuns : []) {
          if (!vr?.command) continue;
          const run: VerificationRun = {
            id: String(vr.id || uid('ver')),
            sessionId: session.id,
            command: String(vr.command),
            cwd: String(vr.cwd || session.workspaceDir || ''),
            exitCode: Number(vr.exitCode ?? -1),
            ok: Boolean(vr.ok ?? vr.exitCode === 0),
            durationMs: Math.max(0, Number(vr.durationMs || 0)),
            stdout: String(vr.stdout || '').slice(0, 4000),
            stderr: String(vr.stderr || '').slice(0, 4000),
            timedOut: Boolean(vr.timedOut),
            at: String(vr.at || nowIso()),
          };
          store.addVerificationRun(run);
        }

        for (const tr of Array.isArray(s.stateTransitions) ? s.stateTransitions : []) {
          const rec: StateTransition = {
            id: String(tr.id || uid('tr')),
            sessionId: session.id,
            fromStatus: String(tr.from || 'idle'),
            toStatus: String(tr.to || 'idle'),
            round: Math.max(0, Number(tr.round || 0)),
            maxRounds: Math.max(1, Number(tr.maxRounds || session.maxRounds)),
            speaker: tr.speaker ? String(tr.speaker) : null,
            reason: String(tr.reason || ''),
            at: String(tr.at || nowIso()),
          };
          store.addStateTransition(rec);
        }
      }

      // Messages from state.json (skip orphaned deleted-session test messages)
      const seenMsgIds = new Set<string>();
      const importMessage = (rawM: unknown) => {
        const m = rawM as Record<string, unknown> | null;
        if (!m?.id || seenMsgIds.has(String(m.id))) return;
        if (isTestPollutionText(String(m.content || ''))) {
          scrubbedTestItems += 1;
          return;
        }
        const sid = m.sessionId ? String(m.sessionId) : null;
        if (sid && !validSessionIds.has(sid)) {
          scrubbedTestItems += 1;
          return;
        }
        seenMsgIds.add(String(m.id));
        const deliveries: Delivery[] = (Array.isArray(m.deliveries) ? m.deliveries : []).map((rawD: unknown) => {
          const d = (rawD && typeof rawD === 'object' ? rawD : {}) as Record<string, unknown>;
          const rawSt = String(d.status || 'delivered');
          const status =
            rawSt === 'thinking' || rawSt === 'pending' || rawSt === 'streaming'
              ? 'interrupted'
              : (['delivered', 'failed', 'aborted', 'interrupted'].includes(rawSt) ? rawSt : 'delivered');
          return {
            id: uid('del'),
            messageId: String(m.id),
            targetAgentId: String(d.targetId || d.agentId || 'unknown').toLowerCase(),
            transport: String(d.transport || 'legacy'),
            status: status as Delivery['status'],
            durationMs: d.latencyMs != null ? Number(d.latencyMs) : d.durationMs != null ? Number(d.durationMs) : null,
            error: d.error ? String(d.error) : null,
            at: String(d.at || m.createdAt || nowIso()),
          };
        });
        const msg: Message = {
          id: String(m.id),
          channelId: String(m.channelId || 'general-hub'),
          sessionId: sid,
          senderId: String(m.senderId || 'you').toLowerCase(),
          content: String(m.content || ''),
          mentions: Array.isArray(m.mentions) ? m.mentions.map(String) : [],
          replyTo: m.replyTo ? String(m.replyTo) : null,
          threadId: m.threadId ? String(m.threadId) : sid,
          hopCount: Math.max(0, Number(m.hopCount || 0)),
          roundNumber: m.roundNumber != null ? Number(m.roundNumber) : null,
          sourceTransport: String(m.sourceTransport || 'legacy'),
          payload: m.payload && typeof m.payload === 'object' ? (m.payload as Record<string, unknown>) : null,
          deliveries,
          createdAt: String(m.createdAt || nowIso()),
        };
        store.insertMessage(msg);
        importedMessages += 1;
      };

      for (const m of Array.isArray(legacyState.messages) ? legacyState.messages : []) {
        importMessage(m);
      }

      // Also pick up any archived history.jsonl messages belonging to surviving sessions
      if (fs.existsSync(historyFile)) {
        const lines = fs.readFileSync(historyFile, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          const rec = safeJsonParse<Record<string, unknown> | null>(line, null);
          if (rec && rec.recordType === 'message') {
            importMessage(rec);
          }
        }
      }

      // Write proposals (externalize content blobs)
      for (const w of Array.isArray(legacyState.pendingWrites) ? legacyState.pendingWrites : []) {
        if (!w?.id || !w?.targetPath) continue;
        if (isTestPollutionText(w.targetPath) || isTestPollutionText(w.reason)) {
          scrubbedTestItems += 1;
          continue;
        }
        const sid = w.sessionId && validSessionIds.has(String(w.sessionId)) ? String(w.sessionId) : null;
        const contentStr = typeof w.content === 'string' ? w.content : '';
        const contentBlobId = contentStr ? store.blobs.writeTextBlob(contentStr, 'wr') : null;
        let backupBlobId: string | null = null;
        let preWriteSha256: string | null = null;
        if (w.backupPath && fs.existsSync(String(w.backupPath))) {
          try {
            const buf = fs.readFileSync(String(w.backupPath));
            backupBlobId = store.blobs.writeBufferBlob(buf, 'bak');
            preWriteSha256 = sha256(buf);
          } catch {}
        }
        const proposal: WriteProposal = {
          id: String(w.id),
          sessionId: sid,
          messageId: w.messageId ? String(w.messageId) : null,
          requestedBy: String(w.requestedBy || 'gemini').toLowerCase(),
          targetPath: String(w.targetPath),
          sourcePath: w.sourcePath ? String(w.sourcePath) : null,
          kind: w.sourcePath ? 'copy' : w.mode === 'append' ? 'append' : 'overwrite',
          status: (['pending', 'approved', 'auto_approved', 'rejected', 'failed', 'rolled_back'].includes(w.status)
            ? w.status
            : 'pending') as WriteProposal['status'],
          sizeBytes: Math.max(0, Number(w.sizeBytes || Buffer.byteLength(contentStr, 'utf8'))),
          bytesWritten: Math.max(0, Number(w.bytesWritten || 0)),
          existsBefore: Boolean(w.existsBefore ?? w.existedBeforeWrite),
          preWriteSha256,
          postWriteSha256: null,
          backupBlobId,
          contentBlobId,
          preview: String(w.preview || contentStr.slice(0, 600)),
          diff: w.diff && typeof w.diff === 'object' ? w.diff : null,
          reason: String(w.reason || ''),
          rejectReason: w.rejectReason ? String(w.rejectReason) : null,
          error: w.error ? String(w.error) : null,
          resolvedBy: w.resolvedBy ? String(w.resolvedBy) : null,
          createdAt: String(w.createdAt || nowIso()),
          resolvedAt: w.resolvedAt ? String(w.resolvedAt) : null,
          rolledBackAt: w.rolledBackAt ? String(w.rolledBackAt) : null,
        };
        store.upsertWriteProposal(proposal);
        importedWrites += 1;
      }

      // Decision ledger
      for (const l of Array.isArray(legacyState.decisionLedger) ? legacyState.decisionLedger : []) {
        if (!l?.title || !l?.summary) continue;
        if (isTestPollutionText(l.title) || isTestPollutionText(l.summary)) {
          scrubbedTestItems += 1;
          continue;
        }
        const entry: LedgerEntry = {
          id: String(l.id || uid('ldg')),
          title: String(l.title).slice(0, 120),
          summary: String(l.summary).slice(0, 600),
          tags: Array.isArray(l.tags) ? l.tags.map(String) : [],
          workspaceDir: String(l.workspaceDir || ''),
          workspaceKey: normalizeWorkspaceKey(l.workspaceDir),
          sourceSessionId: l.sourceSessionId && validSessionIds.has(String(l.sourceSessionId)) ? String(l.sourceSessionId) : null,
          active: l.active !== false,
          createdAt: String(l.createdAt || nowIso()),
        };
        store.insertLedgerEntry(entry);
        importedLedger += 1;
      }

      // Arenas
      for (const a of Array.isArray(legacyState.arenas) ? legacyState.arenas : []) {
        if (!a?.id || !a?.branchA?.sessionId || !a?.branchB?.sessionId) continue;
        if (!validSessionIds.has(String(a.branchA.sessionId)) || !validSessionIds.has(String(a.branchB.sessionId))) {
          continue;
        }
        const rec: ArenaRecord = {
          id: String(a.id),
          sourceSessionId: String(a.sourceSessionId || ''),
          goal: String(a.goal || ''),
          branchASessionId: String(a.branchA.sessionId),
          branchALabel: String(a.branchA.label || '分支 A'),
          branchBSessionId: String(a.branchB.sessionId),
          branchBLabel: String(a.branchB.label || '分支 B'),
          winner: a.winner === 'A' || a.winner === 'B' || a.winner === 'tie' ? a.winner : null,
          notes: String(a.notes || ''),
          createdAt: String(a.createdAt || nowIso()),
          updatedAt: String(a.updatedAt || nowIso()),
        };
        store.upsertArena(rec);
      }

      // Watchdogs
      for (const wd of Array.isArray(legacyState.watchdogs) ? legacyState.watchdogs : []) {
        if (!wd?.id || !wd?.command) continue;
        if (isTestPollutionText(wd.name) || isTestPollutionText(wd.command)) {
          scrubbedTestItems += 1;
          continue;
        }
        const w: Watchdog = {
          id: String(wd.id),
          name: String(wd.name || wd.command.slice(0, 32)),
          workspaceDir: String(wd.workspaceDir || ''),
          command: String(wd.command),
          intervalSec: Math.max(60, Number(wd.intervalSec || 300)),
          enabled: Boolean(wd.enabled),
          runCount: Math.max(0, Number(wd.runCount || 0)),
          failCount: Math.max(0, Number(wd.failCount || 0)),
          lastRunAt: wd.lastRunAt ? String(wd.lastRunAt) : null,
          lastOk: wd.lastOk === null || wd.lastOk === undefined ? null : Boolean(wd.lastOk),
          lastExitCode: wd.lastExitCode != null ? Number(wd.lastExitCode) : null,
          lastDurationMs: wd.lastDurationMs != null ? Number(wd.lastDurationMs) : null,
          lastOutput: String(wd.lastOutput || ''),
          createdAt: String(wd.createdAt || nowIso()),
        };
        store.upsertWatchdog(w);
      }
    }

    store.setMeta('legacy_migrated_v3', '1');
    store.setMeta('legacy_migrated_at', nowIso());
  });

  return {
    migrated: true,
    backupDir,
    importedSessions,
    importedMessages,
    importedWrites,
    importedLedger,
    scrubbedTestItems,
  };
}
