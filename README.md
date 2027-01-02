# AgentBridge v3 · 现代化全栈多 Agent 协作工作台与 MCP Hub

基于 **Node.js 22 LTS + TypeScript + Hono + Zod + 内置 `node:sqlite` + React 19 + Vite + Tailwind CSS v4** 构建的本地多智能体协作、实时流式调度、安全写盘审批与 MCP 桥接平台。

## 核心特性

- **多 Provider 插件化底座**：内置 **Gemini Web MCP**、**Codex CLI/MCP**、**WorkBuddy CLI**、**Claude Code CLI**、**Gemini CLI** 与 **OpenAI-Compatible（Ollama / vLLM / 自有端点）**。
- **实时流式输出 + 一键中止**：SSE 实时推送增量输出与验证日志，支持通过 `AbortSignal` 立即终止在途子进程树，彻底告别盲等与僵尸进程。
- **双层安全边界**：
  - 默认监听 `127.0.0.1:3880`，彻底关闭 `*` CORS 与同源 `blob:` 预览（HTML 预览运行在无 `allow-same-origin` 的沙箱 `iframe`）；
  - 本机浏览器自动免输会话 Cookie，手机/远程 `/mobile` 访问需通过桌面端生成 6 位一次性配对码或 Bearer Token 登录；
  - `L0–L3` 写盘与沙箱策略上限不可被 API/MCP 绕过，移除高危模糊自动写盘，支持 `SEARCH/REPLACE` 与 `Unified Diff` 精准局部补丁及 SHA-256 冲突校验一键回滚。
- **进阶协作编排**：支持经典轮转、**并行盲审 + 裁判综合**、**动态主控路由**、线程完全隔离的 **A/B 竞技场**、**Watchdog 后台巡检**、**验证门禁（Action Loop）** 与跨会话决策账本 / ADR 导出。
- **SQLite（WAL + FTS5）平滑升级**：首次启动自动备份并无损迁移旧版 `data/state.json` + `data/history.jsonl`，同步清洗僵尸状态与测试残留。

## 快速开始

```powershell
# 1. 安装依赖并构建
npm install
npm run build

# 2. 启动（或直接双击 start.bat）
npm start
# 打开 http://127.0.0.1:3880
```

### 开发模式

```powershell
# 终端 1：后端热重载
npm run dev
# 终端 2：前端 Vite HMR（代理至 3880）
npm run dev:web
```

### 校验与零污染测试

```powershell
npm run typecheck
npm run lint
npm test
```

## MCP 接入与权限分级（官方 `@modelcontextprotocol/sdk`）

根目录保留 `mcp-server.mjs` 兼容入口（自动读取 `AGENT_BRIDGE_TOKEN` 或 `data/.bridge-token`）：

- 本机可信 CLI（Codex / WorkBuddy）：`node mcp-server.mjs --agent codex --profile full`
- 外部远程隧道（`gemini-pc-agent`）：`node mcp-server.mjs --agent gemini --profile collab_only`（禁用远程写盘与本地 Runner 执行）
- 只读观察者：`node mcp-server.mjs --agent observer --profile read_only`

## v4.0 治理、韧性与运维能力

- **SQLite 备份完整性自检与健康监控**：提供 `GET /api/ops/db/health` 与 `POST /api/ops/backups/:filename/verify`（SHA-256 校验和 + 只读 `PRAGMA integrity_check`），配合 `POST /api/ops/db/vacuum` 与热备快照实现可验证的数据韧性。
- **出站 Webhook 投递审计与死信重放**：持久化每次投递回执并提供 `GET /api/control-plane/outbound-webhooks/deliveries` 与 `POST .../deliveries/:id/replay` 一键重放。
- **FinOps 多日趋势与异常漂移检测**：新增 `GET /api/benchmarks/cost-trends?days=14&threshold=2.0`，在 `FinOpsPanel` 可视化 14 日成本趋势柱图并保留一键 CSV 导出；`/mobile` 顶部同步呈现轻量化治理摘要条。
- **一站式治理体检（`bridge-cli.mjs doctor`）**：单条命令校验 `.agentbridge.json` Policy-as-Code、SQLite WAL/热备完整性、Webhook 健康度与 Pareto 路由就绪度。详见 [`docs/v4.0-Governance-Guide.md`](docs/v4.0-Governance-Guide.md)。

## v4.1 定时自治调度、可控规划与弹性编排

- **定时任务与周期性自治引擎**：零依赖 5 段 Cron 解析器 + SQLite 执行账本（`db-schedules.ts`）+ 防重入单飞锁 + Pre-flight 三重门禁（Git HEAD 变更门控、FinOps 日预算门控、Governance Doctor 健康门控）+ 连续失败自动熔断与签名 Webhook（`schedule.completed` / `schedule.failed` / `schedule.paused`）；内置 4 套运维自治预设与 `.agentbridge.json` `schedules[]` 声明式同步，并集成 `MonitorView` 调度面板、`/mobile` 零溢出摘要胶囊、`bridge-cli.mjs cron` 与 Doctor 第 6 项 `scheduler_health`。详见 [`docs/v4.1-Scheduler-Guide.md`](docs/v4.1-Scheduler-Guide.md)。
- **Plan 审批门禁 + 轻量级 Task DAG**：支持第 1 轮方案挂起（`awaiting_approval`）经人工批准/编辑/退回后按无文件冲突波次并行扇出子任务并汇合验证门禁。
- **零依赖 Repo Map + SQLite FTS5 跨会话记忆**：按相关性加权注入仓库导出符号地图与 FTS5 决策账本，支持一键 Digest→Ledger 记忆蒸馏。
- **Provider 三态熔断器 + 跨 Provider 降级链**：故障单轮透明降级接管并显式打标，支持配置降级链与手动重置熔断。
- **MCP Server 全量分级对齐 + 外部 MCP 只读探活桥**：在严守人工确认红线前提下扩展只读/协作/提案工具，并支持注册、探活与只读桥接外部 MCP 服务器。详见 [`docs/AgentBridge-v4.1-Technical-Design.md`](docs/AgentBridge-v4.1-Technical-Design.md)。
