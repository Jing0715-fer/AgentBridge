#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  if (process.env.FAKE_FAIL_VERSION === '1') {
    process.stderr.write('command not found\n');
    process.exit(1);
  }
  process.stdout.write('fake-cli 2.3.4\n');
  process.exit(0);
}

if (args.includes('--early-exit')) {
  // Exit immediately without reading stdin to test EPIPE immunity
  process.stderr.write('early exit error\n');
  process.exit(2);
}

if (args.includes('--sleep')) {
  const idx = args.indexOf('--sleep');
  const ms = Number(args[idx + 1] || 15000);
  setTimeout(() => {
    process.stdout.write('woke up\n');
    process.exit(0);
  }, ms);
} else if (args.includes('--echo-args')) {
  process.stdout.write(JSON.stringify(args));
  process.exit(0);
} else if (args.includes('--utf8-chunks')) {
  // Emit a 3-byte Chinese UTF-8 character ("中" = E4 B8 AD) split across 2 Buffer chunks!
  const buf = Buffer.from('你好世界：多智能体流式输出测试', 'utf8');
  let offset = 0;
  const interval = setInterval(() => {
    if (offset >= buf.length) {
      clearInterval(interval);
      process.exit(0);
      return;
    }
    process.stdout.write(buf.subarray(offset, offset + 2));
    offset += 2;
  }, 10);
} else if (args.includes('--nonzero-with-stdout')) {
  process.stdout.write('Fatal CLI error printed to stdout');
  process.exit(1);
} else if (args[0] === 'exec') {
  // Fake Codex exec --json mode
  let stdinText = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (stdinText += c));
  process.stdin.on('end', () => {
    const outIdx = args.indexOf('-o');
    const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
    const reply = `Codex fake reply to: ${stdinText.trim().slice(0, 40)}`;
    if (outFile) fs.writeFileSync(outFile, reply, 'utf8');
    process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thr_fake_123' })}\n`);
    process.stdout.write(
      `${JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'internal reasoning should not win' } })}\n`
    );
    process.stdout.write(
      `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } })}\n`
    );
    process.exit(0);
  });
} else if (args.includes('-p')) {
  // Fake WorkBuddy (-p) mode: rejects --effort, rate-limits model-primary, succeeds on model-fallback
  let stdinText = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (stdinText += c));
  process.stdin.on('end', () => {
    if (args.includes('--effort')) {
      process.stderr.write('error: unknown option --effort\n');
      process.exit(2);
    }
    const modelIdx = args.indexOf('--model');
    const model = modelIdx !== -1 ? args[modelIdx + 1] : '';
    if (model === 'rate-limited-model') {
      process.stderr.write('HTTP 429 Too Many Requests: rate limit exceeded\n');
      process.exit(1);
    }
    process.stdout.write(`WorkBuddy OK [model=${model}]: ${stdinText.trim().slice(0, 40)}\n`);
    process.exit(0);
  });
} else {
  process.stdout.write('ok\n');
  process.exit(0);
}
