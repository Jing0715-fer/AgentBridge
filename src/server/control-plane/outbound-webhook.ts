import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';

export type OutboundEventType =
  | 'blast_radius.blocked'
  | 'budget.exceeded'
  | 'delivery.merged'
  | 'session.completed';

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
  error?: string;
}

const VALID_EVENTS: OutboundEventType[] = [
  'blast_radius.blocked',
  'budget.exceeded',
  'delivery.merged',
  'session.completed',
];

function webhooksFilePath(store: AgentBridgeStore): string {
  return path.join(store.dataDir, 'outbound-webhooks.json');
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

export async function dispatchOutboundEvent(
  store: AgentBridgeStore,
  event: OutboundEventType,
  payload: Record<string, unknown>,
  opts: { dryRun?: boolean; timeoutMs?: number } = {}
): Promise<OutboundDeliveryReceipt[]> {
  const subs = listOutboundWebhooks(store).filter((s) => s.enabled && s.events.includes(event));
  if (subs.length === 0) return [];

  const receipts: OutboundDeliveryReceipt[] = [];
  for (const sub of subs) {
    const deliveryId = uid('whd');
    const envelope = {
      deliveryId,
      event,
      timestamp: nowIso(),
      payload,
    };
    const body = JSON.stringify(envelope);
    const signature = signOutboundPayload(body, sub.secret);

    if (opts.dryRun) {
      receipts.push({
        subscriptionId: sub.id,
        deliveryId,
        event,
        url: sub.url,
        signature,
        ok: true,
        statusCode: 200,
        dryRun: true,
      });
      continue;
    }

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
        receipts.push({
          subscriptionId: sub.id,
          deliveryId,
          event,
          url: sub.url,
          signature,
          ok: res.ok,
          statusCode: res.status,
          dryRun: false,
          error: res.ok ? undefined : `HTTP ${res.status}`,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      receipts.push({
        subscriptionId: sub.id,
        deliveryId,
        event,
        url: sub.url,
        signature,
        ok: false,
        statusCode: null,
        dryRun: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const okCount = receipts.filter((r) => r.ok).length;
  store.addTrace({
    level: okCount === receipts.length ? 'info' : 'warn',
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
    messageId: null,
    senderId: 'outbound-webhook',
    targetId: event,
    summary: `出站事件 ${event} 已投递 ${okCount}/${receipts.length}${opts.dryRun ? ' (dry-run)' : ''}`,
  });

  return receipts;
}
