import { useCallback, useEffect, useState } from 'react';
import { Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { ExternalMcpServer, ExternalMcpTransport } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export function SettingsMcpTab() {
  const pushToast = useAppStore((s) => s.pushToast);
  const [extServers, setExtServers] = useState<ExternalMcpServer[]>([]);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<ExternalMcpTransport>('stdio');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgsText, setMcpArgsText] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpReadOnly, setMcpReadOnly] = useState(true);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [toolCallOut, setToolCallOut] = useState<{ serverId: string; toolName: string; text: string } | null>(null);

  const loadExternalMcp = useCallback(async () => {
    try {
      const res = await apiFetch<{ servers: ExternalMcpServer[] }>('/api/mcp/external');
      setExtServers(res.servers || []);
    } catch {}
  }, []);

  useEffect(() => {
    void loadExternalMcp();
  }, [loadExternalMcp]);

  return (
    <div className="space-y-3.5">
      <div className="card p-4 space-y-3">
        <div>
          <div className="text-ui font-semibold text-fg">注册外部 MCP Server（探活与只读桥）</div>
          <div className="text-xs text-fg-muted">
            支持 stdio 或 Streamable HTTP，默认启用只读护栏，可供工作台探活及模型池端点桥接调用
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <input
            value={mcpName}
            onChange={(e) => setMcpName(e.target.value)}
            placeholder="服务名称（如 Local Docs MCP）"
            className="input text-xs"
          />
          <select
            value={mcpTransport}
            onChange={(e) => setMcpTransport(e.target.value as ExternalMcpTransport)}
            className="select w-full"
          >
            <option value="stdio">stdio（本地子进程）</option>
            <option value="streamable_http">streamable_http（远程/本机 HTTP）</option>
          </select>
        </div>
        {mcpTransport === 'stdio' ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <input
              value={mcpCommand}
              onChange={(e) => setMcpCommand(e.target.value)}
              placeholder="可执行命令（如 node / npx / uvx）"
              className="input font-mono text-xs"
            />
            <input
              value={mcpArgsText}
              onChange={(e) => setMcpArgsText(e.target.value)}
              placeholder="参数（空格分隔，如 mcp-server.mjs --profile read_only）"
              className="input font-mono text-xs"
            />
          </div>
        ) : (
          <input
            value={mcpUrl}
            onChange={(e) => setMcpUrl(e.target.value)}
            placeholder="http://127.0.0.1:8787/mcp"
            className="input font-mono text-xs"
          />
        )}
        <div className="flex items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-xs text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={mcpReadOnly}
              onChange={(e) => setMcpReadOnly(e.target.checked)}
              className="rounded accent-[var(--accent)]"
            />
            <span>强制只读安全护栏（拦截 delete / write / exec / push 类工具）</span>
          </label>
          <button
            type="button"
            onClick={async () => {
              if (!mcpName.trim()) {
                pushToast({ level: 'warn', message: '请填写外部 MCP 名称' });
                return;
              }
              try {
                await apiFetch('/api/mcp/external', {
                  method: 'POST',
                  body: JSON.stringify({
                    name: mcpName.trim(),
                    transport: mcpTransport,
                    command: mcpCommand.trim(),
                    args: mcpArgsText
                      .split(/\s+/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                    url: mcpUrl.trim(),
                    readOnly: mcpReadOnly,
                  }),
                });
                setMcpName('');
                setMcpCommand('');
                setMcpArgsText('');
                setMcpUrl('');
                pushToast({ level: 'success', message: '已注册外部 MCP 服务器' });
                await loadExternalMcp();
              } catch (err) {
                pushToast({ level: 'error', message: err instanceof Error ? err.message : '注册失败' });
              }
            }}
            className="btn btn-primary btn-sm shrink-0"
          >
            <Plus className="w-3.5 h-3.5" /> 添加
          </button>
        </div>
      </div>

      {extServers.length === 0 ? (
        <div className="card p-6 text-center text-xs text-fg-muted">暂未注册外部 MCP Server</div>
      ) : (
        <div className="space-y-2.5">
          {extServers.map((srv) => (
            <div key={srv.id} className="card p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-ui font-semibold text-fg truncate">{srv.name}</span>
                    <span className="chip tone-neutral font-mono">{srv.transport}</span>
                    <span
                      className={`chip ${
                        srv.lastStatus === 'online'
                          ? 'tone-success'
                          : srv.lastStatus === 'error'
                            ? 'tone-danger'
                            : 'tone-neutral'
                      }`}
                    >
                      {srv.lastStatus === 'online'
                        ? `在线 · ${srv.cachedTools.length} 工具`
                        : srv.lastStatus === 'error'
                          ? '异常'
                          : '未探测'}
                    </span>
                    {srv.readOnly && <span className="chip tone-info">只读</span>}
                  </div>
                  <div className="text-2xs font-mono text-fg-faint truncate mt-0.5">
                    {srv.transport === 'stdio' ? `${srv.command} ${srv.args.join(' ')}` : srv.url}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={probingId === srv.id}
                    onClick={async () => {
                      setProbingId(srv.id);
                      try {
                        await apiFetch(`/api/mcp/external/${srv.id}/probe`, { method: 'POST' });
                        pushToast({ level: 'success', message: `已完成「${srv.name}」探活` });
                        await loadExternalMcp();
                      } catch (err) {
                        pushToast({ level: 'error', message: err instanceof Error ? err.message : '探活失败' });
                        await loadExternalMcp();
                      } finally {
                        setProbingId(null);
                      }
                    }}
                    className="btn btn-secondary btn-sm"
                  >
                    <RefreshCw className={`w-3 h-3 ${probingId === srv.id ? 'animate-spin' : ''}`} /> 探活
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/api/mcp/external/${srv.id}`, { method: 'DELETE' });
                      await loadExternalMcp();
                    }}
                    aria-label="删除外部 MCP"
                    className="btn btn-ghost btn-icon-sm text-fg-faint hover:text-danger"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              {srv.lastError && <div className="text-xs text-danger break-words">{srv.lastError}</div>}
              {srv.cachedTools.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {srv.cachedTools.slice(0, 12).map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      title={t.description || t.name}
                      onClick={async () => {
                        try {
                          const res = await apiFetch<{ text: string }>(`/api/mcp/external/${srv.id}/call`, {
                            method: 'POST',
                            body: JSON.stringify({ toolName: t.name, arguments: {} }),
                          });
                          setToolCallOut({ serverId: srv.id, toolName: t.name, text: res.text });
                          pushToast({ level: 'success', message: `调用 ${t.name} 成功` });
                        } catch (err) {
                          pushToast({
                            level: 'error',
                            message: err instanceof Error ? err.message : '工具调用失败',
                          });
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-2 h-6 text-2xs font-mono text-fg-2 hover:border-accent/50 cursor-pointer"
                    >
                      <Play className="w-2.5 h-2.5 text-accent-text" /> {t.name}
                    </button>
                  ))}
                </div>
              )}
              {toolCallOut && toolCallOut.serverId === srv.id && (
                <pre className="max-h-32 overflow-y-auto rounded-lg border border-line bg-canvas p-2 font-mono text-2xs text-fg-2">
                  {`[${toolCallOut.toolName}]\n${toolCallOut.text.slice(0, 1500)}`}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
