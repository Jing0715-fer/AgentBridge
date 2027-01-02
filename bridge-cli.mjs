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
import { DatabaseSync } from 'node:sqlite';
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
  'eval',
  'replay',
  'worker',
  'bandit',
  'key',
  'preflight',
  'flywheel',
  'quota',
  'benchmark',
  'init',
  'bundle',
  'approvals',
  'autopilot',
  'restore',
  'openapi',
  'audit',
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
    minPassRate: '',
    out: '',
    force: false,
    dryRun: false,
    overwrite: false,
    issue: '',
    body: '',
    skipPlanGate: false,
    noStart: false,
    confirm: false,
    dataDir: '',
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
    else if (k === '--min-pass-rate' && next) { args.minPassRate = next; i += 1; }
    else if (k === '--out' && next) { args.out = next; i += 1; }
    else if (k === '--issue' && next) { args.issue = next; i += 1; }
    else if (k === '--body' && next) { args.body = next; i += 1; }
    else if (k === '--data-dir' && next) { args.dataDir = next; i += 1; }
    else if (k === '--skip-plan-gate') { args.skipPlanGate = true; }
    else if (k === '--no-start') { args.noStart = true; }
    else if (k === '--confirm') { args.confirm = true; }
    else if (k === '--force') { args.force = true; }
    else if (k === '--dry-run') { args.dryRun = true; }
    else if (k === '--overwrite') { args.overwrite = true; }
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
  console.log(`AgentBridge v4.9 CLI

Bridge Mode:
  node bridge-cli.mjs --agent <handle> [--cmd "<bin> [args]"] [--host 127.0.0.1] [--port 3880]

DevOps Subcommands:
  node bridge-cli.mjs pareto                                  Query Provider Pareto Frontier benchmarks
  node bridge-cli.mjs cost [--csv]                            Query FinOps cost attribution (JSON or CSV)
  node bridge-cli.mjs quota [status] [--repo <path>]          Inspect workspace FinOps USD quota & hard-breaker status
  node bridge-cli.mjs benchmark repo [run|leaderboard]        Run/read real-world mini-repo benchmark leaderboard
  node bridge-cli.mjs checkpoint <sessionId> [--label "..."]  Save a deterministic session checkpoint
  node bridge-cli.mjs attest <sessionId> [--verify] [--md]    Fetch/verify SHA-256 Delivery Attestation
  node bridge-cli.mjs backup [--label "..."] [--vacuum]       Run WAL checkpoint + hot SQLite backup
  node bridge-cli.mjs restore <file> [--data-dir <d>] --confirm  Verify SHA-256 + integrity & restore SQLite backup
  node bridge-cli.mjs doctor [--repo <path>] [--fix] [--dry-run]  Run 11-point Governance Doctor (or safe self-heal)
  node bridge-cli.mjs openapi [--out <file>]                  Export OpenAPI 3.1 contract JSON
  node bridge-cli.mjs audit verify-chain|anchor|anchors       Verify/anchor SHA-256 hash-chained security audit ledger
  node bridge-cli.mjs replay list <sessionId> | run <snapId>  List or run deterministic offline Turn Replay
  node bridge-cli.mjs worker list | jobs | logs <jobId>       Inspect distributed remote workers, jobs & live logs
  node bridge-cli.mjs bandit stats [--task-class <cls>]       Inspect Thompson Sampling Bandit arm stats
  node bridge-cli.mjs key rotate <keyId> [--grace-hours 24]   Zero-downtime dual-active API key rotation
  node bridge-cli.mjs preflight [--repo <path>]               Run Merge-Train concurrent worktree conflict preflight
  node bridge-cli.mjs flywheel list | overnight               List flywheel cases or run overnight autonomous sweep
  node bridge-cli.mjs approvals                               List pending Writes, Plan Gates, Workflow Gates & Deliveries
  node bridge-cli.mjs autopilot list                          List Issue-to-PR Autopilot runs
  node bridge-cli.mjs autopilot --title "..." [--issue <ref>] [--repo <p>] [--skip-plan-gate]
  node bridge-cli.mjs init [--repo <path>] [--force]          Scaffold .agentbridge.json, starter Skill & Smoke Eval locally
  node bridge-cli.mjs bundle export [--repo <p>] [--out <f>]  Export sanitized project bundle (no secrets)
  node bridge-cli.mjs bundle import <file> [--repo <p>] [--dry-run] [--overwrite]
  node bridge-cli.mjs cron list                               List all scheduled autonomous jobs
  node bridge-cli.mjs cron add --name <n> --type <t> [--cron "<expr>" | --every <ms>] [--repo <p>] [--max-usd <n>] [--only-changed]
  node bridge-cli.mjs cron run <jobId>                        Trigger a scheduled job immediately
  node bridge-cli.mjs cron pause|resume <jobId>               Pause or resume a scheduled job
  node bridge-cli.mjs cron history <jobId> [--limit 20]       Inspect execution ledger for a scheduled job
  node bridge-cli.mjs eval list                               List all Eval suites & recent runs
  node bridge-cli.mjs eval run <suiteId> [--min-pass-rate N]  Run Eval suite synchronously with CI pass-rate gate
  node bridge-cli.mjs eval report <runId>                     Inspect detailed JSON report of an Eval run`);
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

  if (subcommand === 'quota') {
    const action = positional[0] || 'list';
    const url =
      action === 'status'
        ? `${hubBase}/api/finops/quotas/status${parsed.repo ? `?workspaceDir=${encodeURIComponent(parsed.repo)}` : ''}`
        : `${hubBase}/api/finops/quotas`;
    const resp = await fetch(url, { headers: authHeaders() });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    console.log(JSON.stringify(await resp.json(), null, 2));
    return;
  }

  if (subcommand === 'benchmark') {
    const sub = positional[1] || positional[0] || 'leaderboard';
    const isRun = sub === 'run';
    const resp = await fetch(`${hubBase}${isRun ? '/api/benchmarks/repo/run' : '/api/benchmarks/repo/leaderboard'}`, {
      method: isRun ? 'POST' : 'GET',
      headers: authHeaders(isRun ? { 'Content-Type': 'application/json' } : {}),
      ...(isRun ? { body: JSON.stringify({}) } : {}),
    });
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

  if (subcommand === 'restore') {
    const backupArg = positional[0];
    if (!backupArg) throw new Error('Usage: node bridge-cli.mjs restore <backupFile> [--data-dir <dir>] --confirm');
    if (!parsed.confirm) {
      throw new Error('Refused: disaster-recovery restore requires explicit --confirm flag');
    }
    const dataDir = path.resolve(parsed.dataDir || process.env.AGENT_BRIDGE_DATA_DIR || path.join(__dirname, 'data'));
    const backupsDir = path.join(dataDir, 'backups');
    const candidate =
      path.isAbsolute(backupArg) || backupArg.includes(path.sep) || backupArg.includes('/')
        ? path.resolve(backupArg)
        : path.join(backupsDir, backupArg);
    if (!candidate.endsWith('.db') || !fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      throw new Error(`Backup file not found or invalid (.db required): ${candidate}`);
    }
    const shaOf = (fp) => crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
    const actualSha = shaOf(candidate);
    const shaFile = `${candidate}.sha256`;
    let expectedSha = null;
    if (fs.existsSync(shaFile)) {
      expectedSha = fs.readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0] || null;
      if (expectedSha) {
        const a = Buffer.from(actualSha, 'utf8');
        const b = Buffer.from(expectedSha, 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          throw new Error(`SHA-256 mismatch for ${candidate} (expected ${expectedSha}, got ${actualSha})`);
        }
      }
    }
    const checkSqlite = (fp) => {
      const db = new DatabaseSync(fp, { readOnly: true });
      try {
        const row = db.prepare('PRAGMA integrity_check').get();
        const msg = String(row?.integrity_check || 'unknown');
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name || ''));
        const missing = ['sessions', 'messages', 'config_kv'].filter((t) => !tables.includes(t));
        if (msg.toLowerCase() !== 'ok' || missing.length > 0) {
          throw new Error(`SQLite integrity failed (${msg}${missing.length ? `, missing: ${missing.join(',')}` : ''})`);
        }
        return { integrity: msg, tableCount: tables.length };
      } finally {
        try { db.close(); } catch {}
      }
    };
    const verified = checkSqlite(candidate);
    fs.mkdirSync(backupsDir, { recursive: true });
    const targetDb = path.join(dataDir, 'agentbridge.db');
    let preRestore = null;
    if (fs.existsSync(targetDb)) {
      try {
        const cur = new DatabaseSync(targetDb);
        try { cur.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } finally { cur.close(); }
      } catch {}
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const preName = `pre-restore-${ts}.db`;
      const prePath = path.join(backupsDir, preName);
      fs.copyFileSync(targetDb, prePath);
      const preSha = shaOf(prePath);
      fs.writeFileSync(`${prePath}.sha256`, `${preSha}  ${preName}\n`, 'utf8');
      preRestore = { filename: preName, sha256: preSha, path: prePath };
    }
    for (const suf of ['-wal', '-shm']) {
      if (fs.existsSync(`${targetDb}${suf}`)) fs.unlinkSync(`${targetDb}${suf}`);
    }
    const tmpDest = `${targetDb}.restoring-${Date.now()}`;
    fs.copyFileSync(candidate, tmpDest);
    fs.renameSync(tmpDest, targetDb);
    const postVerified = checkSqlite(targetDb);
    console.log(
      JSON.stringify(
        {
          ok: true,
          restoredFrom: candidate,
          targetDbPath: targetDb,
          sha256: actualSha,
          sha256Verified: Boolean(expectedSha),
          preRestoreBackup: preRestore,
          tableCount: postVerified.tableCount,
          integrity: verified.integrity,
        },
        null,
        2
      )
    );
    return;
  }

  if (subcommand === 'doctor') {
    if (process.argv.includes('--fix')) {
      const resp = await fetch(`${hubBase}/api/ops/doctor/fix`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ repoDir: parsed.repo || undefined, dryRun: process.argv.includes('--dry-run') }),
      });
      const data = await resp.json().catch(() => null);
      if (!data) throw new Error(`Doctor fix HTTP ${resp.status}`);
      console.log(JSON.stringify(data, null, 2));
      if (!data.ok) process.exit(1);
      return;
    }
    const qs = parsed.repo ? `?repoDir=${encodeURIComponent(parsed.repo)}` : '';
    const resp = await fetch(`${hubBase}/api/ops/doctor${qs}`, { headers: authHeaders() });
    const data = await resp.json().catch(() => null);
    if (!data) throw new Error(`Doctor HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
    if (!data.ok) process.exit(1);
    return;
  }

  if (subcommand === 'openapi') {
    const resp = await fetch(`${hubBase}/api/openapi.json`, { headers: authHeaders() });
    if (!resp.ok) throw new Error(`OpenAPI HTTP ${resp.status}`);
    const text = JSON.stringify(await resp.json(), null, 2);
    if (parsed.out) {
      fs.writeFileSync(path.resolve(parsed.out), text + '\n', 'utf8');
      console.log(JSON.stringify({ ok: true, out: path.resolve(parsed.out) }));
    } else {
      console.log(text);
    }
    return;
  }

  if (subcommand === 'audit') {
    const action = positional[0] || 'verify-chain';
    if (action === 'anchor') {
      const resp = await fetch(`${hubBase}/api/security/audit/anchor`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ target: 'json' }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data) throw new Error(`Audit anchor HTTP ${resp.status}`);
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action === 'anchors') {
      const resp = await fetch(`${hubBase}/api/security/audit/anchors`, { headers: authHeaders() });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data) throw new Error(`Audit anchors HTTP ${resp.status}`);
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action !== 'verify-chain') throw new Error('Usage: node bridge-cli.mjs audit verify-chain|anchor|anchors');
    const resp = await fetch(`${hubBase}/api/security/audit/verify-chain`, { headers: authHeaders() });
    const data = await resp.json().catch(() => null);
    if (!data) throw new Error(`Audit verify-chain HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
    if (!data.ok) process.exit(1);
    return;
  }

  if (subcommand === 'replay') {
    const action = positional[0] || 'list';
    const targetId = positional[1];
    if (!targetId) throw new Error('Usage: node bridge-cli.mjs replay list <sessionId> | run <snapshotId>');
    if (action === 'run') {
      const resp = await fetch(`${hubBase}/api/replay/snapshots/${encodeURIComponent(targetId)}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({}),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data) throw new Error(`Replay run HTTP ${resp.status}`);
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const resp = await fetch(`${hubBase}/api/replay/sessions/${encodeURIComponent(targetId)}/snapshots`, {
      headers: authHeaders(),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error(`Replay list HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (subcommand === 'worker') {
    const action = positional[0] || 'list';
    if (action === 'logs') {
      const jobId = positional[1];
      if (!jobId) throw new Error('Usage: node bridge-cli.mjs worker logs <jobId>');
      const resp = await fetch(`${hubBase}/api/workers/jobs/${encodeURIComponent(jobId)}/logs/stream?format=json`, {
        headers: authHeaders(),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data) throw new Error(`Worker logs HTTP ${resp.status}`);
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const url = action === 'jobs' ? `${hubBase}/api/workers/jobs` : `${hubBase}/api/workers`;
    const resp = await fetch(url, { headers: authHeaders() });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error(`Worker ${action} HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (subcommand === 'bandit') {
    const resp = await fetch(`${hubBase}/api/model-pool/bandit/stats`, { headers: authHeaders() });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error(`Bandit stats HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (subcommand === 'key') {
    const action = positional[0];
    const keyId = positional[1];
    if (action !== 'rotate' || !keyId) throw new Error('Usage: node bridge-cli.mjs key rotate <keyId>');
    const resp = await fetch(`${hubBase}/api/security/api-keys/${encodeURIComponent(keyId)}/rotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ graceHours: 24 }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error(`Key rotate HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (subcommand === 'preflight') {
    const resp = await fetch(`${hubBase}/api/control-plane/delivery-queue/preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ repoDir: parsed.repo || process.cwd() }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error(`Preflight HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (subcommand === 'flywheel') {
    const action = positional[0] || 'list';
    if (action === 'overnight') {
      const resp = await fetch(`${hubBase}/api/flywheel/overnight/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({}),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data) throw new Error(`Flywheel overnight HTTP ${resp.status}`);
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const resp = await fetch(`${hubBase}/api/flywheel/cases`, { headers: authHeaders() });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error(`Flywheel list HTTP ${resp.status}`);
    console.log(JSON.stringify(data, null, 2));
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

  if (subcommand === 'eval') {
    const action = positional[0] || 'list';
    if (action === 'list') {
      const resp = await fetch(`${hubBase}/api/evals/suites`, { headers: authHeaders() });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    if (action === 'run') {
      const suiteId = positional[1];
      if (!suiteId) throw new Error('Usage: node bridge-cli.mjs eval run <suiteId> [--min-pass-rate <0-100>]');
      const resp = await fetch(`${hubBase}/api/evals/suites/${encodeURIComponent(suiteId)}/run?sync=true`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sync: true }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      const data = await resp.json();
      console.log(JSON.stringify(data, null, 2));
      const minRate = parsed.minPassRate !== '' ? Number(parsed.minPassRate) : null;
      const actualRate = Number(data?.run?.summary?.overallPassRatePct ?? 0);
      if (minRate !== null && Number.isFinite(minRate) && actualRate < minRate) {
        process.exit(1);
      }
      return;
    }
    if (action === 'report') {
      const runId = positional[1];
      if (!runId) throw new Error('Usage: node bridge-cli.mjs eval report <runId>');
      const resp = await fetch(`${hubBase}/api/evals/runs/${encodeURIComponent(runId)}`, { headers: authHeaders() });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    throw new Error(`Unknown eval action "${action}". Expected: list | run | report`);
  }

  if (subcommand === 'approvals') {
    const resp = await fetch(`${hubBase}/api/approvals/pending`, { headers: authHeaders() });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    console.log(JSON.stringify(await resp.json(), null, 2));
    return;
  }

  if (subcommand === 'autopilot') {
    const action = positional[0] || (parsed.title || parsed.issue ? 'launch' : 'list');
    if (action === 'list') {
      const resp = await fetch(`${hubBase}/api/autopilot/runs`, { headers: authHeaders() });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    const resp = await fetch(`${hubBase}/api/autopilot/issue`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        ...(parsed.issue ? { issueRef: parsed.issue } : {}),
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.body ? { body: parsed.body } : {}),
        ...(parsed.repo ? { repoDir: parsed.repo } : {}),
        skipPlanGate: parsed.skipPlanGate,
        autoStart: !parsed.noStart,
      }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    console.log(JSON.stringify(await resp.json(), null, 2));
    return;
  }

  if (subcommand === 'init') {
    const targetRepo = path.resolve(parsed.repo || process.cwd());
    fs.mkdirSync(targetRepo, { recursive: true });
    let stack = 'generic';
    let verifyCmd = 'git status --short';
    let repoName = path.basename(targetRepo) || 'workspace';
    const pkgPath = path.join(targetRepo, 'package.json');
    if (fs.existsSync(pkgPath)) {
      stack = 'node-typescript';
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg.name) repoName = pkg.name;
        const sc = pkg.scripts || {};
        const cmds = [];
        if (sc.typecheck) cmds.push('npm run typecheck');
        if (sc.test) cmds.push('npm test');
        verifyCmd = cmds.length ? cmds.join(' && ') : 'npm test';
      } catch {
        verifyCmd = 'npm test';
      }
    } else if (fs.existsSync(path.join(targetRepo, 'pyproject.toml')) || fs.existsSync(path.join(targetRepo, 'requirements.txt'))) {
      stack = 'python';
      verifyCmd = 'pytest';
    } else if (fs.existsSync(path.join(targetRepo, 'go.mod'))) {
      stack = 'go';
      verifyCmd = 'go test ./...';
    } else if (fs.existsSync(path.join(targetRepo, 'Cargo.toml'))) {
      stack = 'rust';
      verifyCmd = 'cargo test';
    }
    const created = [];
    const skipped = [];
    const writeFile = (rel, text) => {
      const full = path.join(targetRepo, rel);
      if (fs.existsSync(full) && !parsed.force) { skipped.push(rel); return; }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text, 'utf8');
      created.push(rel);
    };
    writeFile(
      '.agentbridge.json',
      `${JSON.stringify({ name: repoName, defaultVerifyCmd: verifyCmd, budgetPolicy: { maxDurationSec: 900, maxEstimatedTokens: 250000, maxEstimatedUsd: 2.5, maxConsecutiveFailures: 3 }, blastRadius: { maxFiles: 15, maxDiffLines: 1200, blockTestTampering: true } }, null, 2)}\n`
    );
    writeFile(
      '.agentbridge/skills/repo-conventions/SKILL.md',
      `---\nname: ${repoName} 工程规范\ndescription: ${stack} 仓库最小改动与验证门禁规范\ntriggers: [fix, refactor, test, ${stack}]\ncapabilityTag: coding\n---\n\n## 核心原则\n1. 先读取关联契约与测试，坚持最小改动。\n2. 严禁硬编码密钥或绕过安全校验。\n\n## 验证命令\n- \`${verifyCmd}\`\n`
    );
    writeFile(
      '.agentbridge/evals/smoke-eval.json',
      `${JSON.stringify({ id: 'repo-smoke-eval', name: `${repoName} Smoke Eval`, description: '基础工程规范回归套件', cases: [{ id: 'c1', title: '核心验证命令', prompt: `简述 ${repoName} 仓库改动后的必跑验证命令`, expectedContains: [verifyCmd.split(' ')[0] || 'test'] }] }, null, 2)}\n`
    );
    console.log(JSON.stringify({ ok: true, repoDir: targetRepo, detectedStack: stack, verifyCmd, created, skipped }, null, 2));
    return;
  }

  if (subcommand === 'bundle') {
    const action = positional[0] || 'export';
    if (action === 'export') {
      const resp = await fetch(`${hubBase}/api/ops/bundle/export`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ repoDir: parsed.repo || undefined }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      const data = await resp.json();
      const text = `${JSON.stringify(data, null, 2)}\n`;
      if (parsed.out) {
        fs.mkdirSync(path.dirname(path.resolve(parsed.out)), { recursive: true });
        fs.writeFileSync(path.resolve(parsed.out), text, 'utf8');
        console.log(JSON.stringify({ ok: true, writtenTo: path.resolve(parsed.out), skills: data.skills?.length || 0, evals: data.evals?.length || 0 }, null, 2));
      } else {
        process.stdout.write(text);
      }
      return;
    }
    if (action === 'import') {
      const file = positional[1];
      if (!file) throw new Error('Usage: node bridge-cli.mjs bundle import <file> [--repo <path>] [--dry-run] [--overwrite]');
      const bundle = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
      const resp = await fetch(`${hubBase}/api/ops/bundle/import`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          repoDir: parsed.repo || undefined,
          bundle,
          dryRun: parsed.dryRun,
          overwrite: parsed.overwrite,
        }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      console.log(JSON.stringify(await resp.json(), null, 2));
      return;
    }
    throw new Error(`Unknown bundle action "${action}". Expected: export | import`);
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
