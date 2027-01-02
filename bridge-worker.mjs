#!/usr/bin/env node
/**
 * AgentBridge v4.7 Remote Worker Daemon (Zero external dependencies).
 * Connects outbound to Hub Control Plane, advertises capabilities/tags,
 * claims matching sandbox jobs, executes them locally, and reports results.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';

function parseArgs(argv) {
  const out = {
    hub: process.env.AGENT_BRIDGE_HUB_URL || 'http://127.0.0.1:3880',
    token: process.env.AGENT_BRIDGE_API_KEY || '',
    name: `${os.hostname()}-${process.platform}`,
    tags: [process.platform],
    pollMs: 3000,
    once: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--hub' && argv[i + 1]) out.hub = argv[++i];
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
    else if (a === '--name' && argv[i + 1]) out.name = argv[++i];
    else if (a === '--tags' && argv[i + 1]) out.tags = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--poll-ms' && argv[i + 1]) out.pollMs = Math.max(500, Number(argv[++i]) || 3000);
    else if (a === '--once') out.once = true;
  }
  return out;
}

async function req(cfg, urlPath, init = {}) {
  const res = await fetch(`${cfg.hub.replace(/\/+$/, '')}${urlPath}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
      ...(init.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function execShell(command, cwd, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, [], { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => {
      if (stdout.length < 32_000) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < 16_000) stderr += d.toString('utf8');
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, exitCode: code ?? 1, stdout, stderr, durationMs: Date.now() - started });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: 127, stdout, stderr: err.message, durationMs: Date.now() - started });
    });
  });
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  const reg = await req(cfg, '/api/workers/register', {
    method: 'POST',
    body: JSON.stringify({
      name: cfg.name,
      tags: cfg.tags,
      capabilities: { platform: process.platform, cpus: os.cpus().length, memMb: Math.round(os.totalmem() / 1048576) },
    }),
  });
  const workerId = reg.worker.id;
  console.log(`[bridge-worker] registered id=${workerId} name=${cfg.name} tags=${cfg.tags.join(',')}`);

  const loop = async () => {
    await req(cfg, `/api/workers/${encodeURIComponent(workerId)}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({ status: 'online' }),
    });
    const claimed = await req(cfg, `/api/workers/${encodeURIComponent(workerId)}/claim`, {
      method: 'POST',
      body: JSON.stringify({ leaseSec: 120 }),
    });
    if (claimed.job) {
      const job = claimed.job;
      console.log(`[bridge-worker] executing job=${job.id} cmd=${job.command}`);
      const res = await execShell(job.command, job.repoDir, Number(job.sandboxPolicy?.timeoutMs || 120_000));
      await req(cfg, `/api/workers/${encodeURIComponent(workerId)}/jobs/${encodeURIComponent(job.id)}/complete`, {
        method: 'POST',
        body: JSON.stringify(res),
      });
      console.log(`[bridge-worker] completed job=${job.id} ok=${res.ok} exitCode=${res.exitCode}`);
    }
  };

  if (cfg.once) {
    await loop();
    return;
  }
  while (true) {
    try {
      await loop();
    } catch (err) {
      console.error(`[bridge-worker] poll error: ${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((r) => setTimeout(r, cfg.pollMs));
  }
}

main().catch((err) => {
  console.error(`[bridge-worker] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
