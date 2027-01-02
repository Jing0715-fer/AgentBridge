import * as vscode from 'vscode';

interface ApprovalItem {
  id: string;
  title: string;
  kind: string;
  status: string;
  targetPath: string;
  proposedContent: string;
}

interface WorkerNodeItem {
  id: string;
  name: string;
  status: string;
  trustTier?: string;
  tags: string[];
}

function getHubConfig(): { hubUrl: string; headers: Record<string, string> } {
  const cfg = vscode.workspace.getConfiguration('agentbridge');
  const hubUrl = cfg.get<string>('hubUrl', 'http://127.0.0.1:3880').replace(/\/+$/, '');
  const apiKey = cfg.get<string>('apiKey', '');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return { hubUrl, headers };
}

/**
 * M49: Virtual document provider for side-by-side inline diff preview of pending write proposals.
 */
class AgentBridgeDiffProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();

  setContent(key: string, text: string): void {
    this.contents.set(key, text);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.path) ?? '';
  }
}

class ApprovalsTreeProvider implements vscode.TreeDataProvider<ApprovalItem> {
  private readonly emitter = new vscode.EventEmitter<ApprovalItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private lastCount = 0;

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getLastCount(): number {
    return this.lastCount;
  }

  getTreeItem(element: ApprovalItem): vscode.TreeItem {
    const item = new vscode.TreeItem(element.title, vscode.TreeItemCollapsibleState.None);
    item.description = `${element.kind} · ${element.status}`;
    item.contextValue = 'agentbridgeApproval';
    item.command = {
      command: 'agentbridge.previewPendingDiff',
      title: 'Preview Diff',
      arguments: [element],
    };
    return item;
  }

  async getChildren(): Promise<ApprovalItem[]> {
    const { hubUrl, headers } = getHubConfig();
    try {
      const resp = await fetch(`${hubUrl}/api/writes?status=pending`, { headers });
      if (!resp.ok) return [];
      const data = (await resp.json()) as {
        proposals?: Array<{
          id: string;
          targetPath?: string;
          kind?: string;
          status?: string;
          content?: string;
        }>;
      };
      const items = (data.proposals || []).map((p) => ({
        id: p.id,
        title: p.targetPath || p.id,
        kind: p.kind || 'write',
        status: p.status || 'pending',
        targetPath: p.targetPath || '',
        proposedContent: p.content || '',
      }));
      this.lastCount = items.length;
      return items;
    } catch {
      return [];
    }
  }
}

class WorkersTreeProvider implements vscode.TreeDataProvider<WorkerNodeItem> {
  private readonly emitter = new vscode.EventEmitter<WorkerNodeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: WorkerNodeItem): vscode.TreeItem {
    const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.None);
    const tier = element.trustTier ? ` (${element.trustTier})` : '';
    item.description = `${element.status}${tier}${element.tags.length > 0 ? ` [${element.tags.join(',')}]` : ''}`;
    return item;
  }

  async getChildren(): Promise<WorkerNodeItem[]> {
    const { hubUrl, headers } = getHubConfig();
    try {
      const resp = await fetch(`${hubUrl}/api/workers`, { headers });
      if (!resp.ok) return [];
      const data = (await resp.json()) as { workers?: WorkerNodeItem[] };
      return data.workers || [];
    } catch {
      return [];
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const approvalsProvider = new ApprovalsTreeProvider();
  const workersProvider = new WorkersTreeProvider();
  const diffProvider = new AgentBridgeDiffProvider();
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = 'agentbridge.refresh';
  statusBar.text = '$(shield) AgentBridge: ready';
  statusBar.show();

  const syncStatusBar = async () => {
    const { hubUrl, headers } = getHubConfig();
    try {
      const [hRes, wRes] = await Promise.all([
        fetch(`${hubUrl}/healthz`),
        fetch(`${hubUrl}/api/writes?status=pending`, { headers }),
      ]);
      if (!hRes.ok) {
        statusBar.text = '$(warning) AgentBridge: offline';
        return;
      }
      const data = wRes.ok ? ((await wRes.json()) as { proposals?: unknown[] }) : { proposals: [] };
      const count = (data.proposals || []).length;
      statusBar.text = `$(shield) AgentBridge: ${count} pending`;
    } catch {
      statusBar.text = '$(warning) AgentBridge: offline';
    }
  };

  context.subscriptions.push(
    statusBar,
    vscode.workspace.registerTextDocumentContentProvider('agentbridge-diff', diffProvider),
    vscode.window.registerTreeDataProvider('agentbridgeApprovals', approvalsProvider),
    vscode.window.registerTreeDataProvider('agentbridgeWorkers', workersProvider),
    vscode.commands.registerCommand('agentbridge.refresh', async () => {
      approvalsProvider.refresh();
      workersProvider.refresh();
      await syncStatusBar();
    }),
    vscode.commands.registerCommand('agentbridge.previewPendingDiff', async (item?: unknown) => {
      const target = item as ApprovalItem | undefined;
      if (!target?.id) return;
      const virtualKey = `/${target.id}-proposed`;
      diffProvider.setContent(virtualKey, target.proposedContent || `// Proposal ${target.id}\n`);
      const proposedUri = vscode.Uri.parse(`agentbridge-diff:${virtualKey}`);
      const originalUri = target.targetPath
        ? vscode.Uri.file(target.targetPath)
        : vscode.Uri.parse(`agentbridge-diff:/${target.id}-empty`);
      await vscode.commands.executeCommand(
        'vscode.diff',
        originalUri,
        proposedUri,
        `AgentBridge Proposal: ${target.title}`
      );
    }),
    vscode.commands.registerCommand('agentbridge.approveWrite', async (item?: unknown) => {
      const target = item as ApprovalItem | undefined;
      if (!target?.id) return;
      const { hubUrl, headers } = getHubConfig();
      const resp = await fetch(`${hubUrl}/api/writes/${encodeURIComponent(target.id)}/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      if (resp.ok) {
        await vscode.window.showInformationMessage(`Approved proposal ${target.id}`);
        approvalsProvider.refresh();
        await syncStatusBar();
      } else {
        await vscode.window.showErrorMessage(`Failed to approve ${target.id}: HTTP ${resp.status}`);
      }
    }),
    vscode.commands.registerCommand('agentbridge.rejectWrite', async (item?: unknown) => {
      const target = item as ApprovalItem | undefined;
      if (!target?.id) return;
      const { hubUrl, headers } = getHubConfig();
      const resp = await fetch(`${hubUrl}/api/writes/${encodeURIComponent(target.id)}/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'Rejected from VS Code' }),
      });
      if (resp.ok) {
        await vscode.window.showInformationMessage(`Rejected proposal ${target.id}`);
        approvalsProvider.refresh();
        await syncStatusBar();
      } else {
        await vscode.window.showErrorMessage(`Failed to reject ${target.id}: HTTP ${resp.status}`);
      }
    }),
    vscode.commands.registerCommand('agentbridge.triggerPreflight', async () => {
      const { hubUrl, headers } = getHubConfig();
      const resp = await fetch(`${hubUrl}/api/control-plane/delivery-queue/preflight`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      if (resp.ok) {
        await vscode.window.showInformationMessage('AgentBridge Merge-Train preflight completed.');
      } else {
        await vscode.window.showErrorMessage(`Merge-Train preflight failed: HTTP ${resp.status}`);
      }
    })
  );

  void syncStatusBar();
}

export function deactivate(): void {}
