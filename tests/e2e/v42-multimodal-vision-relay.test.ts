import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createIsolatedTestHub } from '../helpers/test-server.js';

// Minimal valid 1x1 transparent PNG (67 bytes)
const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

async function startVisionMockServer() {
  let visionCalls = 0;
  let lastVisionContent: unknown = null;
  const textPrompts: string[] = [];

  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const userContent = body?.messages?.[0]?.content;

      if (url.startsWith('/vision/')) {
        visionCalls += 1;
        lastVisionContent = userContent;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'OCR_CAPTURED: TypeError cannot read properties of undefined at App.tsx:42',
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 30 },
          })
        );
        return;
      }

      textPrompts.push(typeof userContent === 'string' ? userContent : JSON.stringify(userContent));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'TEXT_AGENT_DIAGNOSED_OK' } }],
          usage: { prompt_tokens: 80, completion_tokens: 15 },
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    getVisionCalls: () => visionCalls,
    getLastVisionContent: () => lastVisionContent,
    textPrompts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('E2E v4.2 M13: magic-byte upload, SHA-256 dedup, native vision image_url & cached Vision Relay', async () => {
  const mock = await startVisionMockServer();
  const hub = await createIsolatedTestHub();

  try {
    // 1. Reject spoofed non-PNG payload
    const badResp = await fetch(`${hub.url}/api/attachments`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        fileName: 'fake.png',
        base64: Buffer.from('NOT_A_REAL_PNG_FILE_CONTENT').toString('base64'),
      }),
    });
    assert.equal(badResp.status, 400);

    // 2. Upload valid PNG & verify deduplication + authenticated binary download
    const up1 = await fetch(`${hub.url}/api/attachments`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ fileName: 'error-screen.png', base64: VALID_PNG_BASE64 }),
    });
    assert.equal(up1.status, 201);
    const att1 = (await up1.json()) as { id: string; sha256: string; mimeType: string; deduplicated: boolean };
    assert.equal(att1.mimeType, 'image/png');
    assert.equal(att1.deduplicated, false);

    const up2 = await fetch(`${hub.url}/api/attachments`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ fileName: 'copy.png', base64: VALID_PNG_BASE64 }),
    });
    assert.equal(up2.status, 200);
    const att2 = (await up2.json()) as { id: string; deduplicated: boolean };
    assert.equal(att2.id, att1.id);
    assert.equal(att2.deduplicated, true);

    const dl = await fetch(`${hub.url}/api/attachments/${att1.id}`, {
      headers: { Authorization: `Bearer ${hub.token}` },
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'image/png');
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    assert.deepEqual(dlBuf, Buffer.from(VALID_PNG_BASE64, 'base64'));

    // 3. Register a Vision endpoint & a Text-only endpoint in Model Pool + custom agents
    await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        id: 'ep-vision',
        name: 'Vision VL',
        baseUrl: `${mock.baseUrl}/vision/v1`,
        defaultModel: 'mock-vl',
        capabilities: ['vision'],
        supportsVision: true,
        supportsTools: false,
      }),
    });
    await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        id: 'ep-text',
        name: 'Text Coder',
        baseUrl: `${mock.baseUrl}/text/v1`,
        defaultModel: 'mock-text',
        capabilities: ['coding'],
        supportsVision: false,
        supportsTools: false,
      }),
    });

    await fetch(`${hub.url}/api/agents/custom`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ handle: 'textcoder', name: 'Text Coder', providerId: 'pool:ep-text' }),
    });
    await fetch(`${hub.url}/api/agents/custom`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ handle: 'textcoder2', name: 'Text Coder 2', providerId: 'pool:ep-text' }),
    });

    const sessResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'Vision Relay Session', participants: ['textcoder', 'textcoder2'] }),
    });
    const sess = (await sessResp.json()) as { id: string };

    // 4. Send screenshot to FIRST non-vision agent -> triggers Vision Relay once
    await fetch(`${hub.url}/api/messages`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        sessionId: sess.id,
        senderId: 'you',
        content: '@textcoder 请根据截图修复报错',
        payload: { attachments: [{ id: att1.id, fileName: 'error-screen.png' }] },
      }),
    });

    for (let i = 0; i < 40; i += 1) {
      if (mock.textPrompts.length >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(mock.getVisionCalls(), 1);
    assert.ok(Array.isArray(mock.getLastVisionContent()), 'Vision endpoint must receive multimodal array');
    const parts = mock.getLastVisionContent() as Array<{ type: string; image_url?: { url: string } }>;
    assert.ok(parts.some((p) => p.type === 'image_url' && p.image_url?.url.startsWith('data:image/png;base64,')));
    assert.match(mock.textPrompts[0]!, /OCR_CAPTURED: TypeError/);

    // 5. Send SAME screenshot to SECOND non-vision agent -> MUST hit SHA-256 cache (visionCalls stays 1!)
    await fetch(`${hub.url}/api/messages`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        sessionId: sess.id,
        senderId: 'you',
        content: '@textcoder2 二次复核截图',
        payload: { attachments: [{ id: att1.id, fileName: 'error-screen.png' }] },
      }),
    });

    for (let i = 0; i < 40; i += 1) {
      if (mock.textPrompts.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(mock.getVisionCalls(), 1, 'Second dispatch of identical screenshot must reuse SHA-256 cached caption');
    assert.match(mock.textPrompts[1]!, /缓存命中/);
    assert.match(mock.textPrompts[1]!, /OCR_CAPTURED: TypeError/);
  } finally {
    await hub.close();
    await mock.close();
  }
});
