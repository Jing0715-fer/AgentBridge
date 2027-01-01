# AgentBridge v3.2 技术设计与实战收敛实施方案

## 1. 目标与分阶段策略
在 v3.1.1 完成全栈 TypeScript 架构、Worktree 沙盒、绿色交付、预算熔断、控制面与最小权限令牌加固后，v3.2 聚焦**「实战闭环与体验收敛」**，分两个 Sprint 落地五大支柱：

| 支柱 | 核心能力 | Sprint | 状态 |
| --- | --- | --- | --- |
| P1 · Silent Contract | 静默契约模式（禁止寒暄/散文，仅输出补丁、命令、阻塞） | Sprint 1 (`v3.2.0-rc.1`) | **已落地** |
| P2 · 安全与韧性短板 | `controlPlaneToken` 一键轮换 + 孤儿 Worktree 扫描清理 | Sprint 1 (`v3.2.0-rc.1`) | **已落地** |
| P3 · 单位修复成本遥测 | `avgTokensPerGreenDelivery` + `circuitBreakerIntercepts` + `MonitorView` 看板 | Sprint 1 (`v3.2.0-rc.1`) | **已落地** |
| P4 · 高频模板与浏览器门禁 | `SessionModal` 4 个一键工程模板 + `scripts/browser-smoke.py` 固化门禁 | Sprint 1 (`v3.2.0-rc.1`) | **已落地** |
| P5 · 失败快照回放 / Pitfall 记忆 / Visual Verify | 失败轮次一键 Fork 重试、仓库级 Pitfall 经验库、Playwright 视觉门禁插件 | Sprint 2 (`v3.2.0`) | **设计就绪** |

---

## 2. Sprint 1 已落地实现清单 (`v3.2.0-rc.1`)
1. **静默契约模式 (`silentContract`)**：
   - `src/shared/schemas.ts` 与 `src/server/routes/sessions.ts` 持久化 `session.silentContract: boolean`。
   - `src/server/orchestrator/strategies/dev-pipeline.ts` 在启用时强制注入契约规则，限制冗余散文与重复复述。
   - `src/web/components/SessionModal.tsx` 提供 4 个一键高频模板（`修单测`、`修 Lint / TS`、`补回归测试`、`PR 审查`）并默认开启 `silentContract`。
2. **控制面令牌轮换与孤儿 Worktree 清理**：
   - `POST /api/control-plane/token/rotate`（`src/server/security/auth.ts` + `src/server/routes/control-plane.ts`）：原子替换 `data/.control-plane-token`，旧 `abcp_` 凭证立即失效并写入安全审计 trace。
   - `POST /api/control-plane/worktrees/orphans`（`src/server/git/worktree-manager.ts`）：对比 `.agentbridge-worktrees/*` 与 SQLite 活跃会话列表，支持先预览（`apply: false`）后清理（`apply: true`）并自动 `git worktree prune`。
3. **单位修复成本遥测**：
   - `src/server/telemetry/metrics-budget.ts` 在 `GET /api/metrics/collaboration` 中新增 `greenDeliveriesCount`、`avgTokensPerGreenDelivery`、`circuitBreakerIntercepts`。
   - `src/web/views/MonitorView.tsx` 扩展至 8 卡 KPI 看板。
4. **浏览器 E2E 门禁与韧性 E2E 套件**：
   - `scripts/browser-smoke.py` + `npm run test:e2e:browser`：启动独立端口生产包 `dist/server/index.js`，断言首屏 `0` 弹窗预拉取、按需加载 `SessionModal`、`/mobile` 渲染与 `0` 前端报错。
   - `tests/e2e/control-plane-resilience.test.ts`：覆盖令牌轮换失效、孤儿 Worktree 清理、静默契约与遥测基准。

---

## 3. Sprint 2 详细实施方案 (`v3.2.0`)

### 3.1 一键安全回滚与失败现场快照回放 (`FailureSnapshot`)
- **数据结构**：新增 SQLite 表 `failure_snapshots(id, session_id, round, git_head, dirty_diff_blob_id, verify_run_id, error_fingerprint, created_at)`。
- **自动捕获点**：在 `auto-verify-controller.ts` 触发重复报错熔断、预算熔断或写入冲突时，自动保存当前 Worktree `git diff` 快照与失败门禁输出。
- **回放接口**：`POST /api/sessions/:id/fork-from-failure` —— 基于目标失败快照的 `git_head` 新建独立 Worktree 与新会话，注入失败摘要与根因提示，支持在不污染原分支的前提下二次重试。

### 3.2 仓库级 Pitfall 记忆库 (`pitfall_entries`)
- **数据结构**：SQLite 表 `pitfall_entries(id, repo_key, error_fingerprint, symptom, root_cause, fix_summary, files_json, verified_commit, created_at)` + FTS5 索引。
- **自动沉淀**：当 `dev_pipeline` 经历 `Verify FAIL -> Patch -> Verify PASS` 闭环时，自动提取失败指纹与最终修复 Diff 摘要写入仓库级经验库。
- **首轮注入**：`context-engine.ts` 在 `dev_pipeline` 第 1 轮自动按当前报错/目标检索 Top-3 历史 Pitfall 注入上下文，避免不同会话反复踩同一类坑。

### 3.3 Playwright Visual Verify 视觉门禁插件 (`visual-verify-gate.ts`)
- **插件协议**：在 `src/server/orchestrator/verification-gate.ts` 中扩展可选 `visualVerify?: { urlPath: string; viewport: { width: number; height: number }; assertSelectors?: string[]; forbidConsoleErrors?: boolean }`。
- **执行链路**：当改动涉及 `src/web/**` 时，在 `typecheck` / `build` 通过后拉起临时服务，执行无头 Chromium 截屏（保存至 `data/blobs/`）+ DOM 断言 + 控制台零报错校验，并将截图路径通过 `/api/local-image` 投喂给多模态评审 Agent（如 Gemini）进行视觉验收。
