import { useState } from 'react';
import { apiFetch } from '@web/api/client';
import { formatBytes, formatTimeShort } from '@web/utils/markdown';

export interface OutboundWebhookItem {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
}

export interface OutboundDeliveryItem {
  deliveryId: string;
  event: string;
  url: string;
  ok: boolean;
  statusCode: number | null;
  dryRun: boolean;
  error?: string;
  replayedFrom: string | null;
  createdAt: string;
}

export interface DbHealthItem {
  dbSizeBytes: number;
  walSizeBytes: number;
  walRatio: number;
  backupCount: number;
  latestBackup: { filename: string; sizeBytes: number; sha256: string; createdAt: string } | null;
}

export function OpsGovernancePanel({
  dbHealth,
  webhooks,
  deliveries,
  onRefresh,
}: {
  dbHealth: DbHealthItem | null;
  webhooks: OutboundWebhookItem[];
  deliveries: OutboundDeliveryItem[];
  onRefresh: () => Promise<void>;
}) {
  const [newWhUrl, setNewWhUrl] = useState('');
  const [whStatus, setWhStatus] = useState('');
  const [opsStatus, setOpsStatus] = useState('');
  const [busy, setBusy] = useState(false);

  const handleAddWebhook = async () => {
    const url = newWhUrl.trim();
    if (!url) return;
    try {
      await apiFetch('/api/control-plane/outbound-webhooks', {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      setNewWhUrl('');
      setWhStatus('已添加出站 Webhook 订阅');
      await onRefresh();
    } catch (err) {
      setWhStatus(err instanceof Error ? err.message : '添加失败');
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    try {
      await apiFetch(`/api/control-plane/outbound-webhooks/${id}`, { method: 'DELETE' });
      setWhStatus('已删除订阅');
      await onRefresh();
    } catch {}
  };

  const handleDryRunWebhooks = async () => {
    try {
      const res = await apiFetch<{ receipts: Array<{ ok: boolean }> }>('/api/control-plane/outbound-webhooks/test', {
        method: 'POST',
        body: JSON.stringify({ event: 'delivery.merged', dryRun: true }),
      });
      setWhStatus(`演练完成：已签名 ${res.receipts.length} 条回执 (dry-run)`);
      await onRefresh();
    } catch (err) {
      setWhStatus(err instanceof Error ? err.message : '演练失败');
    }
  };

  const handleReplay = async (deliveryId: string) => {
    setBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; delivery: { statusCode: number | null; error?: string } }>(
        `/api/control-plane/outbound-webhooks/deliveries/${deliveryId}/replay`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      setWhStatus(res.ok ? `重放成功 (HTTP ${res.delivery.statusCode})` : `重放失败: ${res.delivery.error || 'error'}`);
      await onRefresh();
    } catch (err) {
      setWhStatus(err instanceof Error ? err.message : '重放失败');
    } finally {
      setBusy(false);
    }
  };

  const handleBackup = async () => {
    setBusy(true);
    try {
      const res = await apiFetch<{ backup: { filename: string; sha256: string } }>('/api/ops/backup', {
        method: 'POST',
        body: JSON.stringify({ label: 'ui' }),
      });
      setOpsStatus(`已创建热备份 ${res.backup.filename} (${res.backup.sha256.slice(0, 10)}…)`);
      await onRefresh();
    } catch (err) {
      setOpsStatus(err instanceof Error ? err.message : '备份失败');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyLatest = async () => {
    if (!dbHealth?.latestBackup) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; tableCount: number; integrityMessage: string }>(
        `/api/ops/backups/${encodeURIComponent(dbHealth.latestBackup.filename)}/verify`,
        { method: 'POST', body: '{}' }
      );
      setOpsStatus(res.ok ? `校验通过：SHA-256 一致 · integrity_check=ok (${res.tableCount} 表)` : `校验异常: ${res.integrityMessage}`);
    } catch (err) {
      setOpsStatus(err instanceof Error ? err.message : '校验失败');
    } finally {
      setBusy(false);
    }
  };

  const handleVacuum = async () => {
    setBusy(true);
    try {
      const res = await apiFetch<{ walSizeBytesBefore: number; walSizeBytesAfter: number; durationMs: number }>(
        '/api/ops/db/vacuum',
        { method: 'POST', body: '{}' }
      );
      setOpsStatus(`WAL 压缩完成 (${formatBytes(res.walSizeBytesBefore)} → ${formatBytes(res.walSizeBytesAfter)}, ${res.durationMs}ms)`);
      await onRefresh();
    } catch (err) {
      setOpsStatus(err instanceof Error ? err.message : '压缩失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* v4.0 SQLite WAL & Hot Backup Health */}
      {dbHealth && (
        <div className="card overflow-hidden">
          <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-ui font-semibold text-fg">SQLite 存储与热备份健康</span>
              <span className="chip tone-neutral font-mono tabular-nums">
                DB {formatBytes(dbHealth.dbSizeBytes)} · WAL {formatBytes(dbHealth.walSizeBytes)}
              </span>
              <span className="chip tone-neutral font-mono tabular-nums">快照 {dbHealth.backupCount}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {opsStatus && <span className="text-xs text-accent-text">{opsStatus}</span>}
              <button type="button" onClick={() => void handleVacuum()} disabled={busy} className="btn btn-secondary btn-xs">
                WAL 压缩
              </button>
              <button type="button" onClick={() => void handleBackup()} disabled={busy} className="btn btn-primary btn-xs">
                立即热备
              </button>
              <button
                type="button"
                onClick={() => void handleVerifyLatest()}
                disabled={busy || !dbHealth.latestBackup}
                className="btn btn-secondary btn-xs"
              >
                校验最新快照
              </button>
            </div>
          </div>
          <div className="px-4 py-2.5 text-xs text-fg-muted flex flex-wrap items-center justify-between gap-2">
            {dbHealth.latestBackup ? (
              <>
                <span className="font-mono truncate">
                  最新快照: {dbHealth.latestBackup.filename} ({formatBytes(dbHealth.latestBackup.sizeBytes)})
                </span>
                <span className="font-mono text-2xs text-fg-faint">
                  SHA-256: {dbHealth.latestBackup.sha256.slice(0, 16)}… · {formatTimeShort(dbHealth.latestBackup.createdAt)}
                </span>
              </>
            ) : (
              <span>尚未生成热备份快照，点击右侧「立即热备」创建带 SHA-256 校验和的快照。</span>
            )}
          </div>
        </div>
      )}

      {/* v3.8 + v4.0 Outbound Signed Webhook Bus & Delivery Audit Log */}
      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-ui font-semibold text-fg">出站 Webhook 治理总线与投递审计 (HMAC-SHA256)</span>
            <span className="chip tone-neutral font-mono tabular-nums">{webhooks.length}</span>
          </div>
          <div className="flex items-center gap-2">
            {whStatus && <span className="text-xs text-accent-text">{whStatus}</span>}
            <button
              type="button"
              onClick={() => void handleDryRunWebhooks()}
              disabled={webhooks.length === 0 || busy}
              className="btn btn-secondary btn-xs"
            >
              演练 (Dry-Run)
            </button>
          </div>
        </div>
        <div className="p-4 space-y-3">
          <div className="flex gap-2">
            <input
              value={newWhUrl}
              onChange={(e) => setNewWhUrl(e.target.value)}
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
              className="input flex-1 text-xs font-mono"
            />
            <button
              type="button"
              onClick={() => void handleAddWebhook()}
              disabled={!newWhUrl.trim()}
              className="btn btn-primary btn-sm shrink-0"
            >
              添加订阅
            </button>
          </div>
          {webhooks.length === 0 ? (
            <div className="text-xs text-fg-muted">
              暂无出站订阅（支持 blast_radius.blocked / budget.exceeded / delivery.merged / session.completed）
            </div>
          ) : (
            <div className="divide-y divide-line rounded-lg border border-line">
              {webhooks.map((w) => (
                <div key={w.id} className="px-3 py-2 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <div className="font-mono text-fg truncate">{w.url}</div>
                    <div className="text-2xs text-fg-faint mt-0.5">{w.events.join(' · ')}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteWebhook(w.id)}
                    className="btn btn-ghost btn-xs text-danger shrink-0"
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}

          {deliveries.length > 0 && (
            <div className="pt-2">
              <div className="text-xs font-medium text-fg-muted mb-1.5">最近投递回执（支持一键重放）</div>
              <div className="divide-y divide-line rounded-lg border border-line max-h-48 overflow-y-auto">
                {deliveries.slice(0, 12).map((d) => (
                  <div key={d.deliveryId} className="px-3 py-1.5 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0 flex items-center gap-2">
                      <span className={`chip font-mono text-2xs ${d.ok ? 'tone-success' : 'tone-danger'}`}>
                        {d.dryRun ? 'DRY' : d.ok ? `HTTP ${d.statusCode}` : d.error || 'FAIL'}
                      </span>
                      <span className="font-mono text-fg-2 shrink-0">{d.event}</span>
                      <span className="truncate text-fg-faint font-mono">{d.url}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-2xs font-mono text-fg-faint">{formatTimeShort(d.createdAt)}</span>
                      <button
                        type="button"
                        onClick={() => void handleReplay(d.deliveryId)}
                        disabled={busy}
                        className="btn btn-ghost btn-xs text-accent-text"
                      >
                        重放
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
