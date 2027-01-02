import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentBridgeStore } from '../storage/db.js';
import { redactObjectDeep } from '../security/dlp-redactor.js';
import { nowIso, uid } from '../utils/ids.js';

export type OutboundEventType =
  | 'blast_radius.blocked'
  | 'budget.exceeded'
  | 'delivery.merged'
  | 'session.completed'
  | 'schedule.completed'
  | 'schedule.failed'
  | 'schedule.paused'
  | 'approval.required'
  | 'chatops.executed'
  | 'canary.rolled_back'
  | 'canary.promotion_ready';

export interface OutboundWebhookSubscription {
  id: string;
  url: string;
  events: OutboundEventType[];
  secret: string;
  enabled: boolean;
  createdAt: string;
}

export interface OutboundDeliveryReceipt {
  subscriptionId: string;
  deliveryId: string;
  event: OutboundEventType;
  url: string;
  signature: string;
  ok: boolean;
  statusCode: number | null;
  dryRun: boolean;
  durationMs?: number;
  error?: string;
}

export interface OutboundDeliveryRecord extends OutboundDeliveryReceipt {
  payload: Record<string, unknown>;
  replayedFrom: string | null;
  createdAt: string;
}

const VALID_EVENTS: OutboundEventType[] = [
  'blast_radius.blocked',
  'budget.exceeded',
  'delivery.merged',
  'session.completed',
  'schedule.completed',
  'schedule.failed',
  'schedule.paused',
  'approval.required',
  'chatops.executed',
  'canary.rolled_back',
  'canary.promotion_ready',
];

const MAX_STORED_DELIVERIES = 200;

function webhooksFilePath(store: AgentBridgeStore): string {
  return path.join(store.dataDir, 'outbound-webhooks.json');
}

function deliveriesFilePath(store: AgentBridgeStore): string {
  return path.join(store.dataDir, 'outbound-webhook-deliveries.json');
}

export function listOutboundWebhooks(store: AgentBridgeStore): OutboundWebhookSubscription[] {
  const file = webhooksFilePath(store);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? (parsed as OutboundWebhookSubscription[]) : [];
  } catch {
    return [];
  }
}

function saveOutboundWebhooks(store: AgentBridgeStore, list: OutboundWebhookSubscription[]): void {
  fs.mkdirSync(store.dataDir, { recursive: true });
  fs.writeFileSync(webhooksFilePath(store), JSON.stringify(list, null, 2), 'utf8');
}

export function listOutboundDeliveries(store: AgentBridgeStore, limit = 50): OutboundDeliveryRecord[] {
  const file = deliveriesFilePath(store);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const safeLimit = Math.min(Math.max(limit, 1), MAX_STORED_DELIVERIES);
    return (parsed as OutboundDeliveryRecord[]).slice(0, safeLimit);
  } catch {
    return [];
  }
}

function appendOutboundDeliveries(store: AgentBridgeStore, records: OutboundDeliveryRecord[]): void {
  if (records.length === 0) return;
  fs.mkdirSync(store.dataDir, { recursive: true });
  const existing = listOutboundDeliveries(store, MAX_STORED_DELIVERIES);
  const next = [...records, ...existing].slice(0, MAX_STORED_DELIVERIES);
  fs.writeFileSync(deliveriesFilePath(store), JSON.stringify(next, null, 2), 'utf8');
}

export function addOutboundWebhook(
  store: AgentBridgeStore,
  input: { url: string; events?: string[]; secret?: string; enabled?: boolean }
): OutboundWebhookSubscription {
  const url = String(input.url || '').trim();
  if (!/^https?:\/\/.+/.test(url)) {
    throw new Error('Webhook URL 必须以 http:// 或 https:// 开头');
  }
  const events = (Array.isArray(input.events) && input.events.length > 0 ? input.events : VALID_EVENTS).filter((e) =>
    VALID_EVENTS.includes(e as OutboundEventType)
  ) as OutboundEventType[];
  if (events.length === 0) {
    throw new Error(`events 至少需包含以下之一: ${VALID_EVENTS.join(', ')}`);
  }
  const sub: OutboundWebhookSubscription = {
    id: uid('owh'),
    url,
    events,
    secret: String(input.secret || crypto.randomBytes(16).toString('hex')),
    enabled: input.enabled !== false,
    createdAt: nowIso(),
  };
  const list = listOutboundWebhooks(store);
  list.push(sub);
  saveOutboundWebhooks(store, list);
  return sub;
}

export function deleteOutboundWebhook(store: AgentBridgeStore, id: string): boolean {
  const list = listOutboundWebhooks(store);
  const next = list.filter((s) => s.id !== id);
  if (next.length === list.length) return false;
  saveOutboundWebhooks(store, next);
  return true;
}

export function signOutboundPayload(payloadJson: string, secret: string): string {
  const hex = crypto.createHmac('sha256', secret).update(payloadJson, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

export function verifyOutboundSignature(payloadJson: string, secret: string, signatureHeader: string): boolean {
  if (!signatureHeader.startsWith('sha256=')) return false;
  const expected = signOutboundPayload(payloadJson, secret);
  const a = Buffer.from(signatureHeader, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function deliverToSubscription(
  sub: OutboundWebhookSubscription,
  event: OutboundEventType,
  payload: Record<string, unknown>,
  opts: { dryRun?: boolean; timeoutMs?: number; replayedFrom?: string | null } = {}
): Promise<OutboundDeliveryRecord> {
  const deliveryId = uid('whd');
  const createdAt = nowIso();
  const envelope = {
    deliveryId,
    event,
    timestamp: createdAt,
    payload,
  };
  const body = JSON.stringify(envelope);
  const signature = signOutboundPayload(body, sub.secret);

  if (opts.dryRun) {
    return {
      subscriptionId: sub.id,
      deliveryId,
      event,
      url: sub.url,
      signature,
      ok: true,
      statusCode: 200,
      dryRun: true,
      durationMs: 0,
      payload,
      replayedFrom: opts.replayedFrom ?? null,
      createdAt,
    };
  }

  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 4000);
    try {
      const res = await fetch(sub.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AgentBridge-Event': event,
          'X-AgentBridge-Delivery': deliveryId,
          'X-AgentBridge-Signature-256': signature,
        },
        body,
        signal: controller.signal,
      });
      return {
        subscriptionId: sub.id,
        deliveryId,
        event,
        url: sub.url,
        signature,
        ok: res.ok,
        statusCode: res.status,
        dryRun: false,
        durationMs: Date.now() - started,
        error: res.ok ? undefined : `HTTP ${res.status}`,
        payload,
        replayedFrom: opts.replayedFrom ?? null,
        createdAt,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return {
      subscriptionId: sub.id,
      deliveryId,
      event,
      url: sub.url,
      signature,
      ok: false,
      statusCode: null,
      dryRun: false,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
      payload,
      replayedFrom: opts.replayedFrom ?? null,
      createdAt,
    };
  }
}

export async function dispatchOutboundEvent(
  store: AgentBridgeStore,
  event: OutboundEventType,
  payload: Record<string, unknown>,
  opts: { dryRun?: boolean; timeoutMs?: number } = {}
): Promise<OutboundDeliveryReceipt[]> {
  const subs = listOutboundWebhooks(store).filter((s) => s.enabled && s.events.includes(event));
  if (subs.length === 0) return [];

  const dlpPolicy = store.security.getDlpPolicy();
  const scrubbed = redactObjectDeep(payload, dlpPolicy);
  if (scrubbed.totalMatches > 0) {
    store.security.recordDlpEvent({
      source: 'outbound_webhook',
      action: dlpPolicy.mode === 'audit_only' ? 'audited' : 'redacted',
      target: event,
      categories: scrubbed.hits.map((h) => h.category),
      matchCount: scrubbed.totalMatches,
    });
  }
  const safePayload = scrubbed.value;

  const records: OutboundDeliveryRecord[] = [];
  for (const sub of subs) {
    records.push(await deliverToSubscription(sub, event, safePayload, opts));
  }

  appendOutboundDeliveries(store, records);

  const okCount = records.filter((r) => r.ok).length;
  store.addTrace({
    level: okCount === records.length ? 'info' : 'warn',
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
    messageId: null,
    senderId: 'outbound-webhook',
    targetId: event,
    summary: `出站事件 ${event} 已投递 ${okCount}/${records.length}${opts.dryRun ? ' (dry-run)' : ''}`,
  });

  return records;
}

/**
 * v4.0: Replays a recorded outbound webhook delivery (re-signed with current subscription secret).
 */
export async function replayOutboundDelivery(
  store: AgentBridgeStore,
  deliveryId: string,
  opts: { dryRun?: boolean; timeoutMs?: number } = {}
): Promise<OutboundDeliveryRecord> {
  const existing = listOutboundDeliveries(store, MAX_STORED_DELIVERIES).find((d) => d.deliveryId === deliveryId);
  if (!existing) {
    throw new Error(`未找到投递记录: ${deliveryId}`);
  }
  const sub =
    listOutboundWebhooks(store).find((s) => s.id === existing.subscriptionId) ??
    ({
      id: existing.subscriptionId,
      url: existing.url,
      events: [existing.event],
      secret: crypto.randomBytes(16).toString('hex'),
      enabled: true,
      createdAt: existing.createdAt,
    } satisfies OutboundWebhookSubscription);

  const record = await deliverToSubscription(sub, existing.event, existing.payload, {
    ...opts,
    replayedFrom: existing.deliveryId,
  });
  appendOutboundDeliveries(store, [record]);

  store.addTrace({
    level: record.ok ? 'info' : 'warn',
    sessionId: typeof existing.payload.sessionId === 'string' ? existing.payload.sessionId : null,
    messageId: null,
    senderId: 'outbound-webhook',
    targetId: record.deliveryId,
    summary: `已重放出站事件 ${record.event} (源 ${existing.deliveryId} -> ${record.ok ? 'OK' : record.error || 'FAIL'})`,
  });

  return record;
}
