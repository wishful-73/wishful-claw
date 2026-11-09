# w3-iter-3：补齐三条辅助窗口 + MCP 运行时

- 状态：**进行中**
- 分支：`dev/w3-iter-1`（**注意**：开迭代时没切分支，见 §分支欠账）
- Plan: [`docs/plans/iter-w3-3/plan.md`](../plans/iter-w3-3/plan.md)
- 日期：2026-11-09
- 依据：`docs/tauri-parity-audit.md`（T-173 全量功能审查）
- 迭代定位：**只补 UI 入口已在、壳侧空着的子系统**。SSH / 终端这类本仓没有入口的不碰。

## 范围与状态

| 需求 | 内容 | 通道 | 状态 |
|---|---|---|---|
| [T-174](../plans/iter-w3-3/requirements/T-174.md) | 剪贴板增强：轮询捕获 + 历史 + 弹出窗口 | `clipboard:*` 10 条 | 📝 已登记 |
| [T-175](../plans/iter-w3-3/requirements/T-175.md) | 快捷启动：应用索引 + 全局快捷键 + 弹出窗口 | `launcher:*` 14 条 | 📝 已登记 |
| [T-176](../plans/iter-w3-3/requirements/T-176.md) | 文件搜索：`es.exe` 探测 + 查询 + 弹出窗口 | `file-search:*` 8 条 | 📝 已登记 |
| [T-177](../plans/iter-w3-3/requirements/T-177.md) | `main-window:*` + `hideWindowOnLaunch` 真落地 | 2 条 | 📝 已登记 |
| [T-178](../plans/iter-w3-3/requirements/T-178.md) | MCP 运行时：12 条通道 + 子进程连接管理 | `mcp:*` 12 条 | 📝 已登记 |
| [T-179](../plans/iter-w3-3/requirements/T-179.md) | 零调用方通道收尾（可砍） | 4 条 | 📝 已登记 |

**合计目标：约 40 条通道**，`ipc-gap-scan` 缺口从 167 降到 130 以下。

## 刀序

| 刀 | 需求 | 一句话 |
|---|---|---|
| 0 | T-174 | 剪贴板增强（零外部依赖，先立「整窗移植」样板） |
| 1 | T-177 | `main-window:*` + `--hidden`（2 条，顺带收 T-070 的债） |
| 2 | T-175 | 快捷启动（要引 `tauri-plugin-global-shortcut`） |
| 3 | T-176 | 文件搜索（依赖用户自装 Everything） |
| 4 | T-178 | MCP 运行时（需架构决策：Rust 直写 vs sidecar） |
| 5 | T-179 | 零调用方通道（有剩力才做） |

## 分支欠账

`iteration-naming.md` §2.1 规定分支是 `dev/w3-iter-{M}`，但开本迭代时**没有切分支**，
提交仍在 `dev/w3-iter-1` 上。

不当时就切的原因：工作树上有未提交改动，切分支要处理 stash / 冲突，风险大于收益。
**处置**：等本迭代收尾出包时一并切 `dev/w3-iter-3` 并合并。
在此之前，**所有迭代 3 的提交都记在 `dev/w3-iter-1` 分支上**，事后靠 changelog 与 commit 前缀（`T-17x`）区分。

## 关于 w3-iter-2

`w3-iter-2`（T-067 ~ T-137）的 `plans/` 目录**从未建过**，只有
[`w3-iter-2.md`](w3-iter-2.md)（2138 行）和散落在 `iter-w3-1/requirements/` 里的需求单。
T-138 ~ T-173 共 36 条更是没有任何迭代归属。

**不回溯重排** —— 详见 [`plan.md` §六](../plans/iter-w3-3/plan.md)。
从本迭代起严格按四件套走。
