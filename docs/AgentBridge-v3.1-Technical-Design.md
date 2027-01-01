# AgentBridge v3.1 技术设计文档与实施拆解（RFC）

- **适用基线**：AgentBridge v3.0.0（Node.js 22 LTS + TypeScript 5.8 + Hono + Zod + `node:sqlite` WAL/FTS5 + React 19 + Vite + Tailwind CSS v4 + Zustand）
- **文档目标**：将 5 项演进方向落地为可直接交付 `@codex` / `@workbuddy` / `@claude-code` 分模块实现的工程蓝图、数据契约、安全护栏与验收测试清单。
- **仓库根目录**：`D:\AI-web-app\multi-agent`

---

## 0. 架构演进总览与实施顺序

当前 v3.0.0 已完成全栈 TypeScript 化、6 Provider 插件化、流式 `AbortSignal` 取消、双层安全边界与 SQLite 持久化。下一步演进围绕 **「安全隔离 → 交付闭环 → 可观测与防回归 → 内核解耦 → 跨项目自治」** 推进：

| 阶段 | 对应方向 | 核心产出模块 | 优先级 | 预计工期 |
| :--- | :--- | :--- | :--- | :--- |
| **M1** | 方向 2：会话级 Git Worktree 沙盒 | `src/server/git/worktree-manager.ts` + `sessions.ts` / `arena-watchdog.ts` | **P0** | 2–3 天 |
| **M2** | 方向 4：绿灯即交付（Verify → Commit / PR 草稿） | `src/server/git/delivery-service.ts` + `WritesView` / `ChatView` | **P0** | 1–2 天 |
| **M3** | 方向 3：预算熔断、效能度量与 `tests/e2e/` 回归基线 | `src/server/telemetry/metrics-budget.ts` + `tests/e2e/*.test.ts` | **P1** | 2 天 |
| **M4** | 方向 1：拆解 `orchestrator.ts`（53.5KB）与 `ChatView.tsx`（26.3KB） | `src/server/orchestrator/strategies/*` + `src/web/components/chat/*` | **P1** | 2–3 天 |
| **M5** | 方向 5：跨项目事件驱动研发控制面（Control Plane） | `src/server/control-plane/trigger-engine.ts` + `MobileConsoleView.tsx` | **P2** | 3–4 天 |

---

## 1. 方向一：编排内核与前端核心组件解耦（Architecture Slimming）

### 1.1 现状诊断
- `src/server/orchestrator/orchestrator.ts` 当前体积 **53.5 KB**，同时承担了：消息路由、@mention 解析、4 种编排策略（`round_robin` / `parallel_blind` / `dynamic_router` / `dev_pipeline`）、自动验证门禁调度、共识计票、状态跃迁与 Webhook 通知。
- `src/web/components/ChatView.tsx`（26.3 KB）和 `src/server/routes/ops.ts`（25.4 KB）也呈现同样的高耦合趋势。

### 1.2 目标目录拆分

```text
src/server/orchestrator/
├── orchestrator.ts              # 薄协调层（< 12 KB）：依赖注入、对外门面与生命周期
├── state-machine.ts             # 纯确定性状态跃迁表（VALID_TRANSITIONS 校验）
├── directive-parser.ts          # extractMentions / extractAiTitle / parseOrchestrationDirectives
├── auto-verify-controller.ts    # 指纹防重跑 + 连续报错熔断 + 门禁拦截 [CONSENSUS]
├── delivery-dispatcher.ts       # 单 Agent 投递、流式 chunk 聚合、AbortSignal 绑定
└── strategies/
    ├── types.ts                 # OrchestrationStrategy 接口
    ├── round-robin.ts           # 经典轮转 + 角色预设提示词
    ├── parallel-blind.ts        # 首轮隔离并发盲审 + 裁判综合
    ├── dynamic-router.ts        # [NEXT: @agent] / route-json 动态路由
    └── dev-pipeline.ts          # 需求拆解 → 编码落盘 → 单测修复流水线

src/web/components/chat/
├── ChatHeaderStrip.tsx          # 引擎/阵型/验证命令/Worktree 徽章控制条
├── MessageTimeline.tsx          # 虚拟化/分组消息流、流式气泡、分叉按钮
├── ComposerDock.tsx             # 输入框、@mention 提示、附件与文件选择器
└── DeliveryStatusBar.tsx        # 在途子进程、耗时与一键中止控制
```

### 1.3 核心策略接口（`src/server/orchestrator/strategies/types.ts`）

```ts
export interface TurnDecision {
  action: 'dispatch_single' | 'dispatch_parallel' | 'verify_gate' | 'finalize' | 'pause';
  speakers?: string[];
  promptBySpeaker?: Record<string, string>;
  reason: string;
}

export interface OrchestrationStrategy {
  readonly id: 'round_robin' | 'parallel_blind' | 'dynamic_router' | 'dev_pipeline';
  planNextTurn(ctx: StrategyContext): TurnDecision;
  onAgentReply(ctx: StrategyContext, reply: AgentReplyEvent): TurnDecision;
}
```

### 1.4 零回归重构步骤
1. 先纯物理提取 `directive-parser.ts` 与 `state-machine.ts`，运行 `npm test` 确保 `tests/orchestrator.test.ts` 全绿。
2. 将 `auto-verify-controller.ts` 抽离并单独补单元测试（覆盖“指纹未变跳过”与“连续 2 次相同报错熔断”）。
3. 逐个迁出 4 个策略类，保持 `Orchestrator` 公开方法签名（供 `routes/sessions.ts` 和 `routes/messages.ts` 调用）零破坏。
4. 前端将 `ChatView.tsx` 拆为 4 个子组件，状态仍统一由 `useAppStore.ts` 管理，不引入额外状态库。

---

## 2. 方向二：会话级 Git Worktree 沙盒隔离（P0 核心安全基建）

### 2.1 问题定义
在 L2/L3 权限下，`@codex` / `@workbuddy` / `@claude-code` 直接操作磁盘工作树。若在同一主分支上运行 `dev_pipeline` 或 A/B `Arena` 两个分支，极易发生未提交改动互相覆盖、脏工作树污染主开发线。

### 2.2 架构设计（`src/server/git/worktree-manager.ts`）

1. **目录与分支命名规范**
   - 隔离分支名：`agentbridge/<sessionId-short>`（如 `agentbridge/s_9a4f2c`），基于用户当前 `HEAD`（或指定 `baseRef`）检出。
   - Worktree 落盘目录：`<repoRoot>/.agentbridge-worktrees/<sessionId-short>`（自动向 `.git/info/exclude` 写入 `.agentbridge-worktrees/`，避免污染仓库 `.gitignore` 与 `git status`）。
   - Windows 路径兼容：规范化路径长度，创建前校验 `git worktree list --porcelain` 防止重复挂载。
2. **Schema 与 SQLite 扩展**
   - `SessionSchema` 新增字段：
     ```ts
     isolationMode: z.enum(['shared', 'git_worktree']).default('shared'),
     worktree: z.object({
       baseRepoDir: z.string(),
       worktreePath: z.string(),
       branchName: z.string(),
       baseCommit: z.string(),
       status: z.enum(['active', 'merged', 'abandoned', 'removed']),
       createdAt: z.string(),
     }).nullable().default(null),
     ```
   - `src/server/storage/db.ts` 新增表 `session_worktrees`（含 `session_id PRIMARY KEY`、`base_repo_dir`、`worktree_path`、`branch_name`、`base_commit`、`status`、`created_at`），并在 `reconcileRuntimeState()` 中对已删除目录做状态校准。
3. **关键生命周期 API（挂载于 `src/server/routes/sessions.ts`）**
   - `POST /api/sessions/:id/worktree/provision`：校验目标目录是合法 Git 仓库 → 写入 `.git/info/exclude` → 执行 `git worktree add -b agentbridge/<id> <wtPath> <baseRef>` → 将会话生效 `workspaceDir` 指向 `<wtPath>`。
   - `GET /api/sessions/:id/worktree/diff`：返回 worktree 分支相对 `baseCommit` 的完整 `--stat`、文件变更列表与冲突预检（`git merge-tree --write-tree` 干跑，零污染主工作树）。
   - `POST /api/sessions/:id/worktree/merge`：支持 `strategy: 'squash' | 'cherry_pick' | 'ff_only'`；先检查主仓库无冲突，合并后可选自动清理 worktree。
   - `DELETE /api/sessions/:id/worktree`：执行 `git worktree remove --force <wtPath>` + `git worktree prune`，可选删除临时分支。
4. **Arena 自动隔离联动**
   - 在 `ArenaService` 创建 Branch A / Branch B 时，若目标工作区是 Git 仓库且勾选“独立代码沙盒”，自动分别为 A/B 派生独立 worktree，真正实现**双方案真改代码 + 独立跑单测 + 对比 Diff 与耗时**。
5. **安全护栏**
   - 仅允许在 `WritePolicy.allowedDirs` 白名单内的仓库创建 worktree。
   - 严禁自动 `git push` 或 `git reset --hard` 主分支；合并动作必须显式人工点击确认。

---

## 3. 方向三：效能度量、预算硬熔断与 `tests/e2e/` 回归基线

### 3.1 效能度量与成本/预算护栏（`src/server/telemetry/metrics-budget.ts`）

1. **SQLite 新增 `turn_telemetry` 表**
   - 字段：`id`, `session_id`, `message_id`, `agent_id`, `provider_id`, `model`, `debate_preset`, `duration_ms`, `prompt_chars`, `reply_chars`, `est_input_tokens`, `est_output_tokens`, `context_saved_chars`, `verify_passed` (`0 | 1 | NULL`), `created_at`。
   - Token 估算规则：优先读取 CLI/API 原生返回的 `usage` 字段（如 Codex JSON / OpenAI-Compat `usage`）；无原生字段时按中英文混合经验比（`Math.ceil(chars / 3.2)`）估算并明确标注 `estimated: true`。
2. **会话预算策略（`SessionSchema.budgetPolicy`）**
   ```ts
   export const BudgetPolicySchema = z.object({
     maxTotalDurationSec: z.number().int().min(30).max(7200).default(900),
     maxEstimatedTokens: z.number().int().min(2000).max(2_000_000).default(150_000),
     maxConsecutiveFailures: z.number().int().min(1).max(10).default(3),
   });
   ```
   - 每次 `planNextTurn` 执行前检查累计耗时与累计估算 Token；一旦超限，状态机强制转入 `paused`，写入 `state_transitions`（`reason: 'budget_exceeded'`）并广播 SSE 提示，防止多 Provider 挂机刷爆额度。
3. **聚合指标接口（扩展 `GET /api/metrics/collaboration`）**
   - 按 `debatePreset` 与 `providerId` 分组输出：**首次验证门禁通过率（First-Pass Verify Rate）**、平均收敛轮次、平均单轮延迟 P50/P95、上下文折叠节省率、估算 Token 消耗。
   - 在前端 `MonitorView.tsx` 增加按阵型/Provider 对比的统计卡片。

### 3.2 补齐 `tests/e2e/` 端到端回归测试
`package.json` 已定义 `"test:e2e": "node --import tsx --test tests/e2e/*.test.ts"`，新增以下 4 个零污染（独立临时 `dataDir` + 随机空闲端口 + Mock Provider）E2E 用例：

1. **`tests/e2e/auth-pairing.test.ts`**：验证本机免鉴权边界、模拟非本机请求被拒（401）、桌面端签发 6 位配对码 → `/api/auth/pair` 换取 Cookie/Token → 二次复用配对码失败（一次性生效）。
2. **`tests/e2e/streaming-abort.test.ts`**：建立真实 SSE 连接 → 派发慢速流式 Mock Agent → 收到首段 `delivery_chunk` 后调用 `POST /api/sessions/:id/abort` → 断言子进程立即退出、`delivery.status === 'aborted'` 且无僵尸进程。
3. **`tests/e2e/patch-conflict-rollback.test.ts`**：提交 `patch_search_replace` 与 `patch_unified` 提案 → 批准落盘 → 模拟外部修改目标文件导致 SHA-256 变化 → 触发回滚必须返回冲突保护错误（不静默覆盖外部改动）；正常未改动文件则一键精确回滚。
4. **`tests/e2e/worktree-dev-pipeline.test.ts`**：在临时 Git 仓库创建 `dev_pipeline` + `git_worktree` 会话 → 模拟 Round 1 写错代码 → 自动验证门禁 FAIL 拦截 `[CONSENSUS]` → Round 2 修复代码 → 自动验证门禁 PASS 结案 → 预览 Diff 并合并回主分支。

---

## 4. 方向四：绿灯即交付（Verify → Commit / Branch / PR 草稿闭环）

### 4.1 业务闭环
将工程流水线的终点从“本地改完文件”推进到“可一键审阅与合并的标准化 Git 交付物”，全部逻辑封装在 `src/server/git/delivery-service.ts`。

### 4.2 核心流程与 API
1. **前置门禁校验**：调用 `POST /api/sessions/:id/deliver` 时，默认要求最新一次 `verification_runs` 为 `ok === true`（允许前端显式传 `allowUnverified: true` 并记录审计告警）。
2. **结构化提交与 PR 草稿生成**
   - 复用 `src/server/orchestrator/digest-adr.ts` 生成交付摘要：
     - **Commit Message**：遵循 Conventional Commits（如 `feat(agentbridge): <sessionTitle>`），正文附参与 Agent、验证命令与耗时。
     - **PR Body（Markdown）**：自动拼装「背景目标 / 核心变更文件（`git diff --stat`）/ 验证门禁证据（命令 + 耗时 + exit 0）/ 关键权衡与风险（来自 Digest）/ ADR 路径」。
   - **API 契约**：
     - `POST /api/sessions/:id/deliver/preview`：只读返回建议的分支名、Commit Message、变更文件列表与 PR Markdown 正文，不执行任何写操作。
     - `POST /api/sessions/:id/deliver/commit`：在会话绑定的隔离分支（或当前分支）执行 `git add`（仅限会话改动或用户勾选文件）+ `git commit -F <tmpMsgFile>`，返回 `commitHash`。
     - `POST /api/sessions/:id/deliver/pr-draft`（可选，需本机已登录 `gh` CLI 且用户显式确认）：执行 `git push -u origin <branchName>` + `gh pr create --draft --title ... --body-file ...`，返回 PR URL。
3. **前端交互（`ChatView.tsx` 结案横幅 + `WritesView.tsx`）**
   - 会话验绿结案后，底部自动浮现 **「🚀 绿灯交付：预览提交与 PR 草稿」** 弹窗，用户可勾选参与提交的文件、微调 Commit Message，一键落盘提交。

---

## 5. 方向五：跨项目事件驱动研发控制面（Control Plane）

### 5.1 架构定位
将现有单点 `WatchdogManager`（`src/server/orchestrator/arena-watchdog.ts`）升级为支持多仓库的 **事件驱动触发引擎（`src/server/control-plane/trigger-engine.ts`）**，统一管理你本机所有活跃项目（如 `web-dashboard-v3`、`target-eval-web`、`MolVision`、`protein-expression-platform`、`multi-agent` 等）。

### 5.2 核心组件设计

1. **项目注册表（`workspaces` 表）**
   - 记录每个本地项目的 `id`、`name`、`repoDir`、`defaultVerifyCmd`（如 `npm test` / `pytest`）、`defaultPreset`（默认 `dev_pipeline`）、`defaultIsolation`（默认 `git_worktree`）、`enabled`。
2. **三类标准化触发器（`trigger_rules` 表）**
   - **Cron / 周期巡检触发**：复用现有 Watchdog 调度，例如每日定时对指定仓库跑 `npm run typecheck && npm test` 或依赖/安全审计；**只有当巡检失败或发现问题时**才自动拉起 Worktree `dev_pipeline` 修复会话（零误报、不空烧额度）。
   - **本地 Git Hook 触发**：提供一键安装脚本（写入目标仓库 `.git/hooks/post-commit` 或 `pre-push`），通过本机 `127.0.0.1:3880/api/control-plane/events` + `Bearer Token` 推送事件，自动触发 `@codex` + `@gemini` 异步代码审查并输出风险卡片。
   - **入站 Webhook 触发（受本机鉴权保护）**：接收 CI 失败或外部监控告警载荷，匹配项目路由规则后自动创建带报错上下文的 Worktree 修复会话。
3. **闭环编排与手机端 `/mobile` 审批联动**
   - 触发流程：`Event 入站 → 幂等去重 & 速率限流 → 自动创建隔离 Worktree 会话 → 执行 dev_pipeline + 自动验证门禁 → 验绿后生成 Commit/Diff 摘要 → 通过 notifyWebhookUrl 推送通知，附带 /mobile 深链`。
   - 在 `src/web/views/MobileConsoleView.tsx` 新增 **「交付审批队列」** Tab：手机端打开即可查看红绿 Diff 摘要、验证门禁通过状态，点击 **「批准合并到主分支」** 或 **「保留分支待桌面处理」** 或 **「一键丢弃 Worktree」**。
4. **Control Plane 安全硬红线**
   - **防递归触发（Loop Guard）**：凡由 AgentBridge 自身创建的分支（`agentbridge/*`）或提交（含 `Co-Authored-By: AgentBridge` / 环境变量 `AGENTBRIDGE_INTERNAL=1`）严禁再次触发 Git Hook 规则。
   - **全局并发与冷却闸门**：默认同时最多运行 `2` 个后台自治会话，同一仓库冷却期 `>= 10 分钟`，单会话强制绑定 `budgetPolicy` 上限。
   - **权限收敛**：后台无人触发的会话默认最高仅允许在 **独立 Worktree 内 L2 写入**，严禁直接修改主分支或自动 `git push`。

---

## 6. 全量实施验收清单（Definition of Done）

每个里程碑合入前必须全部通过以下本地门禁：

- [ ] `npm run typecheck` — 前后端零 TypeScript 类型错误
- [ ] `npm run lint` — ESLint 零 Error
- [ ] `npm test` — 现有 6 套单元/集成测试 + 新增 Worktree/Budget/Delivery 单测全绿
- [ ] `npm run test:e2e` — 4 套端到端回归测试全绿且不污染用户 `data/` 目录
- [ ] `npm run build` — `dist/server/` 与 `dist/public/` 生产构建成功
- [ ] 安全抽检 — 非白名单路径、Worktree 越界、非本机未配对请求、配对码重放、递归 Hook 均被稳定拦截
