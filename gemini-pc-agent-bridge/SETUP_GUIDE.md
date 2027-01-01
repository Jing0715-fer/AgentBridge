# Gemini PC Agent Bridge · 最小权限接入指南（v3 安全版）

AgentBridge v3 已全面升级至官方 `@modelcontextprotocol/sdk`，并支持 `--profile` 工具权限分级与本机 Bearer Token 鉴权。

## 两种 Gemini 桥接方式说明

1. **本机直连 `gemini-web-mcp`（推荐，端口 `8765`）**：由 AgentBridge 自动检查并在本机回环调用，无需暴露公网隧道。
2. **远程隧道 `gemini-pc-agent`（可选）**：当需要从外部环境经隧道桥接时，**务必**使用 `--profile collab_only` 锁定外部 MCP 权限。

## 权限分级 (`--profile`)

- `read_only`：仅暴露 5 个只读查询工具 + 黑板/账本 Resources + 阵型 Prompts。
- `collab_only`（**远程隧道默认强制推荐**）：在 `read_only` 基础上允许收发协作消息、任务交接、Ack 与黑板钉选，**彻底禁用写盘提案、局部 Patch、验证命令与本地 Codex/WorkBuddy 执行工具**。
- `full`（仅限本机受信任 CLI，如 Codex / WorkBuddy）：暴露全部协作、局部补丁、会话编排与受服务端 `L0–L3` 策略上限约束的 Runner 工具。

## 快速校验

```powershell
npm run build
.\gemini-pc-agent-bridge\verify-mcp-ready.ps1
```

若任一检查项未通过，脚本将返回非 `0` 退出码以便集成到自动化检查。
