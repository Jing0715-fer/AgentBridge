export type DlpMode = 'redact' | 'block' | 'audit_only';

export interface DlpPolicy {
  mode: DlpMode;
  redactPii: boolean;
  skipLoopbackLlm: boolean;
}

export const DEFAULT_DLP_POLICY: DlpPolicy = {
  mode: 'redact',
  redactPii: false,
  skipLoopbackLlm: false,
};

export interface DlpRuleHit {
  category: string;
  count: number;
}

export interface DlpScanResult {
  text: string;
  redacted: boolean;
  blocked: boolean;
  totalMatches: number;
  hits: DlpRuleHit[];
}

interface DlpRule {
  category: string;
  pii?: boolean;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const DLP_RULES: readonly DlpRule[] = [
  {
    category: 'PEM_PRIVATE_KEY',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{20,}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED:PEM_PRIVATE_KEY]',
  },
  {
    category: 'AWS_ACCESS_KEY',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    category: 'ANTHROPIC_KEY',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{18,}\b/g,
    replace: () => '[REDACTED:ANTHROPIC_KEY]',
  },
  {
    category: 'OPENAI_API_KEY',
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[REDACTED:OPENAI_API_KEY]',
  },
  {
    category: 'GITHUB_TOKEN',
    pattern: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
    replace: () => '[REDACTED:GITHUB_TOKEN]',
  },
  {
    category: 'GOOGLE_API_KEY',
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: () => '[REDACTED:GOOGLE_API_KEY]',
  },
  {
    category: 'JWT_TOKEN',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => '[REDACTED:JWT_TOKEN]',
  },
  {
    category: 'DB_CONN_SECRET',
    pattern: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]{1,64}:)[^@\s/]{4,128}@/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:DB_CONN_SECRET]@`,
  },
  {
    category: 'BEARER_TOKEN',
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:BEARER_TOKEN]`,
  },
  {
    category: 'ENV_SECRET_ASSIGN',
    pattern:
      /\b((?:[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_KEY|AUTH_TOKEN|PRIVATE_KEY|DB_PASSWORD|MASTER_TOKEN)|AGENT_BRIDGE_TOKEN)\s*[:=]\s*['"]?)([A-Za-z0-9/+=_.-]{12,})(['"]?)/g,
    replace: (_m, pre, val, suf) => {
      if (val.startsWith('[REDACTED:')) return `${pre}${val}${suf}`;
      return `${pre}[REDACTED:ENV_SECRET_ASSIGN]${suf}`;
    },
  },
  {
    category: 'EMAIL_PII',
    pii: true,
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replace: () => '[REDACTED:EMAIL_PII]',
  },
  {
    category: 'CN_PHONE_OR_ID',
    pii: true,
    pattern: /\b(?:1[3-9]\d{9}|[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])\b/g,
    replace: () => '[REDACTED:CN_PHONE_OR_ID]',
  },
];

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

/**
 * Scans and optionally redacts secrets & PII across outbound LLM prompts,
 * outbound webhooks, verification output, and traces.
 */
export function scanAndRedactText(
  input: string,
  policy: DlpPolicy = DEFAULT_DLP_POLICY,
  opts: { isLoopbackTarget?: boolean; forceRedact?: boolean } = {}
): DlpScanResult {
  const source = String(input || '');
  if (!source) {
    return { text: source, redacted: false, blocked: false, totalMatches: 0, hits: [] };
  }

  let current = source;
  const hitCounts = new Map<string, number>();

  for (const rule of DLP_RULES) {
    if (rule.pii && !policy.redactPii) continue;
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    let count = 0;
    const replaced = current.replace(re, (...args) => {
      count += 1;
      const match = String(args[0] || '');
      const groups = args.slice(1, -2).map((g) => String(g ?? ''));
      return rule.replace(match, ...groups);
    });
    if (count > 0) {
      hitCounts.set(rule.category, (hitCounts.get(rule.category) || 0) + count);
      if (opts.forceRedact || policy.mode === 'redact') {
        current = replaced;
      }
    }
  }

  const hits: DlpRuleHit[] = Array.from(hitCounts.entries()).map(([category, count]) => ({ category, count }));
  const totalMatches = hits.reduce((a, h) => a + h.count, 0);
  if (totalMatches === 0) {
    return { text: source, redacted: false, blocked: false, totalMatches: 0, hits: [] };
  }

  const shouldBlock = !opts.forceRedact && policy.mode === 'block' && !(opts.isLoopbackTarget && policy.skipLoopbackLlm);
  if (shouldBlock) {
    return { text: source, redacted: false, blocked: true, totalMatches, hits };
  }

  const appliedRedact = opts.forceRedact || policy.mode === 'redact';
  return {
    text: appliedRedact ? current : source,
    redacted: appliedRedact,
    blocked: false,
    totalMatches,
    hits,
  };
}

/**
 * Recursively redacts string fields inside an object/array payload (e.g. Outbound Webhooks).
 */
export function redactObjectDeep<T>(
  value: T,
  policy: DlpPolicy = DEFAULT_DLP_POLICY
): { value: T; totalMatches: number; hits: DlpRuleHit[] } {
  const agg = new Map<string, number>();

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const res = scanAndRedactText(node, policy, { forceRedact: policy.mode !== 'audit_only' });
      for (const h of res.hits) agg.set(h.category, (agg.get(h.category) || 0) + h.count);
      return res.text;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };

  const cleaned = walk(value) as T;
  const hits = Array.from(agg.entries()).map(([category, count]) => ({ category, count }));
  const totalMatches = hits.reduce((a, h) => a + h.count, 0);
  return { value: cleaned, totalMatches, hits };
}
