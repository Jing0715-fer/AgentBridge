import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { CodexProvider, parseCodexExecJsonl } from '../src/server/providers/codex.js';
import { WorkBuddyProvider } from '../src/server/providers/workbuddy.js';
import { runProcess } from '../src/server/runners/process-runner.js';
import { createDefaultConfig } from '../src/server/storage/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = path.join(__dirname, 'fixtures', 'fake-cli.mjs');

describe('Hardened ProcessRunner & Provider Adapters', () => {
  it('passes shell metacharacters literally without command injection (shell: false)', async () => {
    const res = await runProcess({
      command: process.execPath,
      args: [FAKE_CLI, '--echo-args', 'safe&echo INJECTED|whoami'],
      rawExecutable: true,
    });
    assert.equal(res.ok, true);
    const echoed = JSON.parse(res.stdout) as string[];
    assert.equal(echoed[1], 'safe&echo INJECTED|whoami');
  });

  it('survives early child exit without crashing on EPIPE', async () => {
    const res = await runProcess({
      command: process.execPath,
      args: [FAKE_CLI, '--early-exit'],
      stdin: 'A'.repeat(256 * 1024),
      rawExecutable: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 2);
  });

  it('streams split multi-byte UTF-8 Chinese chunks without U+FFFD corruption', async () => {
    const streamed: string[] = [];
    const res = await runProcess({
      command: process.execPath,
      args: [FAKE_CLI, '--utf8-chunks'],
      rawExecutable: true,
      onChunk: ({ text }) => streamed.push(text),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stdout, '你好世界：多智能体流式输出测试');
    assert.equal(streamed.join(''), '你好世界：多智能体流式输出测试');
    assert.ok(!res.stdout.includes('\uFFFD'));
  });

  it('aborts in-flight process promptly via AbortSignal', async () => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 150);
    const res = await runProcess({
      command: process.execPath,
      args: [FAKE_CLI, '--sleep', '20000'],
      signal: ctrl.signal,
      rawExecutable: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.aborted, true);
    assert.ok(res.durationMs < 5000);
  });

  it('never treats non-zero exit with stdout as ok: true', async () => {
    const res = await runProcess({
      command: process.execPath,
      args: [FAKE_CLI, '--nonzero-with-stdout'],
      rawExecutable: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
  });

  it('reports missing binaries strictly as installed: false', async () => {
    const cfg = createDefaultConfig();
    cfg.codex.command = 'definitely_nonexistent_binary_xyz_999';
    cfg.workbuddy.command = 'definitely_nonexistent_binary_xyz_999';

    const cxHealth = await new CodexProvider().checkHealth(cfg);
    assert.equal(cxHealth.installed, false);
    assert.equal(cxHealth.online, false);

    const wbHealth = await new WorkBuddyProvider().checkHealth(cfg);
    assert.equal(wbHealth.installed, false);
    assert.equal(wbHealth.online, false);
  });

  it('parseCodexExecJsonl selects agent_message and ignores reasoning items', () => {
    const sample = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_1' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Final answer' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'Secret chain' } }),
    ].join('\n');
    const parsed = parseCodexExecJsonl(sample);
    assert.equal(parsed.threadId, 'thr_1');
    assert.equal(parsed.lastText, 'Final answer');
    assert.equal(parsed.failedError, null);
  });

  it('WorkBuddyProvider preserves effort=auto fallback when switching to fallbackModel on 429', async () => {
    // Create a thin Windows/POSIX-friendly shim script or invoke via a small .cmd / wrapper isn't needed:
    // Verify via WorkBuddyProvider by creating a tiny temp shim? Better: test with node directly?
    // WorkBuddyProvider passes `-p` as arg 0, so we write a 1-line executable wrapper in temp dir!
    const fs = await import('node:fs');
    const os = await import('node:os');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shim-'));
    try {
      const shimPath =
        process.platform === 'win32'
          ? path.join(tmpDir, 'fake-wb.cmd')
          : path.join(tmpDir, 'fake-wb.sh');
      if (process.platform === 'win32') {
        // Matches npm shim format so resolveExecutable unwraps it to direct node execution!
        const rel = path.relative(tmpDir, FAKE_CLI);
        fs.writeFileSync(shimPath, `@ECHO off\r\n"%_prog%"  "%dp0%\\${rel}" %*\r\n`, 'utf8');
      } else {
        fs.writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
      }

      const cfg = createDefaultConfig(tmpDir);
      cfg.workbuddy.command = shimPath;
      cfg.workbuddy.model = 'rate-limited-model';
      cfg.workbuddy.fallbackModel = 'fallback-ok-model';
      cfg.workbuddy.effort = 'high';

      const res = await new WorkBuddyProvider().runTurn({
        prompt: 'hello workbuddy',
        cwd: tmpDir,
        config: cfg,
        permissionTier: 'approval_required',
      });
      assert.equal(res.ok, true);
      assert.equal(res.model, 'fallback-ok-model');
      assert.equal(res.effort, 'auto');
      assert.match(res.text, /WorkBuddy OK \[model=fallback-ok-model\]/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
