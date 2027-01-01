#!/usr/bin/env node
/**
 * AgentBridge v3.8 Zero-Dependency Offline Delivery Attestation Verifier CLI
 * Usage:
 *   node scripts/verify-attestation.mjs <attestation.json>
 *   cat attestation.json | node scripts/verify-attestation.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

function readInput(fileArg) {
  if (fileArg && fileArg !== '-') {
    return fs.readFileSync(fileArg, 'utf8');
  }
  return fs.readFileSync(0, 'utf8');
}

try {
  const raw = readInput(process.argv[2]);
  const manifest = JSON.parse(raw);
  if (!manifest || typeof manifest !== 'object' || !manifest.payload || typeof manifest.sha256 !== 'string') {
    console.error(JSON.stringify({ ok: false, error: 'Invalid attestation manifest structure' }));
    process.exit(1);
  }
  const expected = crypto.createHash('sha256').update(JSON.stringify(manifest.payload), 'utf8').digest('hex');
  const a = Buffer.from(manifest.sha256, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  const result = {
    ok: valid,
    schemaVersion: manifest.payload.schemaVersion || null,
    sessionId: manifest.payload.sessionId || null,
    commitSha: manifest.payload.commitSha || null,
    sha256: manifest.sha256,
    expectedSha256: valid ? undefined : expected,
  };
  console.log(JSON.stringify(result, null, 2));
  process.exit(valid ? 0 : 1);
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
}
