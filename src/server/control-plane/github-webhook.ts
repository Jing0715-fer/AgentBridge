import crypto from 'node:crypto';
import type { InboundControlPlaneEvent } from './trigger-engine.js';
import { formatPrFeedbackPrompt } from '../git/pr-bridge.js';

export function verifyGitHubWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
  const a = Buffer.from(signatureHeader, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface ParsedGitHubWebhook {
  kind: 'review_comment' | 'ci_failure' | 'issue_labeled' | 'ignored';
  deliveryId: string;
  branchName?: string;
  commitHash?: string;
  repoFullName?: string;
  prNumber?: number;
  feedbackPrompt?: string;
  controlPlaneEvent?: InboundControlPlaneEvent;
  issue?: {
    number: number;
    title: string;
    body: string;
    url: string;
    labels: string[];
    matchedLabel: string;
  };
  reason?: string;
}

interface GitHubWebhookPayload {
  action?: string;
  repository?: { full_name?: string };
  pull_request?: { number?: number; head?: { ref?: string; sha?: string } };
  comment?: { path?: string; line?: number; body?: string; user?: { login?: string } };
  check_run?: {
    conclusion?: string;
    name?: string;
    head_sha?: string;
    check_suite?: { head_branch?: string };
    output?: { summary?: string; title?: string; text?: string };
  };
  workflow_run?: { conclusion?: string; name?: string; head_branch?: string; head_sha?: string; html_url?: string };
  label?: { name?: string };
  issue?: {
    number?: number;
    title?: string;
    body?: string;
    html_url?: string;
    user?: { login?: string };
    labels?: Array<{ name?: string }>;
  };
}

export function parseGitHubWebhookPayload(
  eventType: string,
  deliveryId: string,
  payload: GitHubWebhookPayload
): ParsedGitHubWebhook {
  const repoFullName = String(payload?.repository?.full_name || '');

  if (eventType === 'ping') {
    return { kind: 'ignored', deliveryId, repoFullName, reason: 'GitHub webhook ping acknowledged' };
  }

  if (eventType === 'pull_request_review_comment' && payload?.action === 'created') {
    const prNumber = Number(payload?.pull_request?.number || 0);
    const branchName = String(payload?.pull_request?.head?.ref || '');
    const commitHash = String(payload?.pull_request?.head?.sha || '');
    const comment = {
      path: String(payload?.comment?.path || 'unknown'),
      line: typeof payload?.comment?.line === 'number' ? payload.comment.line : undefined,
      body: String(payload?.comment?.body || '').trim(),
      author: String(payload?.comment?.user?.login || 'reviewer'),
    };
    if (!comment.body) {
      return { kind: 'ignored', deliveryId, repoFullName, reason: 'Empty review comment body' };
    }
    const feedbackPrompt = formatPrFeedbackPrompt({
      prNumber: prNumber || 1,
      source: 'review_comment',
      author: comment.author,
      comments: [{ path: comment.path, line: comment.line, body: comment.body }],
    });
    return {
      kind: 'review_comment',
      deliveryId,
      branchName,
      commitHash,
      repoFullName,
      prNumber,
      feedbackPrompt,
    };
  }

  if (eventType === 'check_run' && payload?.action === 'completed') {
    const conclusion = String(payload?.check_run?.conclusion || '');
    if (conclusion !== 'failure' && conclusion !== 'timed_out') {
      return { kind: 'ignored', deliveryId, repoFullName, reason: `check_run conclusion=${conclusion} ignored` };
    }
    const checkName = String(payload?.check_run?.name || 'CI check');
    const branchName = String(payload?.check_run?.check_suite?.head_branch || '');
    const commitHash = String(payload?.check_run?.head_sha || '');
    const summary = String(payload?.check_run?.output?.summary || payload?.check_run?.output?.title || `${checkName} failed`);
    const errorOutput = String(payload?.check_run?.output?.text || summary).slice(0, 4000);
    return {
      kind: 'ci_failure',
      deliveryId,
      branchName,
      commitHash,
      repoFullName,
      controlPlaneEvent: {
        kind: 'webhook',
        eventName: `check_run:${checkName}`,
        branchName,
        commitHash,
        summary: `GitHub CI 失败: ${checkName} (${conclusion})`,
        errorOutput,
        dedupeKey: `gh_check_${deliveryId || `${commitHash}_${checkName}`}`,
        payload: { repoFullName, checkName, conclusion },
      },
    };
  }

  if (eventType === 'workflow_run' && payload?.action === 'completed') {
    const conclusion = String(payload?.workflow_run?.conclusion || '');
    if (conclusion !== 'failure' && conclusion !== 'timed_out') {
      return { kind: 'ignored', deliveryId, repoFullName, reason: `workflow_run conclusion=${conclusion} ignored` };
    }
    const wfName = String(payload?.workflow_run?.name || 'Workflow');
    const branchName = String(payload?.workflow_run?.head_branch || '');
    const commitHash = String(payload?.workflow_run?.head_sha || '');
    const htmlUrl = String(payload?.workflow_run?.html_url || '');
    return {
      kind: 'ci_failure',
      deliveryId,
      branchName,
      commitHash,
      repoFullName,
      controlPlaneEvent: {
        kind: 'webhook',
        eventName: `workflow_run:${wfName}`,
        branchName,
        commitHash,
        summary: `GitHub Workflow 失败: ${wfName} (${conclusion})`,
        errorOutput: htmlUrl ? `Workflow run failed: ${htmlUrl}` : `Workflow ${wfName} failed`,
        dedupeKey: `gh_wf_${deliveryId || `${commitHash}_${wfName}`}`,
        payload: { repoFullName, wfName, conclusion, htmlUrl },
      },
    };
  }

  if (eventType === 'issues' && payload?.action === 'labeled') {
    const targetLabel = (process.env.AGENT_BRIDGE_AUTOPILOT_LABEL || 'agentbridge').trim().toLowerCase();
    const addedLabel = String(payload?.label?.name || '').trim();
    const allLabels: string[] = Array.isArray(payload?.issue?.labels)
      ? payload.issue.labels.map((l) => String(l?.name || '').trim()).filter(Boolean)
      : [];
    const matched = addedLabel.toLowerCase() === targetLabel || allLabels.some((l) => l.toLowerCase() === targetLabel);
    if (!matched) {
      return { kind: 'ignored', deliveryId, repoFullName, reason: `Issue label "${addedLabel}" did not match "${targetLabel}"` };
    }
    const num = Number(payload?.issue?.number || 0);
    const title = String(payload?.issue?.title || '').trim();
    if (!num || !title) {
      return { kind: 'ignored', deliveryId, repoFullName, reason: 'Issue payload missing number or title' };
    }
    return {
      kind: 'issue_labeled',
      deliveryId,
      repoFullName,
      issue: {
        number: num,
        title,
        body: String(payload?.issue?.body || '').trim().slice(0, 6000),
        url: String(payload?.issue?.html_url || ''),
        labels: allLabels,
        matchedLabel: addedLabel || targetLabel,
      },
    };
  }

  return { kind: 'ignored', deliveryId, repoFullName, reason: `Unsupported event ${eventType}:${String(payload?.action || '')}` };
}
