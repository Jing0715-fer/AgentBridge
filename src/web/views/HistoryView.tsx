import { useEffect, useState } from 'react';
import { Download, History, Search } from 'lucide-react';
import type { Message } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { formatTimeShort, renderSafeMarkdown } from '@web/utils/markdown';

export function HistoryView() {
  const sessions = useAppStore((s) => s.sessions);
  const agents = useAppStore((s) => s.agents);
  const [q, setQ] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [senderId, setSenderId] = useState('');
  const [results, setResults] = useState<Message[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);

  const runSearch = async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (q.trim()) qs.set('q', q.trim());
      if (sessionId) qs.set('sessionId', sessionId);
      if (senderId) qs.set('senderId', senderId);
      const res = await apiFetch<{ totalMatched: number; messages: Message[] }>(
        `/api/history/search?${qs.toString()}`,
        { signal }
      );
      setTotal(res.totalMatched);
      setResults(res.messages);
    } catch {
      // ignore abort
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const ctrl = new AbortController();
    const t = setTimeout(() => void runSearch(ctrl.signal), 180);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q, sessionId, senderId]);

  const exportUrl = (format: 'markdown' | 'json') => {
    const qs = new URLSearchParams({ format });
    if (sessionId) qs.set('sessionId', sessionId);
    return `/api/history/export?${qs.toString()}`;
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-b border-line bg-surface/70 shrink-0">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <History className="w-4 h-4 text-accent-text" />
            <span>SQLite FTS5 全文历史检索与归档导出</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5 tabular-nums">共匹配 {total} 条历史记录</p>
        </div>
        <div className="flex items-center gap-2">
          <a href={exportUrl('markdown')} download className="btn btn-secondary btn-sm">
            <Download className="w-3.5 h-3.5" /> 导出 Markdown
          </a>
          <a href={exportUrl('json')} download className="btn btn-secondary btn-sm">
            <Download className="w-3.5 h-3.5" /> 导出 JSON
          </a>
        </div>
      </div>

      <div className="px-5 py-3 border-b border-line bg-surface/40 grid grid-cols-1 md:grid-cols-4 gap-2.5 shrink-0">
        <div className="md:col-span-2 relative">
          <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-fg-faint pointer-events-none" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索关键词（支持中文子串与英文 FTS5）..."
            className="input pl-8"
          />
        </div>
        <select value={sessionId} onChange={(e) => setSessionId(e.target.value)} className="select w-full">
          <option value="">全部会话</option>
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <select value={senderId} onChange={(e) => setSenderId(e.target.value)} className="select w-full">
          <option value="">全部发言者</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              @{a.handle}
            </option>
          ))}
        </select>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-3">
        {loading && results.length === 0 ? (
          <div className="py-12 text-center text-xs text-fg-muted">检索中...</div>
        ) : results.length === 0 ? (
          <div className="py-12 text-center text-xs text-fg-muted">未检索到匹配消息</div>
        ) : (
          <div className="max-w-4xl mx-auto space-y-3">
            {results.map((m) => (
              <div key={m.id} className="card p-4">
                <div className="flex items-center justify-between text-xs text-fg-faint mb-2">
                  <span className="font-mono font-semibold text-accent-text">@{m.senderId}</span>
                  <span className="font-mono tabular-nums">
                    {m.createdAt.slice(0, 10)} {formatTimeShort(m.createdAt)}
                  </span>
                </div>
                <div className="md-prose" dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(m.content) }} />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
