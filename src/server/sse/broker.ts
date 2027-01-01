import type { SseEventName } from '../../shared/events.js';
import { nowIso, uid } from '../utils/ids.js';

export interface SseClient {
  id: string;
  agentId: string | null;
  channelId: string | null;
  write: (chunk: string) => void;
  close: () => void;
}

interface BufferedEvent {
  seq: number;
  event: SseEventName;
  data: unknown;
  raw: string;
}

export class SseBroker {
  private readonly clients = new Set<SseClient>();
  private readonly maxClients = 100;
  private readonly ring: BufferedEvent[] = [];
  private readonly maxRing = 200;
  private seq = 0;
  public readonly bootId: string;

  constructor() {
    this.bootId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }

  addClient(opts: {
    agentId: string | null;
    channelId: string | null;
    lastEventId?: string | null;
    write: (chunk: string) => void;
    close: () => void;
  }): SseClient {
    if (this.clients.size >= this.maxClients) {
      // Evict oldest idle connection
      const first = this.clients.values().next().value;
      if (first) {
        this.removeClient(first);
      }
    }

    const client: SseClient = {
      id: uid('sse'),
      agentId: opts.agentId,
      channelId: opts.channelId,
      write: opts.write,
      close: opts.close,
    };
    this.clients.add(client);

    const connectPayload = {
      clientId: client.id,
      agentId: client.agentId,
      bootId: this.bootId,
      seq: this.seq,
      ts: nowIso(),
    };
    try {
      client.write(`id: ${this.seq}\nevent: connected\ndata: ${JSON.stringify(connectPayload)}\n\n`);
      // Replay missed events if Last-Event-ID is within buffer window
      const lastSeq = Number(opts.lastEventId || 0);
      if (lastSeq > 0 && lastSeq < this.seq) {
        for (const ev of this.ring) {
          if (ev.seq > lastSeq) {
            client.write(ev.raw);
          }
        }
      }
    } catch {
      this.clients.delete(client);
    }

    return client;
  }

  removeClient(client: SseClient): void {
    this.clients.delete(client);
    try {
      client.close();
    } catch {}
  }

  broadcast(event: SseEventName, data: unknown, filter?: (client: SseClient) => boolean): void {
    this.seq += 1;
    const raw = `id: ${this.seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    if (!filter) {
      this.ring.push({ seq: this.seq, event, data, raw });
      if (this.ring.length > this.maxRing) {
        this.ring.shift();
      }
    }
    for (const client of this.clients) {
      if (filter && !filter(client)) continue;
      try {
        client.write(raw);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  connectedAgentIds(): string[] {
    return Array.from(
      new Set(
        Array.from(this.clients)
          .map((c) => c.agentId)
          .filter((id): id is string => Boolean(id))
      )
    );
  }

  isAgentConnected(agentId: string): boolean {
    const clean = agentId.toLowerCase();
    for (const c of this.clients) {
      if (c.agentId?.toLowerCase() === clean) return true;
    }
    return false;
  }

  clientCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    for (const client of this.clients) {
      try {
        client.close();
      } catch {}
    }
    this.clients.clear();
  }
}
