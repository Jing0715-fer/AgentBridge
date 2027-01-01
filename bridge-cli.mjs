#!/usr/bin/env node
/**
 * AgentBridge v3 Universal CLI Bridge Adapter
 * - Reads local Bearer token automatically (AGENT_BRIDGE_TOKEN or data/.bridge-token)
 * - Supports sessionId preservation, EPIPE-safe subprocess execution, timeouts, and exponential reconnect backoff.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {
    host: process.env.AGENT_BRIDGE_HOST || '127.0.0.1',
    port: process.env.AGENT_BRIDGE_PORT || '3880',
    agent: process.env.AGENT_BRIDGE_ID || '',
    cmd: '',
    timeoutMs: 300_000,
    token: process.env.AGENT_BRIDGE_TOKEN || '',
  };
  for (let i = 2; i < argv.length; i += 1) {
    const k = argv[i];
    const next = i + 1 < argv.length ? argv[i + 1] : undefined;
    if (k === '--host' && next) { args.host = next; i += 1; }
    else if (k === '--port' && next) { args.port = next; i += 1; }
    else if (k === '--agent' && next) { args.agent = next; i += 1; }
    else if (k === '--cmd' && next) { args.cmd = next; i += 1; }
    else if (k === '--timeout' && next) { args.timeoutMs = Math.max(5000, Number(next) || 300_000); i += 1; }
    else if (k === '--token' && next) { args.token = next; i += 1; }
  }
  if (!args.token) {
    const tokenPath = path.join(__dirname, 'data', '.bridge-token');
    try {
      if (fs.existsSync(tokenPath)) args.token = fs.readFileSync(tokenPath, 'utf8').trim();
    } catch {}
  }
  return args;
}

const { host, port, agent, cmd, timeoutMs, token } = parseArgs(process.argv);
if (!agent) {
  console.error('Usage: node bridge-cli.mjs --agent <handle> [--cmd "<bin> [args]"] [--host 127.0.0.1] [--port 3880]');
  process.exit(1);
}

const hubBase = `http://${host}:${port}`;

function authHeaders(extra = {}) {
  const h = { ...extra };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function splitCommand(cmdStr) {
  const parts = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmdStr)) !== null) {
    parts.push(m[1] ?? m[2] ?? m[3]);
  }
  return parts;
}

function runLocalCommand(commandStr, promptText) {
  return new Promise((resolve) => {
    if (!commandStr) {
      return resolve(`[CLI Bridge @${agent}] 已收到消息并完成本地回环确认：${promptText.slice(0, 120)}`);
    }
    const tokens = splitCommand(commandStr);
    const bin = tokens[0];
    const binArgs = tokens.slice(1);
    if (!bin) return resolve(`[CLI Bridge @${agent}] 空命令配置`);

    const child = spawn(bin, binArgs, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const finish = (txt) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(txt);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
        } else {
          child.kill('SIGTERM');
        }
      } catch {}
      setTimeout(() => finish(`[CLI Bridge @${agent}] 执行超时 (${Math.round(timeoutMs / 1000)}s)`), 2000);
    }, timeoutMs);

    child.stdout.on('data', (d) => { if (stdout.length < 1_000_000) stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (stderr.length < 500_000) stderr += d.toString('utf8'); });
    child.on('error', (err) => finish(`[CLI Bridge @${agent}] 启动失败: ${err.message}`));
    child.on('close', (code) => {
      if (timedOut) return finish(`[CLI Bridge @${agent}] 执行超时 (${Math.round(timeoutMs / 1000)}s)`);
      if (code === 0 && stdout.trim()) return finish(stdout.trim());
      finish(`[CLI Bridge @${agent}] 命令退出码 ${code}: ${(stderr || stdout || '无输出').trim().slice(0, 500)}`);
    });

    try {
      child.stdin.write(promptText, 'utf8');
      child.stdin.end();
    } catch {}
  });
}

async function postReply(incoming, replyText) {
  const resp = await fetch(`${hubBase}/api/messages`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      channelId: incoming.channelId,
      sessionId: incoming.sessionId || null,
      senderId: agent,
      content: replyText,
      replyTo: incoming.id,
      threadId: incoming.threadId,
      hopCount: (incoming.hopCount || 0) + 1,
      sourceTransport: 'cli-bridge',
    }),
  });
  if (!resp.ok) {
    console.error(`[Bridge] Reply rejected HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
  }
}

async function connectOnce() {
  const url = `${hubBase}/api/events?agentId=${encodeURIComponent(agent)}`;
  console.log(`[Bridge] Connecting @${agent} to ${url} ...`);
  const resp = await fetch(url, { headers: authHeaders({ Accept: 'text/event-stream' }) });
  if (!resp.ok || !resp.body) {
    throw new Error(`SSE connection failed: HTTP ${resp.status}`);
  }
  console.log(`[Bridge] Connected! Listening for @${agent} routed messages...`);

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
  let dataLines = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (line === '') {
        if (currentEvent === 'routed_message' && dataLines.length > 0) {
          try {
            const { message, reason } = JSON.parse(dataLines.join('\n'));
            console.log(`\n[Bridge ← ${reason}] From @${message.senderId}`);
            const prompt = `From @${message.senderId} in #${message.channelId}:\n${message.content}`;
            const reply = await runLocalCommand(cmd, prompt);
            await postReply(message, reply);
            console.log(`[Bridge → Hub] Replied as @${agent}`);
          } catch (err) {
            console.error('[Bridge] Handling error:', err.message);
          }
        }
        currentEvent = 'message';
        dataLines = [];
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
  }
}

async function loop() {
  let attempt = 0;
  while (true) {
    try {
      await connectOnce();
      attempt = 0;
    } catch (err) {
      attempt += 1;
      const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(attempt, 5)));
      console.error(`[Bridge] Disconnected (${err.message}), reconnecting in ${Math.round(delayMs / 1000)}s...`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

void loop();
