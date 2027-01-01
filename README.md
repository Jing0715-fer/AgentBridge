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

## v3.9 治理与运维能力

- **Policy-as-Code（`.agentbridge.json`）**：在仓库根目录声明 `blastRadius`（`maxFilesChanged`、`allowedGlobs`、`lockSensitiveFiles`、`blockTestTampering`）与 `budgetPolicy`，创建会话与批量合并时自动生效。
- **SQLite WAL 压缩与热备份快照**：提供 `POST /api/ops/db/vacuum`、`POST /api/ops/backup`（自动 WAL Checkpoint + SHA-256 校验 + 保留期裁剪）与 `GET /api/ops/backups`。
- **FinOps 成本归因与 CSV 导出**：Monitor 看板支持按 Workspace / Session / Provider 统计 USD 成本并一键下载 `GET /api/benchmarks/cost-attribution.csv`。
- **统一 DevOps CLI（`bridge-cli.mjs`）**：兼容 `--agent` SSE 桥接模式，并新增 `pareto`、`cost [--csv]`、`checkpoint <sessionId>`、`attest <sessionId> [--verify]`、`backup [--vacuum]` 子命令。详见 [`docs/v3.9-Governance-Guide.md`](docs/v3.9-Governance-Guide.md)。
