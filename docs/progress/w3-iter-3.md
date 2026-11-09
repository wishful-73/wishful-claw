# w3-iter-3：补齐三条辅助窗口 + MCP 运行时

- 状态：**进行中**
- 分支：**`T3-iter-3`**（2026-11-09 已从 `T3-iter-1` 切出，欠账已清）
- Plan: [`docs/plans/iter-w3-3/plan.md`](../plans/iter-w3-3/plan.md)
- 日期：2026-11-09
- 依据：`docs/tauri-parity-audit.md`（T-173）+ `docs/tauri-shell-full-audit-2026-11-09.md`（全量审查）
- 迭代定位：补「UI 入口已在、壳侧空着」的子系统。

> **迭代定位已经过一次更正（2026-11-09）**：原写「SSH / 终端这类本仓没有入口的不碰」。
> **这句是错的** —— 设置页 `SshPanel.tsx` 与会话底栏 `BottomTerminalDock.tsx` 都在，
> 只是壳侧 0 条实现。已登记 T-181 / T-182 纳入本迭代。详见全量审查 §5.5 / §5.6。

## 范围与状态

| 需求 | 内容 | 通道 | 状态 |
|---|---|---|---|
| [T-174](../plans/iter-w3-3/requirements/T-174.md) | 剪贴板增强：轮询捕获 + 历史 + 弹出窗口 | `clipboard:*` 10 条 | ✅ 已交付 |
| [T-175](../plans/iter-w3-3/requirements/T-175.md) | 快捷启动：应用索引 + 全局快捷键 + 弹出窗口 | `launcher:*` 14 条 | 📝 已登记 |
| [T-176](../plans/iter-w3-3/requirements/T-176.md) | 文件搜索：`es.exe` 探测 + 查询 + 弹出窗口 | `file-search:*` 8 条 | 📝 已登记 |
| [T-177](../plans/iter-w3-3/requirements/T-177.md) | `main-window:*` + `hideWindowOnLaunch` 真落地 | 2 条 | 📝 已登记 |
| [T-178](../plans/iter-w3-3/requirements/T-178.md) | MCP 运行时：12 条通道 + 子进程连接管理 | `mcp:*` 12 条 | 📝 已登记 |
| [T-179](../plans/iter-w3-3/requirements/T-179.md) | 零调用方通道收尾（可砍） | 4 条 | 📝 已登记 |
| [T-180](../plans/iter-w3-3/requirements/T-180.md) | 死代码清理（`memoryList` 等零调用方导出） | — | 📝 已登记 |
| [T-181](../plans/iter-w3-3/requirements/T-181.md) | **设置页 SSH 面板** | `ssh:*` **28 条** | 📝 已登记（**P1**） |
| [T-182](../plans/iter-w3-3/requirements/T-182.md) | **会话底栏终端 dock** | `terminal:*` 6+ | 📝 已登记（**P1**） |
| [T-183](../plans/iter-w3-3/requirements/T-183.md) | Codegraph 资源 + 微信登录 | 5 条 | 📝 已登记 |

## 刀序

| 刀 | 需求 | 一句话 |
|---|---|---|
| 0 | T-174 | 剪贴板增强（零外部依赖，先立「整窗移植」样板） | ✅ 已交付 |
| 1 | T-177 | `main-window:*` + `--hidden`（2 条，顺带收 T-070 的债） |
| 2 | T-175 | 快捷启动（要引 `tauri-plugin-global-shortcut`） |
| 3 | T-176 | 文件搜索（依赖用户自装 Everything） |
| 4 | T-178 | MCP 运行时（需架构决策：Rust 直写 vs sidecar） |
| 5 | T-181 | **设置页 SSH**（28 条，建议走 sidecar 照抄主仓，先做 181-a 配置 10 条） |
| 6 | T-182 | **会话底栏终端 dock**（与 T-181 合并设计，同走 sidecar） |
| 7 | T-183 | Codegraph 资源 + 微信登录 |
| 8 | T-180 / T-179 | 死代码清理 / 零调用方收尾（有剩力才做） |

## 分支欠账（已清）

开本迭代时没切分支，提交曾落在 `dev/w3-iter-1` 上。**2026-11-09 已处理**：

1. `dev/w3-iter-1` → **`T3-iter-1`**（`git branch -m`，历史完整保留）
2. 从 `T3-iter-1` 建 **`T3-iter-3`** 并切过去（HEAD `cf4e1d9`）

分支前缀由 `dev/w3-*` 改为 `T3-*`，规则见 `docs/iteration-naming.md` §2.1。
**目录名不改** —— `docs/plans/iter-w3-3/` 原地保留，避免 changelog / 需求单里的相对链接失效。

## 关于 w3-iter-2

`w3-iter-2`（T-067 ~ T-137）的 `plans/` 目录**从未建过**，只有
[`w3-iter-2.md`](w3-iter-2.md)（2138 行）和散落在 `iter-w3-1/requirements/` 里的需求单。
T-138 ~ T-173 共 36 条更是没有任何迭代归属。

**不回溯重排** —— 详见 [`plan.md` §六](../plans/iter-w3-3/plan.md)。
从本迭代起严格按四件套走。
