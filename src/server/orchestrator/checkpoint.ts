import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Session } from '../../shared/schemas.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';

export interface SessionCheckpoint {
  id: string;
  sessionId: string;
  label: string;
  createdAt: string;
  round: number;
  status: Session['status'];
  workspaceDir: string;
  gitHead: string | null;
  branchName: string | null;
  autoVerifyCmd: string;
  visualVerify: Session['visualVerify'];
  lastMessageId: string | null;
  messageCount: number;
}

function getGitHeadSafe(dir: string): string | null {
  if (!dir || !fs.existsSync(dir)) return null;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim() || null;
  } catch {
    return null;
  }
}

function checkpointsDirFor(store: AgentBridgeStore, sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(store.dataDir, 'checkpoints', safeId);
}

export function createSessionCheckpoint(
  store: AgentBridgeStore,
  sessionId: string,
  label?: string
): SessionCheckpoint | null {
  const sess = store.getSession(sessionId);
  if (!sess) return null;
  const msgs = store.listMessages({ sessionId, limit: 500 });
  const cp: SessionCheckpoint = {
    id: uid('chk'),
    sessionId: sess.id,
    label: (label || `Round ${sess.currentRound} checkpoint`).trim().slice(0, 120),
    createdAt: nowIso(),
    round: sess.currentRound,
    status: sess.status,
    workspaceDir: sess.workspaceDir,
    gitHead: getGitHeadSafe(sess.worktree?.worktreePath || sess.workspaceDir),
    branchName: sess.worktree?.branchName || null,
    autoVerifyCmd: sess.autoVerifyCmd,
    visualVerify: sess.visualVerify ? { ...sess.visualVerify } : null,
    lastMessageId: msgs.length > 0 ? msgs[msgs.length - 1]!.id : null,
    messageCount: msgs.length,
  };

  const dir = checkpointsDirFor(store, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${cp.id}.json`), JSON.stringify(cp, null, 2), 'utf8');
  return cp;
}

export function listSessionCheckpoints(store: AgentBridgeStore, sessionId: string): SessionCheckpoint[] {
  const dir = checkpointsDirFor(store, sessionId);
  if (!fs.existsSync(dir)) return [];
  const items: SessionCheckpoint[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as SessionCheckpoint;
      if (parsed && parsed.id && parsed.sessionId === sessionId) items.push(parsed);
    } catch {
      // ignore corrupt checkpoint file
    }
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function resumeSessionFromCheckpoint(
  store: AgentBridgeStore,
  sessionId: string,
  checkpointId?: string
): { checkpoint: SessionCheckpoint; session: Session } | null {
  const sess = store.getSession(sessionId);
  if (!sess) return null;
  const list = listSessionCheckpoints(store, sessionId);
  const cp = checkpointId ? list.find((c) => c.id === checkpointId) : list[0];
  if (!cp) return null;

  sess.status = 'idle';
  sess.currentRound = cp.round;
  sess.consecutiveErrors = 0;
  sess.autoVerifyCmd = cp.autoVerifyCmd;
  sess.visualVerify = cp.visualVerify ? { ...cp.visualVerify } : null;
  sess.updatedAt = nowIso();
  store.upsertSession(sess);

  return { checkpoint: cp, session: sess };
}

export function forkSessionFromCheckpoint(
  store: AgentBridgeStore,
  sessionId: string,
  checkpointId?: string,
  customTitle?: string
): { checkpoint: SessionCheckpoint; forkedSession: Session; copiedMessages: number } | null {
  const sess = store.getSession(sessionId);
  if (!sess) return null;
  const list = listSessionCheckpoints(store, sessionId);
  const cp = checkpointId ? list.find((c) => c.id === checkpointId) : list[0];
  if (!cp) return null;

  const now = nowIso();
  const newId = uid('sess');
  const forked: Session = {
    ...sess,
    id: newId,
    title: (customTitle || `${sess.title} (Fork R${cp.round})`).trim().slice(0, 120),
    status: 'idle',
    currentRound: cp.round,
    currentSpeaker: null,
    turnEpoch: 0,
    stepOnly: false,
    consecutiveErrors: 0,
    autoVerifyCmd: cp.autoVerifyCmd,
    visualVerify: cp.visualVerify ? { ...cp.visualVerify } : null,
    worktree: null,
    createdAt: now,
    updatedAt: now,
  };
  store.upsertSession(forked);

  const msgs = store.listMessages({ sessionId: sess.id, limit: 500 });
  let copiedMessages = 0;
  for (const m of msgs) {
    store.insertMessage({
      ...m,
      id: uid('msg'),
      sessionId: forked.id,
      deliveries: [],
    });
    copiedMessages += 1;
    if (cp.lastMessageId && m.id === cp.lastMessageId) break;
  }

  return { checkpoint: cp, forkedSession: forked, copiedMessages };
}
