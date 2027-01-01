import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AgentProvider, ProviderTurnContext, ProviderTurnResult } from '../../src/server/providers/types.js';
import { runProcess } from '../../src/server/runners/process-runner.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

describe('E2E: Real SSE Streaming & Mid-Flight Abort Without Zombie Processes', () => {
  let hub: IsolatedTestHub;
  let childExited = false;

  before(async () => {
    hub = await createIsolatedTestHub();

    const slowStreamProvider: AgentProvider = {
      id: 'mock-slow-stream',
      displayName: 'Mock Slow Streamer',
      capabilities: {
        statefulResume: false,
        streaming: true,
        sandboxModes: false,
        efforts: false,
        localFiles: false,
        imageGen: false,
      },
      checkHealth: async () => ({
        providerId: 'mock-slow-stream',
        installed: true,
        online: true,
        version: '1.0.0',
        error: null,
      }),
      listModels: async () => [{ id: 'mock-1', label: 'Mock 1', source: 'builtin' }],
      runTurn: async (ctx: ProviderTurnContext): Promise<ProviderTurnResult> => {
        // Spawn a real Node child process that streams chunks every 80ms so we verify true process-tree termination!
        const script =
          'let i = 0; const t = setInterval(() => { process.stdout.write("chunk-" + (++i) + "\\n"); if (i >= 50) { clearInterval(t); process.exit(0); } }, 80);';
        const proc = await runProcess({
          command: process.execPath,
          args: ['-e', script],
          cwd: ctx.cwd,
          timeoutMs: 15_000,
          signal: ctx.signal,
          rawExecutable: true,
          onChunk: ({ text }) => {
            ctx.onStream?.({ type: 'delta', text, stream: 'delta' });
          },
        });
        childExited = true;
        return {
          ok: proc.ok,
          providerId: 'mock-slow-stream',
          transport: 'mock-cli',
          text: proc.stdout,
          stderr: proc.stderr,
          exitCode: proc.exitCode,
          durationMs: proc.durationMs,
          cwd: ctx.cwd,
          model: 'mock-1',
          aborted: proc.aborted,
          timedOut: proc.timedOut,
          error: proc.aborted ? 'Aborted by operator' : proc.ok ? null : 'failed',
        };
      },
    };

    hub.instance.ctx.providers.register(slowStreamProvider);
    const ag = hub.instance.ctx.store.getAgent('codex')!;
    ag.providerId = 'mock-slow-stream';
    hub.instance.ctx.store.upsertAgent(ag);
  });

  after(async () => {
    await hub.close();
  });

  it('streams chunks over SSE and cleanly aborts in-flight child process via /api/sessions/:id/abort', async () => {
    const sessResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'Stream Abort E2E', participants: ['codex'] }),
    });
    const sess = (await sessResp.json()) as { id: string };

    // Connect to real SSE stream
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${hub.url}/api/events`, {
      headers: { Authorization: `Bearer ${hub.token}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseResp.status, 200);
    assert.ok(sseResp.body);

    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let gotFirstDelta = false;
    let gotAbortedEvent = false;

    const sseReaderTask = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
          if (sseBuffer.includes('event: turn_stream_delta') && sseBuffer.includes('chunk-')) {
            gotFirstDelta = true;
          }
          if (sseBuffer.includes('event: turn_aborted')) {
            gotAbortedEvent = true;
          }
        }
      } catch {
        // expected when sseAbort.abort() closes the stream
      }
    })();

    // Trigger streaming mock agent
    const msgResp = await fetch(`${hub.url}/api/messages`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        sessionId: sess.id,
        senderId: 'you',
        content: '@codex stream slowly please',
      }),
    });
    assert.equal(msgResp.status, 201);
    const postedMsg = (await msgResp.json()) as { id: string };

    // Wait until the first streaming chunk arrives over SSE
    const deadline = Date.now() + 6000;
    while (!gotFirstDelta && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(gotFirstDelta, true, 'Expected to receive turn_stream_delta over SSE');

    // Abort mid-flight
    const abortStart = Date.now();
    const abortResp = await fetch(`${hub.url}/api/sessions/${sess.id}/abort`, {
      method: 'POST',
      headers: hub.authHeaders,
    });
    assert.equal(abortResp.status, 200);
    const abortData = (await abortResp.json()) as { ok: boolean; abortedCount: number };
    assert.equal(abortData.ok, true);
    assert.ok(abortData.abortedCount >= 1);

    // Wait for child process exit & delivery status update
    const exitDeadline = Date.now() + 4000;
    while (!childExited && Date.now() < exitDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(childExited, true, 'Child process should terminate promptly after abort');
    assert.ok(Date.now() - abortStart < 4000, 'Abort took too long');

    // Verify delivery status recorded as 'aborted' and zero lingering active turns
    await new Promise((r) => setTimeout(r, 120));
    const msg = hub.instance.ctx.store.getMessage(postedMsg.id)!;
    assert.ok(msg.deliveries.some((d) => d.targetAgentId === 'codex' && d.status === 'aborted'));
    assert.equal(hub.instance.ctx.activeTurns.list().length, 0);
    assert.equal(gotAbortedEvent, true);

    sseAbort.abort();
    await sseReaderTask;
  });
});
