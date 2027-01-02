# AgentBridge v4.1 技术设计与实施蓝图（M6–M10）

## 1. 版本定位与基线说明

截至 `v4.0.0`，AgentBridge 已完成全栈 TypeScript 架构、Git Worktree 隔离沙盒、绿色验证交付（CLI + Visual Verify）、预算熔断、FailureSnapshot / Pitfall Memory、Policy-as-Code（`.agentbridge.json`）、SQLite 热备份与完整性校验、FinOps 成本归因趋势、以及跨项目事件驱动控制面与 Governance Doctor。

`AgentBridge v4.1` 聚焦 **「可控规划调度、语义级上下文记忆、跨 Provider 弹性自愈、全量 MCP 互操作与架构可维护性」** 五大演进方向（M6–M10），且坚持 **零新增第三方 npm 依赖** 原则：

| 里程碑 | 优先级 | 核心能力 | 交付定位 |
| --- | --- | --- | --- |
| **M6** | P0 | Plan 审批门禁 (`awaiting_approval`) + 轻量级 Task DAG 并行编排 | 两级可控编排：先审批方案、再按依赖图并行派发子任务并汇合验绿 |
| **M7** | P0 | 零依赖 Repo Map + SQLite FTS5 跨会话记忆召回 + Digest 一键蒸馏 | 提升首轮与长会话上下文命中率，补足仓库结构视图与架构/约定记忆 |
| **M8** | P1 | Provider 三态熔断器 + 可配置跨 Provider 降级链 | 单轮透明故障接管并显式打标，绝不静默伪造 Agent 身份 |
| **M9** | P1 | MCP Server 全量分级对齐 + 轻量外部 MCP 注册/探活/只读桥 | 打通 v3.1–v4.1 只读/提案工具并守住人工确认红线；赋能工作台与本地模型 |
| **M10** | P2 | SQLite 仓储瘦身 + Inspector 模块化观测 + 代码块一键复制 UX | `db.ts` 瘦身至 `< 25 KB`，补齐实时预算/跃迁时间轴与代码复制体验 |

---

## 2. 详细架构设计

### 2.1 M6 · Plan 审批门禁与轻量级 Task DAG 编排

1. **会话状态机扩展 (`src/shared/schemas.ts`, `src/server/orchestrator/state-machine.ts`)**
   - `SessionStatusSchema` 新增 `'awaiting_approval'`。
   - 合法跃迁：`running` / `waiting_agent` ↔ `awaiting_approval`；`awaiting_approval` → `running` / `paused` / `stopped`。
   - `SessionSchema` 新增：
     - `requirePlanApproval: boolean`（默认 `false`）
     - `pendingPlan: { summary: string; tasks: PendingPlanTask[]; proposedBy: string; proposedAt: string; sourceMessageId: string | null } | null`
2. **会话内任务板 (`session_tasks` 表)**
   - 字段：`id, session_id, title, description, owner_agent, depends_on_json, files_json, status ('pending'|'running'|'completed'|'failed'|'skipped'), result_summary, created_at, updated_at`。
   - 级联外键 `FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE`。
3. **两级可控执行链路 (`dev-pipeline.ts`, `directive-parser.ts`, `turn-runner.ts`)**
   - **第一级（Plan Gate）**：`dev_pipeline` 第 1 轮在 `requirePlanApproval === true` 时要求输出 ```` ```plan-json ````（支持自然语言清单降级解析）；解析后写入 `session.pendingPlan` 与初始 `session_tasks`，将状态切换至 `awaiting_approval` 并广播 `plan_approval_requested` 暂停自动执行。
   - 人工可通过 `POST /api/sessions/:id/plan/approve`（允许行内增删/修改任务与负责人）批准执行，或通过 `POST /api/sessions/:id/plan/reject` 附反馈意见退回第 1 轮重规划。
   - **第二级（Task DAG 调度）**：当会话存在 `session_tasks` 时，每轮计算所有 `dependsOn` 均处于 `completed`/`skipped` 的就绪任务：
     - 若存在 ≥ 2 个 **不同 `ownerAgent` 且目标文件集合无交集** 的就绪任务，按并行批同时派发并同步汇合；
     - 否则选取队首就绪任务定向派发给 `task.ownerAgent`，并在 Prompt 中附带子任务目标与文件清单；
     - 任务全部终结后统一进入既有 Auto-Verify / Visual Verify 门禁收敛。

---

### 2.2 M7 · 零依赖 Repo Map 与 SQLite FTS5 跨会话记忆召回

1. **零依赖 Repo Map (`src/server/context/repo-map.ts`)**
   - 纯 Node.js `node:fs` + 轻量正则符号提取器，严格忽略 `node_modules` / `.git` / `dist` / `build` / `coverage` / `.agentbridge-worktrees` / `data` 与二进制文件，限制目录深度 ≤ 4、最多扫描 250 个源码文件。
   - 支持 `.ts/.tsx/.js/.mjs/.py/.go` 导出符号提取（`export class/function/interface/type/const`、`def/class`、`func/type`、Hono/Express 路由）。
   - 根据会话 `goal` 与最近消息提取关键词对路径与符号加权排序，输出紧凑代码地图并严格限制在 `~1,800` 字符内，按 `(workspaceDir, mtimeFingerprint)` 缓存 30 秒。
   - 提供 `GET /api/workspace/repo-map`（经 `resolveSafeWorkingDir` 路径策略防护）。
2. **SQLite FTS5 跨会话决策账本 (`decision_ledger` + `ledger_fts`)**
   - `decision_ledger` 幂等迁移新增 `category` 列（`'architecture' | 'pitfall' | 'convention' | 'decision'`，默认 `'decision'`）。
   - 新增虚拟表 `ledger_fts USING fts5(entry_id UNINDEXED, workspace_key UNINDEXED, category UNINDEXED, title, summary, tags)`，启动自动回填存量条目并在增删时实时同步。
   - `searchLedger(query, workspaceDir, limit = 5, category?)` 结合 FTS5 BM25 相关性排序与中文子串降级匹配，限定匹配当前工作区 + `global` 条目。
   - 与既有 `pitfall_entries` 分工互补：`pitfall_entries` 聚焦 Verify `FAIL → PASS` 自动化避坑，`ledger_fts` 聚焦架构决策、编码约定与人工/Digest 跨会话知识沉淀。
   - 提供 `GET /api/ledger/search` 与 `POST /api/sessions/:id/digest-to-ledger`（一键将 Session Digest 蒸馏为去重后的结构化记忆条目）。
3. **上下文引擎升级 (`src/server/context/context-engine.ts`)**
   - 首轮及 `dev_pipeline` / `code_review` 自动注入紧凑 Repo Map（受 `maxBudgetChars` 总预算约束）。
   - 以 `searchLedger` Top-5 相关性召回替代原有的按时间截断 `listLedger(ws, 4)`。

---

### 2.3 M8 · Provider 三态熔断器与跨 Provider 降级链

1. **配置契约 (`HubConfigSchema.failover`)**
   - `enabled: boolean`（默认 `true`）
   - `failureThreshold: number`（默认 `2`，范围 `1..10`）
   - `cooldownSec: number`（默认 `120`，范围 `10..1800`）
   - `chains: Record<string, string[]>`，默认：
     - `codex -> ['claude-code', 'workbuddy']`
     - `claude-code -> ['codex', 'workbuddy']`
     - `workbuddy -> ['codex', 'claude-code']`
     - `gemini-web -> ['gemini-cli', 'openai-compat']`
     - `gemini-cli -> ['gemini-web', 'openai-compat']`
2. **三态熔断器 (`src/server/providers/resilience.ts`)**
   - `closed`：连续发生可降级瞬时故障（429 / 限流 / 超时 / 进程启动或网络连接失败）达 `failureThreshold` 次后跳闸至 `open`。
   - `open`：在 `cooldownSec` 冷却窗口内直接跳过故障 Provider；冷却到期后自动转为 `half_open`。
   - `half_open`：放行 1 次探针请求；成功则复位 `closed`，失败则重新进入 `open`。
   - 严禁对人工中止 (`aborted`) 或安全策略拦截触发熔断或降级。
3. **显式透明降级 (`delivery-dispatcher.ts`)**
   - 当主 Provider 处于 `open` 或本轮遭遇可降级故障时，从 `chains[primaryId]` 中选取首个已注册、已启用且非 `open` 的健康 Provider 重试 **1 次**（使用全量上下文 `fullPack`）。
   - **绝不静默伪造身份**：降级接管成功后在消息 `payload.failover` 写入 `{ fromProvider, toProvider, reason, at }`，`delivery.transport` 记录 `from->to`，遥测记录真实执行 `providerId`，广播 `provider_failover` 事件，前端渲染显眼徽章 `降级接管: codex → claude-code`。
   - 与既有 `turn-runner.ts` v3.8 会话级连续失败回滚形成内外双层防护。
   - 新增 `POST /api/providers/:id/reset-circuit`，并在 `GET /api/providers` 与 `GET /api/monitor/summary` 暴露各 Provider 熔断状态。

---

### 2.4 M9 · MCP Server 全量分级对齐与外部 MCP 注册探活桥

1. **AgentBridge MCP Server 分级对齐 (`src/mcp/mcp-server.ts`)**
   - **`read_only`（11 个只读工具）**：保留原 5 个 + 新增 `bridge_get_session_budget`、`bridge_get_worktree_diff`、`bridge_get_repo_map`、`bridge_search_memory`、`bridge_list_session_tasks`、`bridge_list_control_plane_workspaces`。
   - **`collab_only`（+2 个协作工具）**：新增 `bridge_update_task_status`、`bridge_distill_memory`。
   - **`full`（+3 个提案/预检工具）**：新增 `bridge_provision_worktree`、`bridge_preview_delivery`、`bridge_ingest_control_plane_event`。
   - **新增 Resources**：`agentbridge://control-plane/workspaces`、`agentbridge://deliveries/recent`。
   - **不可逾越的安全红线**：任何 profile（含 `full`）**严禁暴露** `worktree/merge`、`git push`、`deliver/commit`、`deliver/pr-draft`、`plan/approve`。
2. **外部 MCP 注册、探活与只读桥 (`src/server/mcp/external-mcp-registry.ts`, `src/server/routes/mcp-external.ts`)**
   - SQLite 表 `external_mcp_servers` 持久化外部 `stdio` 或 `streamable_http` MCP 服务器配置、探活状态与缓存工具清单。
   - 复用仓库既有 `@modelcontextprotocol/sdk/client`（`Client` / `StdioClientTransport` / `StreamableHTTPClientTransport`），零新增依赖。
   - 安全护栏：`stdio` 严禁 shell 拼接（`shell: false` + 命令校验）；`streamable_http` 强制通过 `validateOutboundUrl(..., { allowLoopback: true })` SSRF 校验；工具调用默认 `readOnly = true`，拒绝危险写/删/执行类工具名称，硬性 15s 超时并写审计 trace。
   - 路由：`GET/POST/PATCH/DELETE /api/mcp/external`、`POST /api/mcp/external/:id/probe`、`POST /api/mcp/external/:id/call`。
   - `openai-compat.ts` 支持可选将已启用外部只读 MCP 工具以 OpenAI `tools` 协议注入并在最多 2 跳内安全回填结果。

---

### 2.5 M10 · 架构瘦身、Inspector 观测补齐与代码块一键复制体验

1. **后端存储拆层**：从 `db.ts`（68.4 KB）抽出 `db-sessions.ts`、`db-messages.ts`、`db-ledger-mcp.ts`，将 `db.ts` 收敛至 `< 25 KB` 轻量门面 + Schema 迁移中心，保持 `AgentBridgeStore` 公共方法 100% 向后兼容。
2. **前端 Inspector 拆层与可观测性补齐**：将 33 KB 的 `InspectorPanel.tsx` 拆分为 `src/web/components/inspector/` 下的 `SessionBudgetCard`（接入 `/api/sessions/:id/budget`）、`SessionTaskBoard`、`InspectorTracesTab`（补齐 `stateTransitions` 状态跃迁时间轴）、`InspectorBlackboardTab`、`InspectorAgentsTab`（集成熔断器状态与一键重置）。
3. **代码块语言顶栏与一键复制**：`markdown.ts` 渲染安全语义 DOM，`MessageTimeline.tsx` 通过 React 容器事件委托实现一键复制（DOMPurify 严禁内联 `onclick`），明暗主题严格遵循语义 Token 与 WCAG AA 对比度。
4. **版本同步与分包健康**：`package.json` 升至 `4.1.0`，顶栏徽标同步 `v4.1`，确保 `vite build` 零 `> 500 kB` chunk 警告。
