import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

function startMultiProtocolMockServer(): Promise<{
  baseUrl: string;
  requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: any }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: any }> = [];
  let oaiStep = 0;
  let antStep = 0;
  let gemStep = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url || '', headers: req.headers, body });

      // 1. OpenAI-Compat multi-hop workspace tools
      if (req.url === '/oai/chat/completions') {
        oaiStep += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (oaiStep === 1) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc_1',
                        type: 'function',
                        function: { name: 'ws_search_code', arguments: JSON.stringify({ query: 'TARGET_VALUE' }) },
                      },
                      {
                        id: 'tc_secret',
                        type: 'function',
                        function: { name: 'ws_read_file', arguments: JSON.stringify({ relPath: '.env' }) },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 15 },
            })
          );
          return;
        }
        if (oaiStep === 2) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc_2',
                        type: 'function',
                        function: { name: 'ws_read_file', arguments: JSON.stringify({ relPath: 'demo.ts' }) },
                      },
                      {
                        id: 'tc_3',
                        type: 'function',
                        function: {
                          name: 'ws_propose_patch',
                          arguments: JSON.stringify({
                            targetPath: 'demo.ts',
                            mode: 'search_replace',
                            content: '<<<<<<< SEARCH\nexport const TARGET_VALUE = 1;\n=======\nexport const TARGET_VALUE = 42;\n>>>>>>> REPLACE',
                            reason: 'Update target value to 42',
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 80, completion_tokens: 25 },
            })
          );
          return;
        }
        const toolMsgs = (body.messages || []).filter((m: any) => m.role === 'tool').map((m: any) => String(m.content || ''));
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: `OAI_DONE tools=${toolMsgs.length} secretBlocked=${toolMsgs.some((t: string) => t.includes('安全拦截'))} dlpRedacted=${toolMsgs.some((t: string) => t.includes('[REDACTED:AWS_ACCESS_KEY]'))}`,
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          })
        );
        return;
      }

      // 2. Anthropic Messages API (/ant/messages)
      if (req.url === '/ant/messages') {
        antStep += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (antStep === 1) {
          res.end(
            JSON.stringify({
              id: 'msg_ant_1',
              content: [{ type: 'tool_use', id: 'tu_1', name: 'ws_list_dir', input: { maxDepth: 2 } }],
              usage: { input_tokens: 35, output_tokens: 12 },
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: 'msg_ant_2',
            content: [{ type: 'text', text: 'ANTHROPIC_NATIVE_OK' }],
            usage: { input_tokens: 60, output_tokens: 10 },
          })
        );
        return;
      }

      // 3. Gemini Native API (/gem/models/gemini-2.5-flash:generateContent)
      if (req.url?.startsWith('/gem/models/') && req.url.endsWith(':generateContent')) {
        gemStep += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (gemStep === 1) {
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { name: 'ws_read_file', args: { relPath: 'demo.ts' } } }],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 28, candidatesTokenCount: 9 },
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'GEMINI_NATIVE_OK' }] } }],
            usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 11 },
          })
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('E2E v4.4 M22: Model Pool Built-in Workspace Tools & Native 3-Protocol Adapters', () => {
  let hub: IsolatedTestHub;
  let mock: Awaited<ReturnType<typeof startMultiProtocolMockServer>>;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
    mock = await startMultiProtocolMockServer();
    fs.writeFileSync(
      path.join(hub.workspaceDir, 'demo.ts'),
      'export const TARGET_VALUE = 1;\n// leak check: AKIAIOSFODNN7EXAMPLE\n',
      'utf8'
    );
    fs.writeFileSync(path.join(hub.workspaceDir, '.env'), 'SUPER_SECRET=do_not_read\n', 'utf8');
  });

  after(async () => {
    await mock.close();
    await hub.close();
  });

  it('runs multi-hop builtin tools (blocking .env, redacting DLP, routing ws_propose_patch via L1 WriteService) and supports Anthropic & Gemini Native protocols', async () => {
    const prevAntKey = process.env.TEST_ANT_KEY;
    const prevGemKey = process.env.TEST_GEM_KEY;
    process.env.TEST_ANT_KEY = 'ant_test_header_key';
    process.env.TEST_GEM_KEY = 'gem_test_header_key';

    try {
      // 1. Register 3 endpoints across all 3 protocols
      const r1 = await fetch(`${hub.url}/api/model-pool/endpoints`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          id: 'oai-tools',
          name: 'OAI Tool Pool',
          protocol: 'openai_compat',
          baseUrl: `${mock.baseUrl}/oai`,
          defaultModel: 'oai-coder',
          capabilities: ['coding'],
          enableBuiltinTools: true,
        }),
      });
      assert.equal(r1.status, 201);

      const r2 = await fetch(`${hub.url}/api/model-pool/endpoints`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          id: 'ant-native',
          name: 'Anthropic Native',
          protocol: 'anthropic',
          baseUrl: `${mock.baseUrl}/ant`,
          apiKeyEnv: 'TEST_ANT_KEY',
          defaultModel: 'claude-sonnet-4',
          capabilities: ['coding', 'vision'],
          supportsVision: true,
          enableBuiltinTools: true,
        }),
      });
      assert.equal(r2.status, 201);

      const r3 = await fetch(`${hub.url}/api/model-pool/endpoints`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          id: 'gem-native',
          name: 'Gemini Native',
          protocol: 'gemini_native',
          baseUrl: `${mock.baseUrl}/gem`,
          apiKeyEnv: 'TEST_GEM_KEY',
          defaultModel: 'gemini-2.5-flash',
          capabilities: ['coding', 'vision'],
          supportsVision: true,
          enableBuiltinTools: true,
        }),
      });
      assert.equal(r3.status, 201);

      const cfg = hub.instance.ctx.store.getConfig();
      const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

      // Test OpenAI-Compat with builtin tools
      const oaiProv = hub.instance.ctx.providers.get('pool:oai-tools')!;
      const oaiRes = await oaiProv.runTurn({
        prompt: 'Find TARGET_VALUE and propose updating it to 42',
        cwd: hub.workspaceDir,
        config: cfg,
        permissionTier: 'approval_required',
      });
      assert.equal(oaiRes.ok, true);
      assert.equal(oaiRes.transport, 'openai-tools');
      assert.ok(oaiRes.text.includes('secretBlocked=true'), `Expected .env blocked: ${oaiRes.text}`);
      assert.ok(oaiRes.text.includes('dlpRedacted=true'), `Expected AWS key DLP-redacted: ${oaiRes.text}`);

      // Verify ws_propose_patch went through WriteService L1 (status=pending, disk untouched!)
      const writes = hub.instance.ctx.store.listWriteProposals({ limit: 10 });
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.status, 'pending');
      assert.ok(fs.readFileSync(path.join(hub.workspaceDir, 'demo.ts'), 'utf8').includes('TARGET_VALUE = 1'));

      // Test Anthropic Native (headers + vision base64 + tool_use/tool_result)
      const antProv = hub.instance.ctx.providers.get('pool:ant-native')!;
      const antRes = await antProv.runTurn({
        prompt: 'Inspect repo files',
        cwd: hub.workspaceDir,
        config: cfg,
        permissionTier: 'approval_required',
        attachments: [{ id: 'a1', fileName: 'ui.png', mimeType: 'image/png', dataUrl: tinyPng }],
      });
      assert.equal(antRes.ok, true);
      assert.equal(antRes.text, 'ANTHROPIC_NATIVE_OK');
      assert.equal(antRes.inputTokens, 95);
      const antReq = mock.requests.find((r) => r.url === '/ant/messages')!;
      assert.equal(antReq.headers['x-api-key'], 'ant_test_header_key');
      assert.equal(antReq.headers['anthropic-version'], '2023-06-01');
      assert.ok(antReq.body.messages[0].content.some((b: any) => b.type === 'image'));

      // Test Gemini Native (headers + inlineData + functionCall/functionResponse)
      const gemProv = hub.instance.ctx.providers.get('pool:gem-native')!;
      const gemRes = await gemProv.runTurn({
        prompt: 'Read demo.ts with attached screenshot',
        cwd: hub.workspaceDir,
        config: cfg,
        permissionTier: 'approval_required',
        attachments: [{ id: 'a2', fileName: 'ui.png', mimeType: 'image/png', dataUrl: tinyPng }],
      });
      assert.equal(gemRes.ok, true);
      assert.equal(gemRes.text, 'GEMINI_NATIVE_OK');
      assert.equal(gemRes.inputTokens, 83);
      const gemReq = mock.requests.find((r) => r.url.startsWith('/gem/models/'))!;
      assert.equal(gemReq.headers['x-goog-api-key'], 'gem_test_header_key');
      assert.ok(gemReq.body.contents[0].parts.some((p: any) => p.inlineData?.mimeType === 'image/png'));
    } finally {
      if (prevAntKey === undefined) delete process.env.TEST_ANT_KEY;
      else process.env.TEST_ANT_KEY = prevAntKey;
      if (prevGemKey === undefined) delete process.env.TEST_GEM_KEY;
      else process.env.TEST_GEM_KEY = prevGemKey;
    }
  });
});
