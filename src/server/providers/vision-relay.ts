import fs from 'node:fs';
import path from 'node:path';
import type { HubConfig, Message } from '../../shared/schemas.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { recordTurnTelemetry } from '../telemetry/metrics-budget.js';
import type { ModelPoolRouter } from './pool-router.js';
import type { ProviderRegistry } from './registry.js';
import type { ResolvedTurnAttachment } from './types.js';

const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const VISION_RELAY_PROMPT = [
  '你是 AgentBridge 视觉中继分析器（Vision Relay）。',
  '请精准提炼这张截图中的工程关键信息，供下游非视觉代码模型直接排错：',
  '1. 页面/终端状态概要（1-2 句）；',
  '2. 完整抄录截图中的报错信息、堆栈、HTTP 状态码、关键命令行或 UI 异常文本（OCR）；',
  '3. 关键界面元素位置与可疑根因线索。',
  '要求客观简练，严禁编造截图中未出现的内容，总长度控制在 600 字以内。',
].join('\n');

export interface PreparedAttachmentsResult {
  attachments: ResolvedTurnAttachment[];
  localFilePaths: string[];
  promptAppendix: string;
  relayUsed: boolean;
  cacheHits: number;
}

export function extractAttachmentIdsFromMessage(msg: Message): string[] {
  const raw = msg.payload?.attachments;
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      ids.push(item.trim());
    } else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      const id = String((item as { id: string }).id).trim();
      if (id) ids.push(id);
    }
  }
  return Array.from(new Set(ids));
}

function materializeAttachmentToCache(
  dataDir: string,
  attId: string,
  mimeType: string,
  buf: Buffer
): string {
  const cacheDir = path.join(dataDir, 'attachment-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const ext = MIME_EXT[mimeType] || '.png';
  const safeId = attId.replace(/[^a-zA-Z0-9_-]/g, '');
  const fullPath = path.join(cacheDir, `${safeId}${ext}`);
  if (!fs.existsSync(fullPath)) {
    fs.writeFileSync(fullPath, buf);
  }
  return fullPath;
}

/**
 * Prepares message attachments for a target provider:
 * 1. Native Vision endpoints receive standard `dataUrl` (`image_url`).
 * 2. Local-file providers (`gemini-web`, CLIs) receive materialized cache file paths.
 * 3. Non-vision providers automatically trigger Vision Relay (cached by SHA-256) using
 *    the best healthy `vision`-tagged pool endpoint, gracefully degrading if none exists.
 */
export async function prepareAttachmentsForProvider(opts: {
  store: AgentBridgeStore;
  providers: ProviderRegistry;
  modelPool?: ModelPoolRouter;
  sse?: SseBroker;
  config: HubConfig;
  targetProviderId: string;
  msg: Message;
  cwd: string;
  signal?: AbortSignal;
}): Promise<PreparedAttachmentsResult> {
  const ids = extractAttachmentIdsFromMessage(opts.msg);
  if (ids.length === 0) {
    return { attachments: [], localFilePaths: [], promptAppendix: '', relayUsed: false, cacheHits: 0 };
  }

  const stored = opts.store.attachments.listByIds(ids);
  if (stored.length === 0) {
    return { attachments: [], localFilePaths: [], promptAppendix: '', relayUsed: false, cacheHits: 0 };
  }

  const targetProvider = opts.providers.get(opts.targetProviderId);
  const targetIsNativeVision =
    Boolean(targetProvider?.capabilities.vision) || opts.targetProviderId === 'gemini-web';

  const resolved: ResolvedTurnAttachment[] = [];
  const localFilePaths: string[] = [];
  const notes: string[] = [];
  let relayUsed = false;
  let cacheHits = 0;

  for (const att of stored) {
    const buf = opts.store.blobs.readBufferBlob(att.blobId);
    if (!buf) continue;
    const localFilePath = materializeAttachmentToCache(opts.store.dataDir, att.id, att.mimeType, buf);
    localFilePaths.push(localFilePath);
    const dataUrl = `data:${att.mimeType};base64,${buf.toString('base64')}`;

    const entry: ResolvedTurnAttachment = {
      id: att.id,
      fileName: att.fileName,
      mimeType: att.mimeType,
      sizeBytes: att.sizeBytes,
      sha256: att.sha256,
      localFilePath,
      dataUrl: targetIsNativeVision ? dataUrl : undefined,
      visionCaption: att.visionCaption,
      visionModel: att.visionModel,
    };

    if (targetIsNativeVision) {
      resolved.push(entry);
      continue;
    }

    // Non-vision target: check SHA-256 cache first
    const cached = opts.store.attachments.findVisionCaptionBySha256(att.sha256);
    if (cached) {
      cacheHits += 1;
      relayUsed = true;
      entry.visionCaption = cached.caption;
      entry.visionModel = cached.model;
      notes.push(
        `[视觉中继解析（缓存命中）· ${att.fileName} via ${cached.model || 'vision-pool'}]\n${cached.caption}`
      );
      resolved.push(entry);
      continue;
    }

    // Call best healthy vision-tagged endpoint in Model Pool
    const visionRoute = opts.modelPool?.resolveEndpoint({
      requiredCapabilities: ['vision'],
      excludeProviderIds: [opts.targetProviderId],
    });
    const visionProvider = visionRoute?.providerId ? opts.providers.get(visionRoute.providerId) : null;

    if (visionRoute?.providerId && visionProvider) {
      try {
        const res = await visionProvider.runTurn({
          prompt: VISION_RELAY_PROMPT,
          cwd: opts.cwd,
          config: opts.config,
          permissionTier: 'read_only',
          model: visionRoute.model || undefined,
          timeoutMs: 45_000,
          signal: opts.signal,
          attachments: [{ ...entry, dataUrl }],
        });

        recordTurnTelemetry(opts.store, {
          sessionId: opts.msg.sessionId,
          messageId: opts.msg.id,
          agentId: 'vision-relay',
          providerId: visionRoute.providerId,
          model: res.model || visionRoute.model || '',
          debatePreset: 'vision_relay',
          ok: res.ok,
          durationMs: res.durationMs,
          promptChars: VISION_RELAY_PROMPT.length,
          replyChars: res.text.length,
          contextMode: 'empty',
          contextChars: 0,
          estimatedFullChars: 0,
          nativeInputTokens: res.inputTokens ?? null,
          nativeOutputTokens: res.outputTokens ?? null,
          errorCode: res.ok ? null : res.error || 'vision_relay_failed',
        });

        if (res.ok && res.text.trim()) {
          const caption = res.text.trim().slice(0, 2000);
          const modelLabel = res.model || visionRoute.model || visionRoute.providerId;
          opts.store.attachments.saveVisionCaptionBySha256(att.sha256, caption, modelLabel);
          entry.visionCaption = caption;
          entry.visionModel = modelLabel;
          relayUsed = true;
          notes.push(`[视觉中继解析 · ${att.fileName} via ${modelLabel}]\n${caption}`);
          if (opts.sse) {
            const tr = opts.store.addTrace({
              level: 'info',
              sessionId: opts.msg.sessionId,
              messageId: opts.msg.id,
              senderId: 'vision-relay',
              targetId: opts.targetProviderId,
              summary: `视觉中继已解析 ${att.fileName} (${modelLabel}) 并按 SHA-256 落库缓存`,
            });
            opts.sse.broadcast('trace', tr);
          }
          resolved.push(entry);
          continue;
        }
      } catch {
        // Gracefully degrade below without blocking primary turn
      }
    }

    const kb = (att.sizeBytes / 1024).toFixed(1);
    notes.push(
      `[附件图片 · ${att.fileName} (${att.mimeType}, ${kb} KB) · 本地路径: ${localFilePath}；当前未配置可用 vision 端点，请结合文字描述或直接读取路径]`
    );
    resolved.push(entry);
  }

  return {
    attachments: resolved,
    localFilePaths,
    promptAppendix: notes.length > 0 ? `\n\n【多模态附件上下文】\n${notes.join('\n\n')}` : '',
    relayUsed,
    cacheHits,
  };
}
