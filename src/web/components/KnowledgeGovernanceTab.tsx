import { useCallback, useEffect, useMemo, useState } from 'react';
import { Archive, BookOpen, Download, RefreshCw, Search, ShieldAlert, Sparkles, Trash2 } from 'lucide-react';
import type { LedgerEntry, PitfallEntry } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { formatTimeShort } from '@web/utils/markdown';

interface CompactionSummaryItem {
  id: string;
  sessionId: string;
  sessionTitle: string;
  messageCount: number;
  mode: string;
  originalChars: number;
  compactedChars: number;
  summaryMarkdown: string;
  createdAt: string;
}

const CATEGORIES = ['all', 'decision', 'architecture', 'convention', 'pitfall'] as const;

export function KnowledgeGovernanceTab({ mode }: { mode: 'governance' | 'compactions' }) {
  const pushToast = useAppStore((s) => s.pushToast);
  const askConfirm = useAppStore((s) => s.askConfirm);

  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [pitfalls, setPitfalls] = useState<PitfallEntry[]>([]);
  const [compactions, setCompactions] = useState<CompactionSummaryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>('all');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{
        ledger: LedgerEntry[];
        pitfalls: PitfallEntry[];
        compactions: CompactionSummaryItem[];
      }>('/api/knowledge/summary');
      setLedger(res.ledger || []);
      setPitfalls(res.pitfalls || []);
      setCompactions(res.compactions || []);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '加载知识库失败' });
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredLedger = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ledger.filter((e) => {
      if (category !== 'all' && e.category !== category) return false;
      if (!q) return true;
      return `${e.title} ${e.summary} ${e.tags.join(' ')}`.toLowerCase().includes(q);
    });
  }, [ledger, category, query]);

  const filteredPitfalls = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return pitfalls;
    return pitfalls.filter((p) => `${p.errorSignature} ${p.symptom} ${p.fixSummary} ${p.command}`.toLowerCase().includes(q));
  }, [pitfalls, query]);

  const deleteLedger = (entry: LedgerEntry) => {
    askConfirm({
      title: '删除决策账本条目',
      description: `确认永久删除「${entry.title}」？`,
      confirmLabel: '确认删除',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/ledger/${entry.id}`, { method: 'DELETE' });
        pushToast({ level: 'info', message: '已删除账本条目' });
        await load();
      },
    });
  };

  const deletePitfall = (p: PitfallEntry) => {
    askConfirm({
      title: '清理避坑记忆条目',
      description: `确认删除过时避坑记录「${p.errorSignature}」？`,
      confirmLabel: '确认清理',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/pitfalls/${p.id}`, { method: 'DELETE' });
        pushToast({ level: 'info', message: '已清理避坑记录' });
        await load();
      },
    });
  };

  const dedupeLedger = async () => {
    try {
      const res = await apiFetch<{ removedCount: number }>('/api/ledger/dedupe', { method: 'POST', body: '{}' });
      pushToast({
        level: res.removedCount > 0 ? 'success' : 'info',
        message: res.removedCount > 0 ? `已合并清理 ${res.removedCount} 条重复账本条目` : '未发现重复账本条目',
      });
      await load();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '去重失败' });
    }
  };

  const exportHandbook = () => {
    const md = [
      `# AgentBridge 工程知识与避坑手册`,
      `> 导出时间：${new Date().toISOString()} · 决策账本 ${filteredLedger.length} 条 · 避坑记忆 ${filteredPitfalls.length} 条`,
      '',
      '## 1. 跨会话决策账本',
      ...(filteredLedger.length
        ? filteredLedger.map((e) => `### [${e.category}] ${e.title}\n${e.summary}\n${e.tags.length ? `- Tags: ${e.tags.join(', ')}\n` : ''}`)
        : ['（暂无记录）']),
      '',
      '## 2. 仓库级避坑记忆',
      ...(filteredPitfalls.length
        ? filteredPitfalls.map((p) => `### ${p.errorSignature} (命中 ${p.hitCount} 次)\n- 命令：\`${p.command || 'n/a'}\`\n- 现象：${p.symptom}\n- 修复：${p.fixSummary}\n`)
        : ['（暂无记录）']),
    ].join('\n');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agentbridge-knowledge-handbook-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (mode === 'compactions') {
    return (
      <div data-testid="knowledge-compactions-panel" className="max-w-4xl mx-auto space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="section-label flex items-center gap-1.5">
            <Archive className="w-3.5 h-3.5 text-accent-text" /> 会话滚动压缩快照 ({compactions.length})
          </span>
          <button type="button" onClick={() => void load()} disabled={loading} className="btn btn-secondary btn-sm">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
          </button>
        </div>
        {compactions.length === 0 ? (
          <div className="py-14 text-center text-xs text-fg-muted">暂无会话上下文压缩快照（可在对话右侧 Context X-Ray 面板一键触发滚动压缩）</div>
        ) : (
          compactions.map((snap) => {
            const savedPct =
              snap.originalChars > 0
                ? Math.max(0, Math.round(((snap.originalChars - snap.compactedChars) / snap.originalChars) * 100))
                : 0;
            return (
              <div key={snap.id} className="card p-4 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-ui font-semibold text-fg truncate">{snap.sessionTitle}</span>
                    <span className="chip tone-accent font-mono">{snap.mode}</span>
                    <span className="chip tone-success font-mono tabular-nums">节省 {savedPct}%</span>
                  </div>
                  <span className="text-xs font-mono text-fg-faint tabular-nums">
                    {snap.messageCount} 条消息 · {snap.originalChars} → {snap.compactedChars} 字符 · {formatTimeShort(snap.createdAt)}
                  </span>
                </div>
                <pre className="rounded-lg border border-line bg-canvas p-3 text-xs text-fg-2 whitespace-pre-wrap max-h-56 overflow-y-auto font-sans">
                  {snap.summaryMarkdown}
                </pre>
              </div>
            );
          })
        )}
      </div>
    );
  }

  return (
    <div data-testid="knowledge-governance-panel" className="max-w-5xl mx-auto space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[220px]">
          <div className="relative flex-1 min-w-[180px] max-w-sm">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-fg-faint pointer-events-none" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="筛选账本标题、标签或避坑特征..." className="input pl-8 h-8 text-xs" />
          </div>
          <div className="inline-flex items-center gap-1 rounded-lg bg-elevated p-0.5">
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`rounded-md px-2.5 h-7 text-xs font-medium cursor-pointer transition-colors ${
                  category === cat ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
                }`}
              >
                {cat === 'all' ? '全部分类' : cat}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={() => void dedupeLedger()} className="btn btn-secondary btn-sm">
            <Sparkles className="w-3.5 h-3.5" /> 一键去重
          </button>
          <button type="button" onClick={exportHandbook} className="btn btn-secondary btn-sm">
            <Download className="w-3.5 h-3.5" /> 导出知识手册
          </button>
          <button type="button" onClick={() => void load()} disabled={loading} className="btn btn-secondary btn-sm">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Decision Ledger */}
      <section className="space-y-2.5">
        <div className="section-label flex items-center gap-1.5">
          <BookOpen className="w-3.5 h-3.5 text-accent-text" /> 跨会话决策账本 ({filteredLedger.length})
        </div>
        {filteredLedger.length === 0 ? (
          <div className="card p-6 text-center text-xs text-fg-muted">暂无匹配的决策账本条目</div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {filteredLedger.map((entry) => (
              <div key={entry.id} className="card p-3.5 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="chip tone-accent font-mono">{entry.category}</span>
                      <span className="text-ui font-semibold text-fg break-words">{entry.title}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => deleteLedger(entry)}
                    aria-label="删除账本条目"
                    className="btn btn-ghost btn-icon-sm hover:text-danger shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="text-xs text-fg-2 leading-relaxed whitespace-pre-wrap">{entry.summary}</p>
                <div className="flex items-center justify-between gap-2 text-2xs text-fg-faint font-mono">
                  <span className="truncate">{entry.tags.map((t) => `#${t}`).join(' ') || '无标签'}</span>
                  <span className="shrink-0 tabular-nums">{formatTimeShort(entry.createdAt)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Repository Pitfall Memory */}
      <section className="space-y-2.5">
        <div className="section-label flex items-center gap-1.5">
          <ShieldAlert className="w-3.5 h-3.5 text-warning" /> 仓库级避坑记忆 ({filteredPitfalls.length})
        </div>
        {filteredPitfalls.length === 0 ? (
          <div className="card p-6 text-center text-xs text-fg-muted">暂无匹配的避坑记忆条目</div>
        ) : (
          <div className="space-y-2">
            {filteredPitfalls.map((p) => (
              <div key={p.id} className="card p-3.5 flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-xs font-semibold text-warning break-all">{p.errorSignature}</span>
                    <span className="chip tone-neutral font-mono tabular-nums">命中 {p.hitCount} 次</span>
                    {p.command && <code className="chip tone-neutral font-mono">{p.command}</code>}
                  </div>
                  <div className="text-xs text-fg-muted break-words">现象：{p.symptom}</div>
                  <div className="text-xs text-fg-2 break-words">修复：{p.fixSummary}</div>
                </div>
                <button
                  type="button"
                  onClick={() => deletePitfall(p)}
                  aria-label="清理避坑记录"
                  className="btn btn-ghost btn-icon-sm hover:text-danger shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
