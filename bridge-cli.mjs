#!/usr/bin/env node
/**
 * AgentBridge v3.9 Universal CLI Bridge Adapter & DevOps CLI
 * - Bridge mode (backward compatible):
 *     node bridge-cli.mjs --agent <handle> [--cmd "<bin> [args]"] [--host 127.0.0.1] [--port 3880]
 * - DevOps subcommands (v3.9):
 *     node bridge-cli.mjs pareto [--host ...] [--port ...]
 *     node bridge-cli.mjs cost [--csv]
 *     node bridge-cli.mjs checkpoint <sessionId> [--label "..."]
 *     node bridge-cli.mjs attest <sessionId> [--verify] [--md]
 *     node bridge-cli.mjs backup [--label "..."] [--vacuum]
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SUBCOMMANDS = new Set([
  'pareto',
  'cost',
  'checkpoint',
  'attest',
  'backup',
  'doctor',
  'cron',
  'help',
  '--help',
  '-h',
]);

function resolveDefaultToken() {
  if (process.env.AGENT_BRIDGE_TOKEN) return process.env.AGENT_BRIDGE_TOKEN;
  const tokenPath = path.join(__dirname, 'data', '.bridge-token');
  try {
    if (fs.existsSync(tokenPath)) return fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {}
  return '';
}

function parseArgs(argv) {
  const first = argv[2] && !argv[2].startsWith('--') && SUBCOMMANDS.has(argv[2]) ? argv[2] : '';
  const isHelpFlag = argv[2] === '--help' || argv[2] === '-h';
  const subcommand = isHelpFlag ? 'help' : first;
  const startIdx = subcommand ? 3 : 2;
  const positional = [];

  const args = {
    subcommand,
    positional,
    host: process.env.AGENT_BRIDGE_HOST || '127.0.0.1',
    port: process.env.AGENT_BRIDGE_PORT || '3880',
    agent: process.env.AGENT_BRIDGE_ID || '',
    cmd: '',
    timeoutMs: 300_000,
    token: process.env.AGENT_BRIDGE_TOKEN || '',
    csv: false,
    verify: false,
    md: false,
    vacuum: false,
    label: '',
    repo: '',
    name: '',
    type: '',
    cron: '',
    every: '',
    maxUsd: '',
    onlyChanged: false,
    limit: '',
    prompt: '',
    title: '',
  };

  for (let i = startIdx; i < argv.length; i += 1) {
    const k = argv[i];
    const next = i + 1 < argv.length ? argv[i + 1] : undefined;
    if (k === '--host' && next) { args.host = next; i += 1; }
    else if (k === '--port' && next) { args.port = next; i += 1; }
    else if (k === '--agent' && next) { args.agent = next; i += 1; }
    else if (k === '--cmd' && next) { args.cmd = next; i += 1; }
    else if (k === '--timeout' && next) { args.timeoutMs = Math.max(5000, Number(next) || 300_000); i += 1; }
    else if (k === '--token' && next) { args.token = next; i += 1; }
    else if (k === '--label' && next) { args.label = next; i += 1; }
    else if (k === '--repo' && next) { args.repo = next; i += 1; }
    else if (k === '--name' && next) { args.name = next; i += 1; }
    else if (k === '--type' && next) { args.type = next; i += 1; }
    else if (k === '--cron' && next) { args.cron = next; i += 1; }
    else if (k === '--every' && next) { args.every = next; i += 1; }
    else if (k === '--max-usd' && next) { args.maxUsd = next; i += 1; }
    else if (k === '--limit' && next) { args.limit = next; i += 1; }
    else if (k === '--prompt' && next) { args.prompt = next; i += 1; }
    else if (k === '--title' && next) { args.title = next; i += 1; }
    else if (k === '--only-changed') { args.onlyChanged = true; }
    else if (k === '--csv') { args.csv = true; }
    else if (k === '--verify') { args.verify = true; }
    else if (k === '--md') { args.md = true; }
    else if (k === '--vacuum') { args.vacuum = true; }
    else if (!k.startsWith('--')) { positional.push(k); }
  }
  if (!args.token) {
    args.token = resolveDefaultToken();
  }
  return args;
}

const parsed = parseArgs(process.argv);
const { subcommand, positional, host, port, agent, cmd, timeoutMs, token } = parsed;
const hubBase = `http://${host}:${port}`;

function authHeaders(extra = {}) {
  const h = { ...extra };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function printHelp() {
  console.log(`AgentBridge v4.1 CLI

Bridge Mode:
  node bridge-cli.mjs --agent <handle> [--cmd "<bin> [args]"] [--host 127.0.0.1] [--port 3880]

DevOps Subcommands:
  node bridge-cli.mjs pareto                                  Query Provider Pareto Frontier benchmarks
  node bridge-cli.mjs cost [--csv]                            Query FinOps cost attribution (JSON or CSV)
  node bridge-cli.mjs checkpoint <sessionId> [--label "..."]  Save a deterministic session checkpoint
  node bridge-cli.mjs attest <sessionId> [--verify] [--md]    Fetch/verify SHA-256 Delivery Attestation
  node bridge-cli.mjs backup [--label "..."] [--vacuum]       Run WAL checkpoint + hot SQLite backup
  node bridge-cli.mjs doctor [--repo <path>]                  Run Policy-as-Code, SQLite, Webhook & Scheduler doctor
  node bridge-cli.mjs cron list                               List all scheduled autonomous jobs
  node bridge-cli.mjs cron add --name <n> --type <t> [--cron "<expr>" | --every <ms>] [--repo <p>] [--max-usd <n>] [--only-changed]
  node bridge-cli.mjs cron run <jobId>                        Trigger a scheduled job immediately
  node bridge-cli.mjs cron pause|resume <jobId>               Pause or resume a scheduled job
  node bridge-cli.mjs cron history <jobId> [--limit 20]       Inspect execution ledger for a scheduled job`);
}

function verifyAttestationDigest(manifest) {
  if (!manifest || typeof manifest !== 'object' || !manifest.payload || typeof manifest.sha256 !== 'string') {
    return { valid: false, expected: null, actual: manifest?.sha256 ?? null };
  }
  const expected = crypto.createHash('sha256').update(JSON.stringify(manifest.payload), 'utf8').digest('hex');
  const a = Buffer.from(manifest.sha256, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  return { valid, expected, actual: manifest.sha256 };
}

async function runSubcommand() {
  if (subcommand === 'help') {
    printHelp();
    return;
  }

  if (subcommand === 'pareto') {
    const resp = await fetch(`${hubBase}/api/benchmarks/providers`, { headers: authHeaders() });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    console.log(JSON.stringify(await resp.json(), null, 2));
    return;
  }

  if (subcommand === 'cost') {
    const endpoint = parsed.csv ? '/api/benchmarks/cost-attribution.csv' : '/api/benchmarks/cost-attribution';
    const resp = await fetch(`${hubBase}${endpoint}`, { headers: authHeaders() });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    if (parsed.csv) {
      process.stdout.write(await resp.text());
    } else {
      console.log(JSON.stringify(await resp.json(), null, 2));
    }
    return;
  }

  if (subcommand === 'checkpoint') {
    const sessionId = positional[0];
    if (!sessionId) throw new Error('Usage: node bridge-cli.mjs checkpoint <sessionId> [--label "..."]');
    const resp = await fetch(`${hubBase}/api/sessions/${encodeURIComponent(sessionId)}/checkpoint`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(parsed.label ? { label: parsed.label } : {}),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    console.log(JSON.stringify(await resp.json(), null, 2));
    return;
  }

  if (subcommand === 'attest') {
    const sessionId = positional[0];
    if (!sessionId) throw new Error('Usage: node bridge-cli.mjs attest <sessionId> [--verify] [--md]');
    if (parsed.md) {
      const resp = await fetch(`${hubBase}/api/sessions/${encodeURIComponent(sessionId)}/attestation.md`, {
        headers: authHeaders(),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      process.stdout.write(await resp.text());
      return;
    }
    const resp = await fetch(`${hubBase}/api/sessions/${encodeURIComponent(sessionId)}/attestation`, {
      headers: authHeaders(),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    const manifest = await resp.json();
    if (parsed.verify) {
      const check = verifyAttestationDigest(manifest);
      console.log(JSON.stringify({ ok: check.valid, sessionId, sha256: manifest.sha256, expected: check.expected }, null, 2));
      if (!check.valid) process.exit(1);
      return;
    }
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  if (subcommand === 'backup') {
    const out = {};
    if (parsed.vacuum) {
      const vacResp = await fetch(`${hubBase}/api/ops/db/vacuum`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
      });
      if (!vacResp.ok) throw new Error(`Vacuum HTTP ${vacResp.status}: ${await vacResp.text()}`);
      out.vacuum = await vacResp.json();
    }
    const bkpResp = await fetch(`${hubBase}/api/ops/backup`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(parsed.label ? { label: parsed.label } : {}),
    });
    if (!bkpResp.ok) throw new Error(`Backup HTTP ${bkpResp.status}: ${await bkpResp.text()}`);
    out.backup = await bkpResp.json();
    console.log(JSON.stringify(parsed.vacuum ? out : out.backup, null, 2));
    return;
  }

  if (subcommand === 'doctor') {
    const qs = parsed.repo ? `?repoDir=${encodeURIComponent(parsed.repo)}` : '';
    const resp = await fetch(`${hubBase}/api/ops/doctor${qs}`, { headers: authHeaders() });
    const data = await resp.json().catch(() => null);
    if (!data) throw new Error(`Doctor HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
    if (!data.ok) process.exit(1);
    return;
  }

  if (subcommand === 'cron') {
    const action = positional[0] || 'list';
    if (action === 'list') {
      const resp = await fetch(`${hubBase}/api/control-plane/schedules`, { headers: authHeaders() });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    if (action === 'add') {
      if (!parsed.name || !parsed.type) {
        throw new Error('Usage: node bridge-cli.mjs cron add --name <name> --type <jobType> [--cron "<expr>" | --every <ms>]');
      }
      const payload = {};
      if (parsed.prompt) payload.prompt = parsed.prompt;
      if (parsed.title) payload.title = parsed.title;
      const body = {
        name: parsed.name,
        jobType: parsed.type,
        scheduleKind: parsed.every && !parsed.cron ? 'interval' : 'cron',
        ...(parsed.cron ? { cronExpr: parsed.cron } : {}),
        ...(parsed.every ? { intervalMs: Number(parsed.every) } : {}),
        ...(parsed.repo ? { repoDir: parsed.repo } : {}),
        ...(parsed.maxUsd ? { maxDailyUsd: Number(parsed.maxUsd) } : {}),
        onlyWhenRepoChanged: Boolean(parsed.onlyChanged),
        payload,
      };
      const resp = await fetch(`${hubBase}/api/control-plane/schedules`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    if (action === 'run') {
      const jobId = positional[1];
      if (!jobId) throw new Error('Usage: node bridge-cli.mjs cron run <jobId>');
      const resp = await fetch(`${hubBase}/api/control-plane/schedules/${encodeURIComponent(jobId)}/run`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    if (action === 'pause' || action === 'resume') {
      const jobId = positional[1];
      if (!jobId) throw new Error(`Usage: node bridge-cli.mjs cron ${action} <jobId>`);
      const resp = await fetch(`${hubBase}/api/control-plane/schedules/${encodeURIComponent(jobId)}/toggle`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enabled: action === 'resume' }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    if (action === 'history') {
      const jobId = positional[1];
      if (!jobId) throw new Error('Usage: node bridge-cli.mjs cron history <jobId> [--limit 20]');
      const limit = Math.min(200, Math.max(1, Number(parsed.limit) || 20));
      const resp = await fetch(
        `${hubBase}/api/control-plane/schedules/${encodeURIComponent(jobId)}/runs?limit=${limit}`,
        { headers: authHeaders() }
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    throw new Error(`Unknown cron action "${action}". Expected: list | add | run | pause | resume | history`);
  }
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

if (subcommand) {
  runSubcommand().catch((err) => {
    console.error(`[AgentBridge CLI] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
} else {
  if (!agent) {
    printHelp();
    process.exit(1);
  }
  void loop();
}
