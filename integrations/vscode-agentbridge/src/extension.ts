/**
 * Minimal VS Code / Cursor sidebar extension skeleton for AgentBridge v4.7.
 * Connects to Hub /api/approvals/pending and allows one-click approve/reject.
 */
export interface PendingWriteItem {
  id: string;
  targetPath: string;
  reason?: string;
  requestedBy: string;
}

export async function fetchPendingApprovals(hubUrl: string, apiKey: string): Promise<PendingWriteItem[]> {
  const res = await fetch(`${hubUrl.replace(/\/+$/, '')}/api/approvals/pending`, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  });
  if (!res.ok) throw new Error(`AgentBridge Hub HTTP ${res.status}`);
  const data = (await res.json()) as { writes?: PendingWriteItem[] };
  return data.writes || [];
}

export async function actOnWriteProposal(
  hubUrl: string,
  apiKey: string,
  proposalId: string,
  action: 'approve' | 'reject'
): Promise<void> {
  const res = await fetch(
    `${hubUrl.replace(/\/+$/, '')}/api/writes/${encodeURIComponent(proposalId)}/${action}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ approver: 'vscode-extension' }),
    }
  );
  if (!res.ok) throw new Error(`AgentBridge ${action} failed: HTTP ${res.status}`);
}
