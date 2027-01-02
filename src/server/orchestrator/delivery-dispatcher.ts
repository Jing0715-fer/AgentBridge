import type { Delivery, Message, Session } from '../../shared/schemas.js';
import { buildAgentContextPack, formatContextTraceStats } from '../context/context-engine.js';
import { parseStructuredWriteBlocks } from '../policy/patch-engine.js';
import type { WriteService } from '../policy/write-service.js';
import type { ModelPoolRouter } from '../providers/pool-router.js';
import type { ProviderRegistry } from '../providers/registry.js';
import {
  isFailoverEligibleResult,
  ProviderResilienceManager,
} from '../providers/resilience.js';
import { prepareAttachmentsForProvider } from '../providers/vision-relay.js';
import type { ActiveTurnRegistry } from '../runners/process-runner.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import { safeWebhookPost } from '../security/ssrf.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { recordTurnTelemetry } from '../telemetry/metrics-budget.js';
import { recordSessionSpan } from '../telemetry/otlp-exporter.js';
import { nowIso, uid } from '../utils/ids.js';
import { deriveQuickTitle, extractAiTitle } from './directive-parser.js';

export interface DispatcherCallbacks {
  buildSystemPrompt: (sess: Session | null) => string;
  createAndRouteMessage: (input: {
    id?: string;
    channelId?: string;
    sessionId?: string | null;
    senderId?: string;
    content: string;
    replyTo?: string | null;
    threadId?: string | null;
    hopCount?: number;
    roundNumber?: number | null;
    sourceTransport?: string;
    payload?: Record<string, unknown> | null;
    bypassRateLimit?: boolean;
    expectedEpoch?: number;
  }) => Message;
  onTurnFailure: (sessionId: string | null, failedAgentId: string, errorMsg: string, expectedEpoch?: number) => void;
}

export class DeliveryDispatcher {
  private readonly resilience: ProviderResilienceManager;

  constructor(
    private readonly store: AgentBridgeStore,
    private readonly providers: ProviderRegistry,
    private readonly activeTurns: ActiveTurnRegistry,
    private readonly writes: WriteService,
    private readonly sse: SseBroker,
    private readonly callbacks: DispatcherCallbacks,
    resilience?: ProviderResilienceManager,
    private readonly modelPool?: ModelPoolRouter
  ) {
    this.resilience = resilience ?? new ProviderResilienceManager();
  }

  async routeMessage(msg: Message, expectedEpoch?: number): Promise<void> {
    const config = this.store.getConfig();
    if (config.relayPaused) return;
    if (msg.hopCount >= config.maxHops) return;

    const agents = this.store.listAgents();
    const sess = msg.sessionId ? this.store.getSession(msg.sessionId) : null;

    let targetIds: string[] = [];
    if (msg.mentions.includes('all')) {
      targetIds = (sess ? sess.participants : agents.map((a) => a.id)).filter((id) => id !== msg.senderId && id !== 'you');
    } else if (msg.mentions.length > 0) {
      targetIds = msg.mentions.filter((id) => id !== msg.senderId && id !== 'you');
    } else if (msg.senderId === 'you' && sess && sess.participants.length === 1 && sess.participants[0] !== 'you') {
      targetIds = [sess.participants[0]!];
    } else {
      targetIds = agents
        .filter((a) => a.id !== msg.senderId && a.id !== 'you' && a.routingMode === 'all_messages')
        .map((a) => a.id);
    }

    if (targetIds.length === 0) return;

    for (const targetId of targetIds) {
      const agent = this.store.getAgent(targetId);
      if (!agent) continue;

      if (
        config.subscriptionSafe.enabled &&
        config.subscriptionSafe.blockUnattendedPush &&
        msg.sourceTransport === 'orchestrator'
      ) {
        const del: Delivery = {
          id: uid('del'),
          messageId: msg.id,
          targetAgentId: agent.id,
          transport: 'guardrail',
          status: 'failed',
          durationMs: 0,
          error: '防封护栏 blockUnattendedPush 已启用，已拦截无人值守推送',
          at: nowIso(),
        };
        this.store.upsertDelivery(del);
        this.sse.broadcast('message_updated', this.store.getMessage(msg.id));
        continue;
      }

      if (this.sse.isAgentConnected(agent.id)) {
        this.sse.broadcast('routed_message', { message: msg, reason: `routed_to_${agent.id}` }, (c) => c.agentId === agent.id);
        continue;
      }

      const resolvedProviderId =
        this.modelPool && agent.providerId.startsWith('pool:auto')
          ? this.modelPool.resolveAutoProviderId(agent.providerId) || agent.providerId
          : agent.providerId;
      const provider = this.providers.get(resolvedProviderId);
      if (provider) {
        void this.dispatchToProvider(agent.id, provider.id, msg, expectedEpoch);
        continue;
      }

      if (agent.webhookUrl) {
        void this.dispatchToWebhook(agent.id, agent.webhookUrl, agent.authToken, msg);
      }
    }
  }

  private async dispatchToWebhook(agentId: string, webhookUrl: string, authToken: string, msg: Message): Promise<void> {
    const started = Date.now();
    const del: Delivery = {
      id: uid('del'),
      messageId: msg.id,
      targetAgentId: agentId,
      transport: 'webhook',
      status: 'pending',
      durationMs: null,
      error: null,
      at: nowIso(),
    };
    this.store.upsertDelivery(del);
    const res = await safeWebhookPost(webhookUrl, { event: 'agent_message', message: msg }, { authToken });
    del.status = res.ok ? 'delivered' : 'failed';
    del.durationMs = Date.now() - started;
    del.error = res.ok ? null : res.error || `HTTP ${res.status}`;
    this.store.upsertDelivery(del);
    this.sse.broadcast('message_updated', this.store.getMessage(msg.id));
  }

  private async dispatchToProvider(
    agentId: string,
    providerId: string,
    msg: Message,
    expectedEpoch?: number
  ): Promise<void> {
    const provider = this.providers.get(providerId);
    const agent = this.store.getAgent(agentId);
    if (!provider || !agent) return;

    const lockKey = `${msg.sessionId || 'global'}::${agentId}`;
    await this.providers.withAgentLock(lockKey, async () => {
      const config = this.store.getConfig();
      const sess = msg.sessionId ? this.store.getSession(msg.sessionId) : null;
      if (sess && expectedEpoch !== undefined && sess.turnEpoch !== expectedEpoch) return;

      const del: Delivery = {
        id: uid('del'),
        messageId: msg.id,
        targetAgentId: agentId,
        transport: providerId,
        status: 'thinking',
        durationMs: null,
        error: null,
        at: nowIso(),
      };
      this.store.upsertDelivery(del);

      agent.status = 'busy';
      agent.lastAction = `${providerId}_running`;
      agent.lastSeen = nowIso();
      this.store.upsertAgent(agent);
      this.sse.broadcast('agent_updated', { ...agent, authToken: undefined, hasAuthToken: agent.hasAuthToken });
      this.sse.broadcast('message_updated', this.store.getMessage(msg.id));

      const turnId = uid('turn');
      const controller = this.activeTurns.register({
        turnId,
        sessionId: sess?.id ?? null,
        agentId,
        providerId,
        roundNumber: msg.roundNumber,
        statusText: `@${agentId} (${provider.displayName}) 准备执行...`,
      });
      this.sse.broadcast('turn_started', this.activeTurns.list().find((t) => t.turnId === turnId));

      const existingThreadId = sess?.providerThreads?.[agentId] ?? null;
      const isStateful = Boolean(
        provider.capabilities.statefulResume && existingThreadId && sess?.agentCursors?.[agentId]?.lastMessageId
      );

      const ctxPack =
        msg.sourceTransport === 'orchestrator-blind'
          ? {
              mode: 'empty' as const,
              contextText: '',
              stats: {
                mode: 'empty' as const,
                hasBrief: false,
                hasGitDiff: false,
                includedCount: 0,
                totalSessionMessages: 0,
                foldedBlocks: 0,
                contextChars: 0,
                estimatedFullChars: 0,
              },
            }
          : await buildAgentContextPack(this.store, agentId, sess, msg, { isStateful });

      const fullPack =
        isStateful && msg.sourceTransport !== 'orchestrator-blind'
          ? await buildAgentContextPack(this.store, agentId, sess, msg, { isStateful: false })
          : ctxPack;

      const composePrompt = (ctxText: string) =>
        ctxText ? `${ctxText}\n\n【来自 @${msg.senderId} 的当前消息】\n${msg.content}` : msg.content;
      const finalPrompt = composePrompt(ctxPack.contextText);

      const traceStart = this.store.addTrace({
        level: 'info',
        sessionId: msg.sessionId,
        messageId: msg.id,
        senderId: msg.senderId,
        targetId: agentId,
        summary: `${provider.displayName} 执行中 → @${agentId} (上下文: ${formatContextTraceStats(ctxPack.stats)})`,
      });
      this.sse.broadcast('trace', traceStart);

      let cwd: string;
      try {
        cwd = resolveSafeWorkingDir(config, null, sess?.workspaceDir);
      } catch {
        cwd = process.cwd();
      }

      try {
        // M8: Circuit Breaker pre-check + single-turn transparent failover chain
        let activeProviderId = providerId;
        let activeProvider = provider;
        let failoverInfo: { fromProvider: string; toProvider: string; reason: string; at: string } | null = null;

        if (this.resilience.isCircuitOpen(providerId)) {
          const fallbackId = this.resilience.pickFallbackProvider(providerId, config, this.providers);
          const fallbackProvider = fallbackId ? this.providers.get(fallbackId) : null;
          if (fallbackId && fallbackProvider) {
            const circuitState = this.resilience.getStatus(providerId);
            failoverInfo = {
              fromProvider: providerId,
              toProvider: fallbackId,
              reason: `熔断器打开 (${circuitState.lastError || 'consecutive_failures'})`,
              at: nowIso(),
            };
            activeProviderId = fallbackId;
            activeProvider = fallbackProvider;
            this.resilience.recordFailover(providerId);
            del.transport = `${providerId}->${fallbackId}`;
            this.store.upsertDelivery(del);
            this.sse.broadcast('provider_failover', {
              sessionId: sess?.id ?? null,
              messageId: msg.id,
              agentId,
              ...failoverInfo,
            });
            const trFo = this.store.addTrace({
              level: 'warn',
              sessionId: msg.sessionId,
              messageId: msg.id,
              senderId: msg.senderId,
              targetId: agentId,
              summary: `Provider 熔断器打开，单轮降级接管：${providerId} → ${fallbackId}`,
            });
            this.sse.broadcast('trace', trFo);
          }
        }

        const invokeProvider = async (targetProv: typeof provider, targetId: string, useFullContext: boolean) => {
          const attPack = await prepareAttachmentsForProvider({
            store: this.store,
            providers: this.providers,
            modelPool: this.modelPool,
            sse: this.sse,
            config,
            targetProviderId: targetId,
            msg,
            cwd,
            signal: controller.signal,
          });
          const baseFiles = Array.isArray(msg.payload?.files) ? (msg.payload.files as string[]) : [];
          const mergedFiles = Array.from(new Set([...baseFiles, ...attPack.localFilePaths]));
          const basePrompt = useFullContext ? composePrompt(fullPack.contextText) : finalPrompt;
          const fallbackPrompt = composePrompt(fullPack.contextText);

          return targetProv.runTurn({
            prompt: `${basePrompt}${attPack.promptAppendix}`,
            fallbackFullPrompt: `${fallbackPrompt}${attPack.promptAppendix}`,
            cwd,
            config,
            permissionTier: config.writePolicy.mode,
            model:
              targetId === 'gemini-web' && agentId === 'gemini' ? sess?.geminiModel || config.geminiModel : undefined,
            conversationId: targetId === providerId ? existingThreadId : null,
            attachments: attPack.attachments.length > 0 ? attPack.attachments : undefined,
            signal: controller.signal,
            sessionMeta: sess
              ? {
                  sessionId: sess.id,
                  title: sess.title,
                  goal: sess.goal,
                  channelName: sess.channelId,
                  senderId: msg.senderId,
                  rules: this.callbacks.buildSystemPrompt(sess),
                  geminiMode: sess.geminiMode,
                  geminiConversationUrl: sess.geminiConversationUrl,
                  files: mergedFiles.length > 0 ? mergedFiles : undefined,
                }
              : undefined,
            onStream: (ev) => {
              del.status = 'streaming';
              this.activeTurns.appendPreview(
                turnId,
                ev.type === 'delta' ? ev.text : '',
                ev.type !== 'delta' ? ev.text : undefined
              );
              this.sse.broadcast('turn_stream_delta', {
                turnId,
                sessionId: sess?.id ?? null,
                agentId,
                providerId: targetId,
                chunk: ev.text,
                stream: ev.stream || 'delta',
                at: nowIso(),
              });
            },
          });
        };

        let res = await invokeProvider(activeProvider, activeProviderId, Boolean(failoverInfo));

        if (res.ok) {
          this.resilience.recordSuccess(activeProviderId);
        } else if (isFailoverEligibleResult(res)) {
          const { tripped } = this.resilience.recordFailure(
            activeProviderId,
            res.error || `exit_${res.exitCode}`,
            config.failover
          );
          if (tripped) {
            const trTrip = this.store.addTrace({
              level: 'warn',
              sessionId: msg.sessionId,
              messageId: msg.id,
              senderId: 'circuit-breaker',
              targetId: activeProviderId,
              summary: `Provider ${activeProviderId} 触发熔断器 OPEN（冷却 ${config.failover.cooldownSec}s）：${res.error || 'transient_error'}`,
            });
            this.sse.broadcast('trace', trTrip);
          }

          // Attempt transparent single-turn failover once if we haven't already failed over
          if (!failoverInfo) {
            const fallbackId = this.resilience.pickFallbackProvider(providerId, config, this.providers);
            const fallbackProvider = fallbackId ? this.providers.get(fallbackId) : null;
            if (fallbackId && fallbackProvider) {
              const primaryError = res.error || `exit_${res.exitCode}`;
              failoverInfo = {
                fromProvider: providerId,
                toProvider: fallbackId,
                reason: primaryError,
                at: nowIso(),
              };
              activeProviderId = fallbackId;
              activeProvider = fallbackProvider;
              this.resilience.recordFailover(providerId);
              del.transport = `${providerId}->${fallbackId}`;
              this.store.upsertDelivery(del);
              this.sse.broadcast('provider_failover', {
                sessionId: sess?.id ?? null,
                messageId: msg.id,
                agentId,
                ...failoverInfo,
              });
              const trFo = this.store.addTrace({
                level: 'warn',
                sessionId: msg.sessionId,
                messageId: msg.id,
                senderId: msg.senderId,
                targetId: agentId,
                summary: `${provider.displayName} 故障 (${primaryError.slice(0, 80)})，单轮降级接管 → ${fallbackProvider.displayName}`,
              });
              this.sse.broadcast('trace', trFo);

              res = await invokeProvider(activeProvider, activeProviderId, true);
              if (res.ok) {
                this.resilience.recordSuccess(activeProviderId);
              } else if (isFailoverEligibleResult(res)) {
                this.resilience.recordFailure(
                  activeProviderId,
                  res.error || `exit_${res.exitCode}`,
                  config.failover
                );
              }
            }
          }
        }

        const replyMsgId = res.ok ? uid('msg') : null;

        // Record structured v3.1+ turn telemetry & M25 OTLP span under actual executed providerId
        recordTurnTelemetry(this.store, {
          sessionId: sess?.id ?? null,
          messageId: replyMsgId,
          agentId,
          providerId: activeProviderId,
          model: res.model || '',
          debatePreset: sess?.debatePreset || 'balanced',
          ok: res.ok,
          durationMs: res.durationMs,
          promptChars: finalPrompt.length,
          replyChars: res.text.length,
          contextMode: ctxPack.stats.mode,
          contextChars: ctxPack.stats.contextChars,
          estimatedFullChars: ctxPack.stats.estimatedFullChars,
          nativeInputTokens: res.inputTokens ?? null,
          nativeOutputTokens: res.outputTokens ?? null,
          errorCode: res.ok ? null : res.aborted ? 'aborted' : res.timedOut ? 'timeout' : `exit_${res.exitCode}`,
        });
        const spanEnd = Date.now();
        recordSessionSpan(this.store, {
          sessionId: sess?.id ?? null,
          kind: failoverInfo ? 'failover' : 'agent_turn',
          name: failoverInfo ? `@${agentId} (${failoverInfo.fromProvider}->${failoverInfo.toProvider})` : `@${agentId} (${activeProviderId})`,
          status: res.ok ? 'ok' : 'error',
          startMs: Math.max(0, spanEnd - Math.max(1, res.durationMs || 1)),
          endMs: spanEnd,
          attributes: { agentId, providerId: activeProviderId, model: res.model || '', ok: res.ok, replyChars: res.text.length },
        });

        const latestAgent = this.store.getAgent(agentId);
        if (latestAgent) {
          latestAgent.status = 'online';
          latestAgent.lastAction = res.ok
            ? failoverInfo
              ? `${activeProviderId}_failover_replied`
              : `${activeProviderId}_replied`
            : res.aborted
              ? 'aborted'
              : `${activeProviderId}_error`;
          latestAgent.lastSeen = nowIso();
          this.store.upsertAgent(latestAgent);
          this.sse.broadcast('agent_updated', { ...latestAgent, authToken: undefined, hasAuthToken: latestAgent.hasAuthToken });
        }

        del.status = res.ok ? 'delivered' : res.aborted ? 'aborted' : 'failed';
        del.durationMs = res.durationMs;
        del.error = res.error ?? null;
        this.store.upsertDelivery(del);
        this.sse.broadcast('message_updated', this.store.getMessage(msg.id));

        if (!res.ok) {
          const trErr = this.store.addTrace({
            level: res.aborted ? 'warn' : 'error',
            sessionId: msg.sessionId,
            messageId: msg.id,
            senderId: msg.senderId,
            targetId: agentId,
            summary: `${activeProvider.displayName} ${res.aborted ? '已中止' : '执行失败'} (${res.durationMs}ms): ${res.error || 'unknown'}`,
          });
          this.sse.broadcast('trace', trErr);
          if (!res.aborted) {
            this.callbacks.onTurnFailure(msg.sessionId, agentId, res.error || 'provider_failed', expectedEpoch);
          }
          return;
        }

        const { cleanText, aiTitle } = extractAiTitle(res.text);
        const displayText = cleanText || res.text;

        const latestSess = msg.sessionId ? this.store.getSession(msg.sessionId) : null;
        if (latestSess) {
          if (res.conversationId && !failoverInfo) latestSess.providerThreads[agentId] = res.conversationId;
          if (res.conversationUrl && !failoverInfo) latestSess.geminiConversationUrl = res.conversationUrl;
          if (agentId === 'gemini' && !failoverInfo && !latestSess.geminiPromptInjectedAt) {
            latestSess.geminiPromptInjectedAt = nowIso();
          }
          if (latestSess.autoTitle) {
            if (aiTitle) {
              latestSess.title = aiTitle;
              latestSess.autoTitle = false;
            } else if (!latestSess.title || latestSess.title === '新对话') {
              const quick = deriveQuickTitle(msg.content);
              if (quick) latestSess.title = quick;
              latestSess.autoTitle = false;
            }
          }
          latestSess.updatedAt = nowIso();
          this.store.upsertSession(latestSess);
          this.sse.broadcast('session_updated', latestSess);
        }

        // Propose/apply structured [WRITE-FILE] / [PATCH-FILE] blocks BEFORE firing onAgentReplyForSession
        // so auto-verification gate always observes the freshly applied files deterministically!
        const blocks = parseStructuredWriteBlocks(displayText);
        const createdWriteIds: string[] = [];
        for (const blk of blocks) {
          try {
            const prop = this.writes.propose({
              targetPath: blk.targetPath,
              content: blk.content,
              kind: blk.kind,
              reason: `来自 @${agentId} 回复中的 ${blk.kind} 协议块`,
              requestedBy: agentId,
              sessionId: msg.sessionId,
              messageId: replyMsgId,
            });
            createdWriteIds.push(prop.id);
          } catch (err) {
            const tr = this.store.addTrace({
              level: 'error',
              sessionId: msg.sessionId,
              messageId: replyMsgId,
              senderId: agentId,
              targetId: 'local-fs',
              summary: `写入/补丁提案创建失败 (${blk.targetPath}): ${err instanceof Error ? err.message : String(err)}`,
            });
            this.sse.broadcast('trace', tr);
          }
        }

        const replyMsg = this.callbacks.createAndRouteMessage({
          id: replyMsgId || undefined,
          channelId: msg.channelId,
          sessionId: msg.sessionId,
          senderId: agentId,
          content: displayText,
          replyTo: msg.id,
          threadId: msg.threadId,
          hopCount: msg.hopCount + 1,
          roundNumber: msg.roundNumber,
          sourceTransport: failoverInfo ? `${res.transport}:failover` : res.transport,
          payload: {
            protocol: `${res.transport}/v3`,
            durationMs: res.durationMs,
            model: res.model,
            cwd: res.cwd,
            executedProviderId: activeProviderId,
            failover: failoverInfo,
            images: res.images || [],
            contextStats: ctxPack.stats,
            writeProposalIds: createdWriteIds,
          },
          bypassRateLimit: true,
          expectedEpoch,
        });

        const postSess = msg.sessionId ? this.store.getSession(msg.sessionId) : null;
        if (postSess) {
          postSess.agentCursors[agentId] = {
            lastMessageId: replyMsg.id,
            lastCreatedAt: replyMsg.createdAt,
            updatedAt: nowIso(),
          };
          this.store.upsertSession(postSess);
        }

        const trOk = this.store.addTrace({
          level: 'info',
          sessionId: msg.sessionId,
          messageId: replyMsg.id,
          senderId: agentId,
          targetId: null,
          summary: `${activeProvider.displayName}${failoverInfo ? ` [降级接管自 ${failoverInfo.fromProvider}]` : ''} 回复完成 (${res.durationMs}ms${createdWriteIds.length ? `, writes=${createdWriteIds.length}` : ''})`,
        });
        this.sse.broadcast('trace', trOk);
      } finally {
        this.activeTurns.unregister(turnId);
        this.sse.broadcast('turn_completed', { turnId, sessionId: sess?.id ?? null, agentId });
      }
    });
  }
}
