import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startAgentBridgeServer, type AgentBridgeInstance } from '../../src/server/app.js';

export interface IsolatedTestHub {
  url: string;
  port: number;
  token: string;
  dataDir: string;
  workspaceDir: string;
  instance: AgentBridgeInstance;
  authHeaders: Record<string, string>;
  close: () => Promise<void>;
}

export async function createIsolatedTestHub(opts: {
  seedDataFn?: (dataDir: string, workspaceDir: string) => void;
  defaultWriteMode?: 'read_only' | 'approval_required' | 'auto_allow_workspace' | 'full_access';
} = {}): Promise<IsolatedTestHub> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-v3-test-'));
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  if (opts.seedDataFn) {
    opts.seedDataFn(dataDir, workspaceDir);
  }

  const token = 'test_master_token_1234567890abcdef';
  const srv = await startAgentBridgeServer({
    dataDir,
    defaultWorkspace: workspaceDir,
    host: '127.0.0.1',
    port: 0,
    authToken: token,
    geminiEnabled: false,
    geminiAutoStart: false,
    startWatchdogs: false,
  });

  if (opts.defaultWriteMode) {
    const cfg = srv.instance.ctx.store.getConfig();
    cfg.writePolicy.mode = opts.defaultWriteMode;
    srv.instance.ctx.store.saveConfig(cfg);
  }

  return {
    url: srv.url,
    port: srv.port,
    token,
    dataDir,
    workspaceDir,
    instance: srv.instance,
    authHeaders: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    close: async () => {
      await srv.close();
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}
