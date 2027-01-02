import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createIsolatedTestHub } from '../helpers/test-server.js';

async function startMockOpenAiServer() {
  const calls: Array<{ path: string; body: any }> = [];
  let failPrimary = false;

  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-coder-pro' }, { id: 'mock-coder-fast' }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      calls.push({ path: url, body });

      if (url.startsWith('/primary/') && failPrimary) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'primary overloaded 503' } }));
        return;
      }

      const tag = url.startsWith('/backup/') ? 'BACKUP_OK' : 'PRIMARY_OK';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `[${tag}] model=${body.model}` } }],
          usage: { prompt_tokens: 40, completion_tokens: 20 },
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    calls,
    setFailPrimary: (v: boolean) => {
      failPrimary = v;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('E2E v4.2 M12: model pool CRUD, SSRF/secret guard, smart routing, virtual @agent & M8 pool failover', async () => {
  const mock = await startMockOpenAiServer();
  const hub = await createIsolatedTestHub();

  try {
    // 1. SSRF and plaintext apiKeyEnv rejection
    const ssrfResp = await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'Bad Metadata',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
        defaultModel: 'evil',
      }),
    });
    assert.equal(ssrfResp.status, 400);

    const secretResp = await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'Plaintext Key',
        baseUrl: `${mock.baseUrl}/primary/v1`,
        apiKeyEnv: 'sk-live-secret-not-env',
        defaultModel: 'mock-coder-pro',
      }),
    });
    assert.equal(secretResp.status, 400);

    // 2. Register 2 endpoints: primary (higher quality/priority, pricier) & backup (cheaper)
    const ep1Resp = await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        id: 'ep-primary',
        name: 'Primary Coder',
        baseUrl: `${mock.baseUrl}/primary/v1`,
        defaultModel: 'mock-coder-pro',
        capabilities: ['coding', 'reasoning'],
        costInputPer1m: 5.0,
        costOutputPer1m: 15.0,
        priority: 10,
      }),
    });
    assert.equal(ep1Resp.status, 201);

    const ep2Resp = await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        id: 'ep-backup',
        name: 'Cheap Fast Coder',
        baseUrl: `${mock.baseUrl}/backup/v1`,
        defaultModel: 'mock-coder-fast',
        capabilities: ['coding', 'fast'],
        costInputPer1m: 0.1,
        costOutputPer1m: 0.2,
        priority: 80,
      }),
    });
    assert.equal(ep2Resp.status, 201);

    // 3. Probe endpoint & discover models
    const probeResp = await fetch(`${hub.url}/api/model-pool/endpoints/ep-primary/probe`, {
      method: 'POST',
      headers: hub.authHeaders,
    });
    assert.equal(probeResp.status, 200);
    const probeData = (await probeResp.json()) as { ok: boolean; models: string[] };
    assert.equal(probeData.ok, true);
    assert.ok(probeData.models.includes('mock-coder-pro'));

    // 4. Smart routing: quality_first picks ep-primary, cost_first picks ep-backup
    const qRes = await fetch(`${hub.url}/api/model-pool/resolve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ requiredCapabilities: ['coding'], preferredStrategy: 'quality_first' }),
    });
    const qJson = (await qRes.json()) as { providerId: string };
    assert.equal(qJson.providerId, 'pool:ep-primary');

    const cRes = await fetch(`${hub.url}/api/model-pool/resolve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ requiredCapabilities: ['coding'], preferredStrategy: 'cost_first' }),
    });
    const cJson = (await cRes.json()) as { providerId: string };
    assert.equal(cJson.providerId, 'pool:ep-backup');

    // Switch global default policy to quality_first
    await fetch(`${hub.url}/api/model-pool/routing`, {
      method: 'PUT',
      headers: hub.authHeaders,
      body: JSON.stringify({ strategy: 'quality_first' }),
    });

    // 5. Create custom virtual @deepseek agent bound to pool:auto:coding
    const agentResp = await fetch(`${hub.url}/api/agents/custom`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        handle: 'deepseek',
        name: 'DeepSeek Virtual',
        role: '自动路由编码助手',
        providerId: 'pool:auto:coding',
      }),
    });
    assert.equal(agentResp.status, 201);

    // Trigger failover: primary returns 503 -> should fail over transparently to pool:ep-backup
    const cfg = hub.instance.ctx.store.getConfig();
    cfg.failover.enabled = true;
    cfg.failover.failureThreshold = 1;
    hub.instance.ctx.store.saveConfig(cfg);
    mock.setFailPrimary(true);

    const sessResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Pool Failover Test',
        participants: ['deepseek'],
        executionEngine: 'autonomous',
      }),
    });
    const sess = (await sessResp.json()) as { id: string };

    await fetch(`${hub.url}/api/messages`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        sessionId: sess.id,
        senderId: 'you',
        content: '@deepseek 请返回健康状态',
      }),
    });

    // Wait for async failover reply
    let replyMsg: any = null;
    for (let i = 0; i < 40; i += 1) {
      const mResp = await fetch(`${hub.url}/api/messages?sessionId=${sess.id}`, { headers: hub.authHeaders });
      const mData = (await mResp.json()) as { messages: Array<{ senderId: string; content: string; payload?: any }> };
      replyMsg = mData.messages.find((m) => m.senderId === 'deepseek');
      if (replyMsg) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.ok(replyMsg, 'Expected @deepseek reply via failover backup endpoint');
    assert.match(replyMsg.content, /BACKUP_OK/);
    assert.equal(replyMsg.payload?.failover?.fromProvider, 'pool:ep-primary');
    assert.equal(replyMsg.payload?.failover?.toProvider, 'pool:ep-backup');
  } finally {
    await hub.close();
    await mock.close();
  }
});
