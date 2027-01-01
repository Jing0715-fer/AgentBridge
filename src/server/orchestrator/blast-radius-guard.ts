export interface BlastRadiusPolicy {
  maxFilesChanged?: number;
  allowedGlobs?: string[];
  blockTestTampering?: boolean;
  lockSensitiveFiles?: boolean;
}

export interface BlastRadiusViolation {
  code: 'max_files_exceeded' | 'disallowed_path' | 'sensitive_file_locked' | 'test_tampering';
  severity: 'high' | 'medium';
  message: string;
  files?: string[];
}

export interface BlastRadiusEvaluation {
  ok: boolean;
  requiresApproval: boolean;
  changedFilesCount: number;
  violations: BlastRadiusViolation[];
}

const SENSITIVE_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.env(?:\.[^/]+)?|\.github\/workflows\/[^/]+|src\/server\/security\/[^/]+)$/i;

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?)$/i;

const ASSERTION_RE = /\b(?:assert(?:\.[a-zA-Z]+)?|expect)\s*\(/;
const TEST_SKIP_RE = /\b(?:it|test|describe)\.(?:skip|only)\s*\(/;

function globToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, '/').trim();
  const escaped = norm
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/___DOUBLE_STAR___/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function detectTestTampering(diffText: string): { tamperedFiles: string[]; details: string[] } {
  const tamperedFiles = new Set<string>();
  const details: string[] = [];
  let currentFile = '';
  let removedAssertions = 0;
  let addedAssertions = 0;
  let addedSkipOrOnly = false;

  const flush = () => {
    if (!currentFile || !TEST_FILE_RE.test(currentFile)) return;
    if (addedSkipOrOnly) {
      tamperedFiles.add(currentFile);
      details.push(`${currentFile}: 新增 .skip() / .only() 跳过测试`);
    } else if (removedAssertions > addedAssertions) {
      tamperedFiles.add(currentFile);
      details.push(`${currentFile}: 断言净减少 (-${removedAssertions} / +${addedAssertions})`);
    }
  };

  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ') || line.startsWith('+++ b/')) {
      if (line.startsWith('diff --git ')) {
        flush();
        currentFile = '';
        removedAssertions = 0;
        addedAssertions = 0;
        addedSkipOrOnly = false;
      } else {
        currentFile = line.slice(6).replace(/\\/g, '/').trim();
      }
      continue;
    }
    if (!currentFile || !TEST_FILE_RE.test(currentFile)) continue;
    if (line.startsWith('-') && !line.startsWith('---')) {
      if (ASSERTION_RE.test(line)) removedAssertions++;
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      if (ASSERTION_RE.test(line)) addedAssertions++;
      if (TEST_SKIP_RE.test(line)) addedSkipOrOnly = true;
    }
  }
  flush();

  return { tamperedFiles: Array.from(tamperedFiles), details };
}

/**
 * Evaluates a candidate change set BEFORE merge/commit to stop runaway diffs,
 * out-of-scope edits, sensitive lockfile/CI edits, and test-tampering reward hacking.
 */
export function evaluateBlastRadius(input: {
  changedFiles: string[];
  diffText?: string;
  policy?: BlastRadiusPolicy;
}): BlastRadiusEvaluation {
  const policy = {
    maxFilesChanged: input.policy?.maxFilesChanged ?? 25,
    allowedGlobs: input.policy?.allowedGlobs ?? [],
    blockTestTampering: input.policy?.blockTestTampering !== false,
    lockSensitiveFiles: input.policy?.lockSensitiveFiles !== false,
  };

  const normalizedFiles = Array.from(
    new Set(input.changedFiles.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))
  );
  const violations: BlastRadiusViolation[] = [];

  if (normalizedFiles.length > policy.maxFilesChanged) {
    violations.push({
      code: 'max_files_exceeded',
      severity: 'high',
      message: `变更文件数 (${normalizedFiles.length}) 超过上限 (${policy.maxFilesChanged})`,
      files: normalizedFiles.slice(0, 30),
    });
  }

  if (policy.allowedGlobs.length > 0) {
    const matchers = policy.allowedGlobs.map(globToRegExp);
    const disallowed = normalizedFiles.filter((f) => !matchers.some((re) => re.test(f)));
    if (disallowed.length > 0) {
      violations.push({
        code: 'disallowed_path',
        severity: 'high',
        message: `存在超出允许路径白名单的改动 (${disallowed.length} 个文件)`,
        files: disallowed,
      });
    }
  }

  if (policy.lockSensitiveFiles) {
    const sensitive = normalizedFiles.filter((f) => SENSITIVE_FILE_RE.test(f));
    if (sensitive.length > 0) {
      violations.push({
        code: 'sensitive_file_locked',
        severity: 'medium',
        message: `涉及锁文件/CI/安全核心目录，需人工显式审批 (${sensitive.join(', ')})`,
        files: sensitive,
      });
    }
  }

  if (policy.blockTestTampering && input.diffText) {
    const tamper = detectTestTampering(input.diffText);
    if (tamper.tamperedFiles.length > 0) {
      violations.push({
        code: 'test_tampering',
        severity: 'high',
        message: `检测到疑似弱化或跳过单测断言 (Reward Hacking): ${tamper.details.join('; ')}`,
        files: tamper.tamperedFiles,
      });
    }
  }

  const hasHigh = violations.some((v) => v.severity === 'high');
  return {
    ok: !hasHigh,
    requiresApproval: violations.length > 0,
    changedFilesCount: normalizedFiles.length,
    violations,
  };
}
