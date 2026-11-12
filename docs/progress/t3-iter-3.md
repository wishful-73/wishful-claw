# t3-iter-3：补齐三条辅助窗口 + MCP 运行时

- 状态：**✅ 已收口（2026-11-12）**
- 分支：**`dev/t3-iter-3`**（2026-11-09 已从 `dev/t3-iter-1` 切出，欠账已清）
- Plan: [`docs/plans/t3-iter-3/plan.md`](../plans/t3-iter-3/plan.md)
- 日期：2026-11-09 → 11-12｜需求 **T-174 ~ T-285，共 112 条**
- 依据：`docs/tauri-parity-audit.md`（T-173）+ `docs/archive/snapshots/tauri-shell-full-audit-2026-11-09.md`（全量审查）
- 迭代定位：补「UI 入口已在、壳侧空着」的子系统。

> **实际范围比开迭代时排的大得多。** 原计划 12 刀 / 约 40 条通道，
> 中途长出三条新线：**主仓对账**（T-236）、**内置浏览器**（§3.9）、**崩溃取证**（§七）。
> 三条都不是计划内的，都由实测暴露，但都压在「主窗口能日常用」这条主线上。
> 结论与移交清单见 [`plan.md` §5.2](../plans/t3-iter-3/plan.md)。


> **迭代定位已经过一次更正（2026-11-09）**：原写「SSH / 终端这类本仓没有入口的不碰」。
> **这句是错的** —— 设置页 `SshPanel.tsx` 与会话底栏 `BottomTerminalDock.tsx` 都在，
> 只是壳侧 0 条实现。已登记 T-181 / T-182 纳入本迭代。详见全量审查 §5.5 / §5.6。

## 范围与状态

| 需求 | 内容 | 通道 | 状态 |
|---|---|---|---|
| [T-174](../plans/t3-iter-3/requirements/T-174.md) | 剪贴板增强：轮询捕获 + 历史 + 弹出窗口 | `clipboard:*` 10 条 | ✅ 已交付 |
| [T-175](../plans/t3-iter-3/requirements/T-175.md) | 快捷启动：应用索引 + 全局快捷键 + 弹出窗口 | `launcher:*` 14 条 | ✅ 已交付 |
| [T-176](../plans/t3-iter-3/requirements/T-176.md) | 文件搜索：`es.exe` 探测 + 查询 + 弹出窗口 | `file-search:*` 8 条 | ✅ 已交付 |
| [T-177](../plans/t3-iter-3/requirements/T-177.md) | `main-window:*` + `hideWindowOnLaunch` 真落地 | 2 条 | ✅ 已交付 |
| [T-178](../plans/t3-iter-3/requirements/T-178.md) | MCP 运行时：12 条通道 + 子进程连接管理 | `mcp:*` 12 条 | ✅ 已交付 |
| [T-179](../plans/t3-iter-3/requirements/T-179.md) | 零调用方通道收尾（可砍） | 4 条 | ✅ 已验收 |
| [T-180](../plans/t3-iter-3/requirements/T-180.md) | 死代码清理（`memoryList` 等零调用方导出） | — | ✅ 已交付 |
| [T-181](../plans/t3-iter-3/requirements/T-181.md) | **设置页 SSH 面板** | `ssh:*` **28 条** | ✅ 已交付 |
| [T-182](../plans/t3-iter-3/requirements/T-182.md) | **会话底栏终端 dock** | `terminal:*` 6+ | ✅ 已交付 |
| [T-183](../plans/t3-iter-3/requirements/T-183.md) | Codegraph 资源 + 微信登录 | 5 条 | 🟡 微信登录已交付（剩真人扫码）；Codegraph 由 **T-186** 通用方案取代 |

### 从 t3-iter-1 移交（2026-11-09 10:48）

t3-iter-1 共 47 份单，43 份已交付留在原目录；**这 4 条没做完，已实体搬迁到本迭代**。
注意状态含义与上表不同 —— **不是「没开工」**。

| 需求 | 内容 | 状态 |
|---|---|---|
| [T-158](../plans/t3-iter-3/requirements/T-158.md) | 壳侧 IPC 待办盘点：45 条该搬 | ✅ **已结项**：45 条全部搬完，复扫归零 |
| [T-160](../plans/t3-iter-3/requirements/T-160.md) | 反向链路 14 条渠道工具（多媒体 / @提及 / 加急 / 多维表格） | 🟡 代码完成、sidecar 已验证，**真机待渠道凭据** |
| [T-161](../plans/t3-iter-3/requirements/T-161.md) | 反向路由 `cron:*` 4 条 | 🟡 代码完成、单测通过，**真机待验** |
| [T-162](../plans/t3-iter-3/requirements/T-162.md) | 反向 `image:generate` | 🟡 mock 端到端已过，**真 key 未验** |

**为什么搬**：t3-iter-1 已封板，未完成项留在封板迭代里，下次回溯必然漏。
搬过来后本迭代表就是**唯一的未完成集合**。

> **T-160 / T-161 / T-162 三条不收口也不移交**：它们缺的不是代码，是**真实凭据**
> （渠道 app id / 真 key / 真机 cron 触发）。跟 S-352 语音出站同一个性质 ——
> 盲验等于交一个「看起来有、实际没验过」的假功能。凭据到位随时单验。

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

> **实际执行没按这个顺序。** 刀 0~8 全做完之后，范围从 T-186 起继续扩张到
> 主仓对账（§3.8）、内置浏览器（§3.9 / §八）、崩溃取证（§七）。
> 上面这张表只覆盖开迭代时排的部分，后半段的刀序记在 `plan.md` §3.4 ~ §3.10。

## 分支欠账（已清）

开本迭代时没切分支，提交曾落在旧 `dev/w3-iter-1` 上。**2026-11-09 已处理**：

1. 分支统一改名：`dev/w3-iter-1` → **`dev/t3-iter-1`**（`git branch -m`，历史完整保留）
2. 从 `dev/t3-iter-1` 建 **`dev/t3-iter-3`** 并切过去（HEAD `cf4e1d9`）

**命名三处统一**（2026-11-09 定型）：分支 `dev/t3-iter-{M}`、目录 `docs/plans/t3-iter-{M}/`、
进度 `docs/progress/t3-iter-{M}.md`，只差一层 `dev/`。本次改名**连带把全仓路径引用一起替换**
（40 个文件：docs 28、`scripts/probes/` 3、Rust 注释 8、C# 测试注释 1），所以没有死链。
规则见 `docs/iteration-naming.md` §2.1。

## 关于 t3-iter-2

`t3-iter-2`（T-067 ~ T-137）的 `plans/` 目录**从未建过**，只有
[`t3-iter-2.md`](./t3-iter-2.md)（2138 行）和散落在 `t3-iter-1/requirements/` 里的需求单。
T-138 ~ T-173 共 36 条更是没有任何迭代归属。

**不回溯重排** —— 详见 [`plan.md` §六](../plans/t3-iter-3/plan.md)。
从本迭代起严格按四件套走。
