# Wishful Claw 项目分析

> **这份文档回答什么**：这个仓库整体是怎么搭起来的、请求从点击到落库经过了哪几段、各部分为什么这么设计、哪儿有风险。
> **不回答什么**：目录在哪看 [project-structure.md](../../project-structure.md)，怎么写代码看 [../AGENTS.md](../../../AGENTS.md)，构建打包看 [build-guide.md](./build-guide.md)，数据落盘看 [data-storage.md](../../data-storage.md)，协作流程看 [dev-workflow.md](../../dev-workflow.md)。
>
> 统计口径：2026-11-04，对本仓当前工作树实测（复现命令见文末附录）。行数、文件数一律标「快照值」，改代码就会变，别拿它对账。

---

## 0. 结论先行

1. **形态**：Electron 桌面应用 + 一个常驻的 .NET 11 AOT 子进程（Worker）。渲染层是 React 19，Agent 循环、模型调用、工具执行、SQLite 全在 Worker 里；Electron 主进程只做窗口、IPC 转发、系统能力（截图、终端、SSH、渠道）。
2. **架构主轴**：`后端是唯一事实源` —— 会话消息全在 Worker 的 `SessionConversation` 里，前端每轮只发「这一轮新增的用户消息」，不重发历史。这条决定了很多后续设计（懒恢复、缓存前缀、压缩水位）。
3. **通信三段**：渲染↔主进程走 MessagePack IPC；主进程↔Worker 走命名管道（4 字节长度前缀 + MessagePack 帧）；工具执行会从 Worker **反向请求**回来，主进程直办或转给渲染进程。三段都有超时、取消、断连收敛。
4. **代码量**：TS/TSX 1,092 文件 / 20.4 万行，C# 410 文件 / 7.5 万行（含空行的物理行）。这是一个完整产品，不是壳。
5. **质量体系是这项目最硬的部分**：90 个 TS 测试程序 + 31 个 C# 回归项目，`npm run typecheck` 三配置、`npm test` 一键全跑；每个需求一个 commit；AOT 禁反射的约束把「显式注册」变成了硬规矩。
6. **最大的结构性风险不是 bug，是漂移**：同一份语义在 C# / TS 两侧各写一遍（工具、权限、协议常量），靠注释与跨语言断言守；本仓与主仓又是「同源不同步」。这两条会长期吃维护成本。

---

## 1. 项目是什么

Agent 编程软件，Windows 桌面端，装完即用：读写文件、跑命令、开浏览器、操作桌面、连 SSH、派子 Agent，带长期记忆与人格。

| 维度 | 事实 |
|---|---|
| 产品版本 | 1.0.5（`package.json`） |
| 迭代代际 | v3（正式版线），进度文档止于 `docs/archive/main-repo/progress/v3-iter-5.md` |
| 许可 | Apache 2.0，部分代码迁移自 OpenCowork（文件头保留版权） |
| 支持平台 | 构建配置含 mac / linux target，但产品口径是 Windows 10/11 x64 |
| 本仓定位 | 主仓 `wishful-73/wishful-claw` 的完整快照 + Tauri 换壳线（见 [README](../../../README.md)） |

**设计借鉴**（代码来源不同，别混）：OpenCowork 是迁移+重构（Agent Loop、工具链、Provider、流式协议）；KodaClaw 借记忆/人格/PromptBuilder 思路；OpenClaw.net 借记忆主动回忆与上下文预算；DeepSeek-Reasonix 借缓存命中统计与工具注入；OpenAI Codex 借 Goal 状态机。

---

## 2. 规模实测

| 指标 | 快照值 | 说明 |
|---|---:|---|
| TS/TSX 文件 | 1,092 | `src/main` `src/preload` `src/renderer` `src/shared` |
| TS/TSX 行数 | 204,488 | 物理行，不含 `node_modules` |
| C# 文件 | 410 | 不含 `obj/` `bin/` |
| C# 行数 | 75,122 | `src/runtime` 七层 |
| React 组件（.tsx） | 330 | `src/renderer/src/components` |
| Zustand store 文件 | 128 | `src/renderer/src/stores` |
| 前端工具实现 | 55 | `src/renderer/src/lib/tools` |
| C# 工具 Provider | 25 | `WishfulClaw.Agent/Tools/Providers` |
| IPC handler 注册点 | ≈310 | `registerMessagePackHandler` 出现次数 |
| TS 测试程序 | 90 | `tests/*/program.ts\|mjs` |
| C# 回归测试项目 | 31 | `tests/WishfulClaw.*RegressionTests` |
| docs 文档 | 774 | 含迭代/进度/评审 |
| 超 500 行 TS 文件 | 48 | 最大 `chat-store/index.ts` 2,507 行 |
| 超 500 行 C# 文件 | 10 | 最大 `ContextCompression.cs` 1,120 行 |
| 「500 行豁免」声明 | 49 | 每个豁免文件头一行，写法统一 |

**读法**：TS 体量是 C# 的 2.7 倍，说明**产品复杂度主要压在前端**（交互、状态、渲染），而后端是「确定性执行器」。C# 单文件更小、层更薄，是因为它被 AOT 与分层规则双重约束。

---

## 3. 运行时拓扑

三个常驻进程 / 四个入口页面：

```
┌─────────────────────────── Renderer (Chromium, React 19) ───────────────────────────┐
│ index.html       主窗口：聊天 / 布局 / 设置 / 计划 / Goal / 任务看板                  │
│ launcher.html    Alt+Space 快速启动器（独立窗口）                                    │
│ clipboard.html   Ctrl+Shift+V 剪贴板历史（独立窗口）                                 │
│ file-search.html 文件搜索浮层                                                        │
└───────────────▲──────────────────────────────────────────────┬─────────────────────┘
                │ MessagePack IPC (preload → contextBridge)     │ 反向请求：browser/ask-user/
                │ invoke / on                                   │ plan/goal/mcp/skill 在渲染端执行
┌───────────────┴──────────────── Main (Electron 43) ──────────▼─────────────────────┐
│ 窗口与托盘 · IPC 路由 · 截图/输入/元素树 · 终端(pty) · SSH · 渠道(8 家)             │
│ 定时任务 · 更新(electron-updater) · 插件窗口 · 日志                                 │
└───────────────▲──────────────────────────────────────────────┬─────────────────────┘
                │ 命名管道帧：4B 大端长度 + MessagePack         │ worker/cancel
┌───────────────┴──────────── Native Worker (.NET 11, AOT) ────▼─────────────────────┐
│ AgentLoop · Provider 流式 · 工具执行 · 上下文压缩 · SubAgent · Goal 编排            │
│ SQLite(index.db, FTS5) · 记忆(Workspace) · 人格(Persona) · 渠道配置 · Skills/MCP    │
└────────────────────────────────────────────────────────────────────────────────────┘
```

外部依赖面：模型服务商 HTTP（Anthropic Messages / OpenAI Chat / OpenAI Responses 三种协议）、8 家 IM 渠道、MCP 服务器（stdio/SSE）、CodeGraph 独立 exe、Everything 的 `es.exe`、`robotjs`（桌面输入）。

---

## 4. 四段通信链路

### 4.1 渲染 → 主进程：MessagePack IPC

- 所有业务通道都转成二进制：`toMessagePackChannel(channel)`（`src/shared/messagepack/binary-ipc.ts`），preload 里 `invokeMessagePackBinary` 统一编解码，渲染端只看见 `window.api.invoke / workerRequest / on`。
- 为什么不走 JSON：流式事件里文本 delta 极多，JSON 的字符串转义与大对象序列化成本是常数级浪费；改用二进制后，主进程侧还能顺手做批处理（见 4.4）。
- `contextIsolation` 开着，preload 只暴露白名单方法，`nodeIntegration: false`。渲染进程拿进程内存要靠 preload 的 `getProcessMemory()`（唯一理由写在注释里：`external`/ArrayBuffer 不统计）。

**风险点（已知并接受）**：preload 是薄的通用桥（`invoke(channel, payload)` 是任意通道直通），安全性依赖主进程对每个 channel 的校验，而不是白名单枚举。

### 4.2 主进程 → Worker：命名管道帧协议

`src/main/lib/native-worker.ts`（带 500 行豁免标记）是整个 Worker 生命周期唯一入口：

| 环节 | 实现 |
|---|---|
| 拉起 | `spawn(workerPath, ['--ipc', endpoint])`，`stdio: ['ignore','ignore','pipe']`，stderr 收进日志 |
| 端点 | Windows `\\.\pipe\wishful-claw-<pid>-<ts>-<uuid>`，Unix `/tmp/*.sock` |
| 握手 | 连上后先 `worker/ping`，10s 超时 |
| 帧格式 | `uint32BE 长度 + MessagePack`，单帧上限 256 MB |
| 请求 | `{ id, method, params }` → `{ id, result \| error }`，默认 60s 超时 |
| 事件 | `{ event, params }`，走 `EventEmitter` 分发给各模块 |
| 取消 | `worker/cancel`（fire-and-forget）+ 本地立即 reject，晚到响应丢弃 |
| 反压 | 读到不完整帧就停，按需拼接 `readChunks` |
| 断连 | 广播 `sidecar:lifecycle { state: 'disconnected' }`，kill 子进程，拒绝在途请求 |
| 重连 | 下一次 `request` 触发 `ensureStarted()` 惰性重启，并广播 `reconnected` |

**顺序敏感**：`resolveDataPath` 建目录必须早于 `requestSingleInstanceLock()`（主进程 `index.ts` 有长注释，S-282 实测踩过两次，注释里写清了 `process_singleton_win.cc:446`）。

### 4.3 Worker → 主进程/渲染：反向请求

Agent 在 Worker 里跑，但它需要的很多能力在 Electron 那边（截图、输入注入、浏览器 webview、弹窗提问）。做法是统一反向 RPC：

```
Worker: AgentRuntimeReverseRequests → { id, method, params }
Main:   native-agent-runtime.ts 分三档
        ① 直接办      desktop:*（截图 / 点击 / 输入 / 滚动 / 元素树）、notify:desktop
        ② 主进程 handler dispatchReverseRequest（cron、ssh、git 等）
        ③ 转渲染端      browser/tool-request、ask-user/request、plan/*、goal/confirm、
                       mcp:capability-*、skill-management:execute、vision/extract-video-frames…
Worker: agent/reverse-response { id, result | error }
```

超时分三档，不是拍脑袋，而是按「谁在等」：

| 类型 | 超时 | 依据 |
|---|---:|---|
| 普通渲染端工具 | 30 s | 正常往返 |
| 需人操作（ask-user / plan review / goal confirm / 沙箱提权） | 30 min | 人可能走开，但不能无限挂 |
| 渲染端长任务（视频抽帧） | 150 s | 渲染端自身上限 120 s，让它先超时并带上真实原因 |

窗口在请求期间关掉 → 立刻失败，不空等（`targetWindow.once('closed')`）。

**设计意图**：把「谁能干活」与「谁在决策」解耦。Worker 不需要认识 Electron，只认识方法名；新增一个跨端能力 = 注册一个方法名 + 加一条 handler，不用改协议。

**代价**：方法名是散在三个 `Set` 里的字符串常量，注册漏了会掉进 `dispatchReverseRequest` 后报「Unsupported reverse request method」。v3-iter-5 的 S-145 就记录过这个坑（`vision/extract-video-frames` 漏登记）。

### 4.4 Worker → 渲染：流式事件

协议在 `src/shared/agent-stream-protocol.ts`，`v: 1`，信封 `{ v, runId, sessionId, seq, events[] }`。

- 事件类型 40+（lifecycle / text / thinking / tool / compression / goal / error），按用途分成三张集合：`CHAT_STREAM_EVENTS`（进聊天流）、`ACTIVITY_PANEL_EVENTS`（进右栏活动面板）、`AGGREGATABLE_EVENT_TYPES`（可合并）。
- **中间有一层自适应批处理**（`src/main/ipc/batcher/`）：同一帧内的 `text_delta` / `thinking_delta` / `tool_use_args_delta` 合并发出；控制类事件（`text_start` / `thinking_start` / `thinking_end`）直通，并在前面先刷缓冲，避免把 thinking 块劈成两半。这条是 iter-35 S-142 的实测产物。
- 渲染端 `AgentStreamReceiver` 按 `runId` 分发，记录 `lastSeq`：**发现序号缺口只 `console.warn`，不重放**（见第 13 节风险 R5）。

---

## 5. .NET 七层：设计意图 vs 实际落地

依赖方向严格单向：`Contracts → Core → Infrastructure → Workspace → Persona → Agent → Worker`。

| 层 | 职责 | 实际内容（快照） | 依赖约束执行情况 |
|---|---|---|---|
| Contracts | 纯接口/契约 | 7 个文件：`IWorkerModule`、`WorkerResponse`、路径常量、AOT 结果类型 | 零依赖，成立 |
| Core | Agent 通用框架 | `Protocol/`（MessagePack 编解码、`WorkerDispatcher`、日志）+ `Tools/`（`IToolExecutor` / `IToolProvider` / `ToolRegistry` / 分类与可见性） | 只依赖 Contracts，成立 |
| Infrastructure | 通用基础设施 | `Db/` 33 个 `Db*Tools` 文件（含 partial）+ 19 个 Entity/结果类型、`Storage/`（ConfigStore / ProviderStore）、`Http/`，共 81 个文件 | 成立；Db 部分体量最大 |
| Workspace | 记忆业务 | 16 个文件：Store / FTS5 / Markdown 解析 / 回忆 / 预算 / 时间过滤 | 不依赖 Persona，成立 |
| Persona | 人格 + 提示词 | `PromptBuilder` + 6 套预置人格（`Resources/Personas/*` 四件套 IDENTITY/SOUL/ONTOLOGY/AGENTS） | 依赖 Workspace，成立 |
| Agent | 运行时核心 | 根目录 139 个文件 + Tools/Modules：Loop（多个 partial）、Provider（三种协议）、28 个工具的 39 个 `AgentRuntime*Executor` 文件、压缩、SubAgent、Goal | 不依赖 Worker，成立 |
| Worker | 进程入口 | 15 个文件：`Program` / `WorkerHost` / `LocalIpcWorkerServer` / `WorkerModuleCatalog` + 7 个 Module | 只做注册与生命周期，成立 |

**落地质量**：`Agent.csproj` 的 `ProjectReference` 与文档宣称的分层完全一致；`InternalsVisibleTo` 只对 19 个测试项目开放，没有为了测试放宽可见性到全程序集。

**一个文档漂移点**：`AGENTS.md` 与 `project-structure.md` 都写着 `WishfulClaw.CodeGraph` 是 vendored 项目且被 Worker 引用。本快照里**没有这个目录**，`Worker.csproj` 也没有对应 `ProjectReference`。实际形态是独立 AOT exe，用户按需从设置页下载到 `{dataDir}/plugins/codegraph/bin/`（证据：`src/main/lib/codegraph-assets.ts` 与 `native-worker.ts` 里 S-303 的注释）。这是「引擎独立化」之后文档没跟上，不是代码错。详见第 13 节风险 R2。

---

## 6. Agent 运行时拆解

### 6.1 一轮迭代做什么

`AgentLoop.ExecuteLoopAsync`（方法体 634 行，文件 925 行；其余逻辑拆到多个 partial：ContextCompression / EmptyTurn / Helpers / ImageInput / MemoryRecall / ProviderRejection / SandboxTransition / SessionTodo / SubAgentReminder）每轮 = 一次模型调用 + 可选工具执行：

1. **校验 provider 类型**：只允许 `openai-chat` / `anthropic` / `openai-responses`。
2. **取会话**：`SessionConversationManager.GetOrCreate(key)`。会话键有三种：真实 `sessionId`、`__subagent__{runId}`、`__goal__{goalContextId}`。子 Agent 必须隔离，否则主/子消息流互相穿插（注释写死了这个理由）。
3. **懒恢复**：会话为空且是真实会话时，从 DB 恢复（支持快照命中）。恢复失败读 `restored.Failure` 直接抛，不静默降级。
4. **拼系统提示**：`PromptBuilder` 分段组装（见 7.2），带 `cacheKey` 与 `SystemPromptCache`。
5. **记忆回忆**：`TryInjectRecallAsync` 注入相关记忆，标注 `untrusted reference data`。
6. **调 Provider**：流式解析，事件逐条 emit。
7. **空回合 nudge**：模型没产出就补一次提示，避免空回合落库（S-209）。
8. **写回**：assistant 消息落 `SessionConversation` 并持久化。
9. **执行工具**：并发/超时/审批/输出限额全在 `ToolCallProcessor` 与 `ToolDispatchRouter`。
10. **收口**：`iteration_end`、配对修复、压缩水位、`loop_end`（含 `user_cancelled` 细分）。

停止原因定死在协议里：`completed` / `max_iterations` / `aborted` / `user_cancelled` / `error`。

### 6.2 上下文压缩

| 参数 | 值 | 位置 |
|---|---:|---|
| 触发阈值 | 0.8（占比） | `AgentLoop` |
| 默认上下文上限 | 200,000 tokens | `ContextCompression` |
| 预留输出 | 20,000 tokens | 同上 |
| 保留头部 | 2 条（system + 首条 user） | 同上 |
| 保留尾部 | 12 条 / 16,384 tokens 逐字 | 同上 |
| 摘要重试 | 3 次，退避上限 45 s | 同上 |
| 溢出压缩次数 | 2 次/run | `AgentLoop` |
| 工具配对修复 | 2 次/run | 同上 |
| 摘要输出上限 | 8,192 tokens | 同上 |

设计取舍清楚：**头部保系统指令、尾部保最近上下文、中间折叠成 `<compaction-summary>` 摘要**；首条 user 消息单独「钉住」但限 1,500 tokens（超过就截）——防止一个超长需求把预算吃掉。压缩后会写 `session_compaction_snapshots`，重启可恢复。

### 6.3 工具系统

- **注册**：`IToolProvider` 显式列表（AOT 禁反射的必然结果），`WorkerModuleCatalog` 里 20 个模块逐个登记。
- **定义稳定性**：`ToolRegistry.GetToolDefinitions()` 对 JSON Schema 做规范化（递归排序属性、排序 `required`），再按「分类优先级 + 名字」排序并缓存。**这不是洁癖，是为了前缀缓存命中**——工具定义每轮都发，字节序一变缓存全废。
- **可见性**：每个工具声明 `AvailableModes` / `VisibleScopes` / `ExcludedScopes`，由 `AgentRunContextPolicy` 按运行上下文解析。曾经的场景白名单已删（会与这套漂移，导致工具「允许但不可达」）。
- **执行分派**：`ToolDispatchRouter` 是一条有序 if/else 链，**顺序即契约**（准入判断必须在通用分支前面）。文件头明写了为什么不拆。
- **超时分级**：只读 60 s / Shell 可配 / 人工等待 300 s / 默认 600 s + 30 s 宽限。
- **输出限额**：超限先落盘（SpillStore），带 `filePath` 的图片块整份放行（S-290 的教训：图片被 32 KB 截断过）。
- **审批**：`ToolCallProcessor.Approval` + 共享权限策略 `src/shared/permission-policy.ts`（**C# 侧镜像实现，必须保持同语义**）。优先级：bash 拒绝规则 > 工具白名单/bash 允许规则 > 正常审批。允许规则锚定整条命令，且命令里出现 `$(` / 反引号 / `${` 等替换就取消允许资格（防绕）。

### 6.4 子 Agent 与 Goal

- **SubAgent**：`Task` 工具触发，嵌套上限 2 层；独立 `conversationKey`；并发由 `SubAgentConcurrencyLimiter` + `agent/configure-runtime` 同步到运行时；后台子 Agent 完成后会**唤醒空闲的主会话**（`useBackgroundSubAgentWakeup`），否则报告会在 run 收口后丢掉。
- **Goal**：`GoalOrchestrator` 拆成 Loop / TaskLoop / Adaptive / Completion / Lifecycle 多个 partial，走 plan → execute → verify → continue/adjust，带退避策略、恢复（Resume）、终态处理。数据库侧有 6 张表（`goals` / `goal_plans` / `goal_plan_tasks` / `goal_tasks` / `goal_execution_runs` / `goal_events`）支撑断点续跑。
- **Plan 模式**：四个工具 `EnterPlanMode` / `SubmitPlanReview` / `ExitPlanMode` / `UpdatePlanStep`，评审走反向请求到渲染端弹窗。

---

## 7. 记忆与人格

### 7.1 记忆：三层 + 主动读写

| 层 | 载体 | 行为 |
|---|---|---|
| Hot | `MEMORY.md`（按 `##` 分段） | 常驻上下文，工具可读写 |
| 持久 | `memory_entries` + FTS5（trigram） | 全文检索，`memory_search` 打底 |
| 归档 | `memory_archive` | 超预算后降级留存 |

- 入口工具 5 个：`memory_append` / `memory_search` / `memory_update` / `memory_hot_read` / `memory_hot_write`。
- 回忆链路：`MemoryRecallService` + `MemoryRecallQueryRefiner`（查询改写）+ `ContextBudgetPlanner`（token×4 与字符双限）+ `MemoryTimeFilter`。
- 排序权重里有 `WarmScoreWeight = 0.8`——热度参与打分，不只是全文匹配。
- 作用域隔离：全局 `~/.wishful-claw/`，项目 `{工作区}/.wishful-claw/`，`ScopeLocks` 按 scope 加锁防并发写。
- 自动整理：主进程装 `memory-organization-scheduler`，渲染端 `memory-automation` 跑整理流程（合并重复、清理过期、压缩冗长）。

**关键设计**：记忆不是「全量塞系统提示」，而是「开头注入相关片段 + 工具主动检索」。这样上下文成本可控，代价是模型得会用工具——所以才需要工具描述写得准（`prompt-authoring.md` 的硬规则）。

### 7.2 人格：只加工输出

`PromptBuilder.Build` 的组装顺序：

```
Base Instruction → Session Context → SSH 上下文 → 项目上下文 → 沙箱规则
→ 渠道会话兼容 → 会话模式（goal/global）→ 人格文档 → 记忆上下文
→ 工具能力 → 用户规则
```

- 人格是**原始 Markdown 分档注入**（不解析成字段），带 20,000 字符预算，超了按文件截断。
- 6 套预置：`default` / `taozi` / `lao-zheng` / `jarvis` / `aming` / `tingjie`，每套四件套（IDENTITY / SOUL / ONTOLOGY / AGENTS）。
- **只影响输出风格，不参与 Loop 决策**——这条写在 AGENTS.md 的核心原则里，也是产品宣传口径。
- 提示词工程规矩很硬：全英文、每轮重发、按 `## 小节 + 一句可执行规则` 组织、加一行前先过四关、事实陈述必须与运行行为一致（见 `prompt-authoring.md`）。理由就一句：系统提示是 prompt cache 的前缀，每行都在持续付费。

---

## 8. 前端架构

- **多入口**：一份 Vite 配置出 4 个 HTML（主窗 / 启动器 / 剪贴板 / 文件搜索），各自独立窗口、独立 bundle。代价是 preload 参数要兼容不带 `--wishful-project-dir` 的辅助窗口。
- **状态**：128 个 Zustand 文件，按域分：`chat-store`（会话/流式/DB 辅助）、`agent-store`（按 slice 分 run / tool-call / sub-agent / background-process）、`provider-store`（`stores/providers` 下 42 个 ts 文件，含预设与索引/类型等基础设施）、`ui-store`（按 tab/browser/preview 分 slice）、`ssh-store`（按连接/会话/SFTP/explorer 分 slice）。
- **渲染性能**：这是前端最花功夫的地方，也是被真机实测逼出来的：
  - `@tanstack/react-virtual` 虚拟列表 + `useMessageListScroll` 滚动策略；
  - 流式渲染池、尾块拆分、`scroll-collapse-gate`、`scroll-watermark`；
  - 消息行 `React.memo` 有实测证据（S-247 推翻「所有行重渲」假设）；
  - 已知未收口：`S-297` 宽订阅导致的每帧重建（已修一处，口径是「每帧重做」而非内存泄漏）。
- **i18n**：zh/en 双份 JSON，`chat` 1684 行 / `settings` 2041 行，`test:i18n-coverage` 守 key 对齐。
- **错误边界**：`ErrorBoundary` + 全局异常上报主进程日志（`[renderer]` 来源标记）。

---

## 9. 数据与持久化

**SQLite**（`~/.wishful-claw/index.db`，手写 DDL，25 张表，全部 `CREATE TABLE IF NOT EXISTS` 零迁移路径）：

| 域 | 表 |
|---|---|
| 项目/会话 | `projects` `sessions` `messages` `message_parts` |
| 子 Agent | `sub_agent_runs` |
| 计划/Goal | `plans` `goals` `goal_plans` `goal_plan_tasks` `goal_tasks` `goal_execution_runs` `goal_events` |
| 定时/跟进 | `cron_tasks` `cron_runs` `session_follow_ups` |
| 记忆 | `memory_entries` `memory_archive` |
| 压缩 | `session_compaction_snapshots` |
| 任务/派发 | `tasks` `global_tasks` `global_task_dispatches` `global_message_dispatches` |
| 用量/时间线 | `request_usage_logs` `agent_timeline_events` |
| SSH | `ssh_connections` |

**两个值得记的设计**：

1. **`message_parts` 追加式**：`messages.meta` 是整行覆盖，一条 148 次工具调用的消息会变成 148 次 upsert × 14.5 MB（v3-iter-5 实测）。改成 parts 追加后，老消息走原路径、新消息只追加，零迁移。
2. **`DispatchStatusMachine` 状态机抽公共层**：两张派发表（任务派发 / 消息派发）共用一套状态语义，避免各写一份再漂移。

**Markdown / JSON**：人格（四件套）、Hot 记忆、Skills、`config.json`、provider 配置全部纯文件，人可读、可 Git、可直接手改。

**目录分离**：开发版 `~/.wishful-claw-dev/`、打包版 `~/.wishful-claw/`；项目级 `{工作区}/.wishful-claw{-dev}/`。`WISHFULCLAW_DATA_DIR` 指向生产库时启动会**拦下**（`assessDataDirRisk`，S-293：开发版 DDL 会改坏生产 schema）。

---

## 10. 集成面

| 面 | 规模 | 要点 |
|---|---|---|
| 模型协议 | 3 种 | Anthropic Messages / OpenAI Chat / OpenAI Responses，各自独立 parser + input writer |
| 服务商预设 | 42 个 ts 文件 | 含 OAuth（Copilot / Codex）、Azure、火山、硅基流动、OpenRouter 等；`provider-preset-upgrade.ts` 管升级 |
| IM 渠道 | 8 家 | 微信 / 飞书 / QQ / 钉钉 / 企业微信 / Telegram / Discord / WhatsApp，统一 `base-plugin-service` + `ws-transport` |
| MCP | stdio + SSE | 主进程管理连接生命周期，工具以 `mcp__*__*` 注册进工具表 |
| Skills | 本地 + 在线市场 | `SkillCatalog` + `skill-reviewer`（装前审） |
| 插件 | 视图隔离 + 资产下载 + 录音 | 插件窗口 idle 回收、退出 pid 树回收（S-241/242/243） |
| 扩展包 | 本地包 + manifest 归一化 | `ExtensionManifestNormalizer` 兼容多种历史格式 |
| 系统能力 | 终端(pty) / SSH / 截图 / 输入注入 / 元素树 / Everything 搜索 / 代码图谱 | 终端与 SSH 有专门的 DAO 与传输层 |

**渠道这条线的复杂度被低估了**：不是「接个 webhook」——每家都要处理鉴权、媒体下载、消息类型映射（`parse-ws-message.ts`）、会话路由、取消命令、审批回传（`channel-shell-approval`）。8 家 × 6 件事，48 个文件、约 8,500 行只在 `src/main/channels`。

---

## 11. 工程质量体系

这项目把「门禁」做成了文化，值得单独讲：

| 门禁 | 规则 | 落地方式 |
|---|---|---|
| 类型 | `npm run typecheck` = node + web + test 三配置，必须带 `-p` | 根 tsconfig 是 references-only 壳，单独跑等于没跑（AGENTS.md 明写「0 错误是假的」） |
| C# | `dotnet build` 零错误零警告；AOT 0 警告 | `scripts/publish-aot-worker.mjs` |
| AOT | 禁反射、禁匿名类型序列化、所有类型必须注册进 `JsonSerializerContext` | 写在 AGENTS.md 10 条硬规则里，因为踩过 |
| 文件大小 | 超 500 行必须拆分，四类可豁免且要写理由 + 日期（行数写「以实际为准」） | 实测 49 个文件声明豁免；这条规则本身就在反「写死行数会过期」 |
| 测试 | 90 TS + 31 C#，`npm test` 一键；断言要「反向验证」（改回错误实现必须变红） | `scripts/run-tests.mjs` |
| 提交 | 一个需求一个 commit，迭代收尾一次修复 commit；步骤级不提交 | 明确写「历史提交数 = 需求数 + 1」 |
| 分层 | 禁止逆向依赖，跨层只走 Contracts 接口 | csproj 的 ProjectReference 就是证据 |

**测试风格值得学**：大量测试断言的是「源码行序」「跨语言两份实现不漂移」「子进程二次启动才暴露的幂等」。这类断言防的不是函数 bug，是**架构级退化**。

---

## 12. 换壳线（Tauri）

`src/tauri/` 是完整 Rust 壳（Tauri 2，1,737 行：`bridge.rs` / `main.rs` / `reverse.rs` / `worker.rs`），不是样张。

| 项 | 结论（README + S-306 口径） |
|---|---|
| 方向 | 可行，无阻断项，未产品化，未做完端到端验收 |
| 赚 | 安装包 108.5 MB → 30 MB 级；React 零重写；省掉 Electron 主进程 ~220 MB |
| 赔 | 输入注入（robotjs）、截图（desktopCapturer）、发布更新链，全要 Rust 重写 |
| 不赚不赔 | 内存 —— WebView2 的 ~293 MB 是硬成本 |
| 硬结论 | **浮层必须用原生窗口**，HTML 浮层会被 WebView2 整块遮住（`experiments/tauri-shell/src/overlay.rs` 是解法） |
| 实现注意 | 命名管道必须异步全双工：Windows 同一 FILE_OBJECT 上同步 I/O 会串行化，读线程阻塞时写线程被顶死（`Cargo.toml` 注释，S-306 踩过） |

`npm run dev:tauri` 复用 5173 上已跑的前端服务，避免两份渲染层同时占内存。

---

## 13. 风险清单

按「会不会让你返工」排序，都带证据，不猜。

### R1 双端工具实现漂移（高）

**现象**：同一批工具在两侧各有实现——C# 有 28 个工具的 39 个 `AgentRuntime*Executor` 文件（含 partial）+ 17 个内置工具文件，渲染端有 55 个 `lib/tools` 文件（browser / ask-user / plan / goal / mcp / skill / todo / memory…）。工具的参数校验、展示摘要、错误文案各写一份。

**活证据**：`AgentRuntimeExtensionExecutor.cs` 在 `WishfulClaw.Agent/` 根和 `Modules/Extensions/` 下各有一份——前者 115 行、注释自称「简化版，没有 ExtensionManifestStore」，后者 167 行、带 OpenCowork 版权头。两个不同 namespace 下的同名类，编译不报错，**但谁也说不清哪份在跑**。这就是双实现漂移最典型的形态：不炸，只是慢慢分叉。

**证据**：`src/runtime/WishfulClaw.Agent/ToolDispatchRouter.cs` 与 `src/renderer/src/lib/tools/` 并存；`v3-iter-5` 的 S-278 明确记录「跨语言判据只能两侧各写一遍，靠注释互相指名 + 两套回归守」。

**建议**：把工具元数据（name / schema / 显示名 / 摘要规则）抽成单一真源（JSON 或代码生成），两侧只保留执行体。先做 `ToolCallCard` 的摘要规则——那里最容易漂且用户直接看见。

### R2 文档与代码漂移（高）

**现象**：`AGENTS.md` 与 `project-structure.md` 仍把 `WishfulClaw.CodeGraph` 描述为 vendored 且被 Worker 引用，实际已是按需下载的独立 exe。同类：根 `README.md` 的安装包 108.5 MB 与 `README.product.md` 的「约 130 MB」口径不同。

**为什么算高风险**：接手者按文档找目录会找不到，最坏情况是照着旧结构「补」一个不该存在的项目引用。

**建议**：文档里凡是「结构/数字」都带校准日期与校准命令（本文附录就是范例）；`docs/` 定期跑一遍「提到的路径是否还存在」的脚本检查。

### R3 本仓与主仓同源不同步（中高）

**现象**：本仓是 2026-11-04 从主仓 `98687742` 的快照 + Tauri 线，之后各自演进。README 写的是「用 `git diff` / cherry-pick 手工搬」。

**风险**：主仓每个修复都要人工判断「这条要不要搬回来」，漏搬不会报错，只会在换壳线验证时表现成「行为不一致」。

**建议**：建一份 `docs/sync-ledger.md`，按 commit 记录搬家状态（已搬 / 不需 / 待定），比记在脑子里可靠。

### R4 Worker 崩溃后无主动重启（中）

**现象**：`closeWorker()` 只 kill + 广播 `disconnected`；重启靠下一次 `request` 的 `ensureStarted()` 惰性触发。正在跑的 run 直接断，前端把子 Agent 卡片收敛为 aborted。

**影响**：不是数据丢失（会话在 DB 里），是体验断点——用户得自己再发一句才恢复。

**建议**：加轻量健康检查（心跳失败 N 次后主动重启并提示「运行时已重启，本轮已中断」），比让用户对着卡住的界面猜强。

### R5 事件序号缺口只告警不重放（中）

**现象**：`AgentStreamReceiver.acceptEnvelope` 检测到 `seq > lastSeq + 1` 只 `console.warn`，继续处理后续事件。

**影响**：丢一个 `tool_call_result` 就可能让卡片永远停在「运行中」。目前靠用户手动重载兜底。

**建议**：缺口时触发一次「会话状态重取」（拿 DB 里的最新消息重建），而不是继续用增量。或者让 Worker 支持按 `seq` 重发。

### R6 豁免密度偏高（中低）

**现象**：48 个 TS 文件超 500 行、10 个 C# 文件、49 个文件声明豁免。规则本身合理（豁免要写理由 + 日期），但**使用频次高到审查容易滑成「有标记就过」**。

**建议**：把豁免按理由分类统计一次（数据同质 / 状态机 / 决策表 / 拆不动），对「拆不动」那类逐条复盘是不是中间层设计有问题。这是设计债的信号，不是纪律问题。

### R7 双工具链 + AOT 约束的进入成本（中低）

**现象**：要跑起来得同时有 Node、.NET 11 preview SDK、Visual Studio C++ Build Tools（AOT 需要）。AOT 禁反射意味着**新增任何序列化类型都要手动注册**，漏了不是编译错误而是运行时崩。

**建议**：CI 里加一条「新增 `record`/`class` 但未出现在任何 `JsonSerializerContext`」的静态检查。这类错现在只能靠人记住规则。

### R8 i18n 双份大 JSON（低）

1684 + 2041 行的 `chat.json` / `settings.json`，两语言各一份。`test:i18n-coverage` 能守 key 对齐，但守不了「文案与场景是否匹配」。可接受，别再加第三份结构。

### R9 9 处 stub 拿 TODO 当记账（中低）

**现象**：整个 `src`（1,502 个 ts/tsx/cs/rs 文件）里，真正的 `TODO` 标记只有 **9 处**，全在渲染层。逐个查过引用关系，定性如下：

| 位置 | 真实形态 | 用户可见影响 |
|---|---|---|
| `terminal/ProjectTerminalDock.tsx` | 组件体直接 `return null`，但被 `ChatHomePage` / `ProjectHomePage` 正常渲染 | 终端 dock 静默不出现，不报错也不占位 |
| `lib/utils/export-chat.ts` + `MessageList/ExportView.tsx` | 两个文件互为孤岛，**零引用** | Markdown / 快照导出**没接线**，功能等于不存在 |
| `hooks/use-chat-actions.ts:560` `sendImplementPlanInNewSession` | 空函数，零调用者 | 无 |
| `lib/session-window.ts` + `SESSION_WINDOW_*` 通道 | 只有通道常量，渲染端无调用、main 端无 handler | 无（独立会话窗口未接） |
| `lib/chat-route.ts` | 零引用 | 无 |
| `stores/chat-store/session-slice.ts:556` `clearSessionPromptSnapshot` | 空实现，但被 **16 处**调用（plan-store 8 / task-store 4 / follow-up 3 / chat-store 1） | 暂时无——`SessionPromptSnapshot` 类型有定义，全仓却没有写入侧和读取侧，快照机制本身没搬过来，所以清空是打空 |
| `lib/agent/session-scoped-agent-state.ts` | 桩：永远返回同一个空 selection | 无——调用方有 fallback 链（`SubAgentCard` 回落到全局 `activeSubAgents` / `completedSubAgents` / `subAgentHistory`），只是「按 session 加缓存」这个性能优化没落地 |
| `components/layout/RuntimeStatusPanel.tsx` | 第 3 行是文件头描述性 TODO，功能已实现 | 无 |

**为什么算风险**：项目真正的技术债不靠 TODO 记，靠 `docs/archive/main-repo/iterations` 的 S-xxx 编号——纪律很好。代价是这 9 处**在代码里几乎没有存在感**：读代码的人会以为终端面板、独立窗口、导出是成品。更麻的是它们分两种「坏法」——一种是死代码（删了没影响），一种是静默降级（不抛错、不日志、就是不干活），后者最难发现，因为表现形态是「这功能好像本来就没有」。

**建议**：按坏法分开处理，别一锅端。
1. **删**：`chat-route.ts`、`session-window.ts` + 两个通道常量、`sendImplementPlanInNewSession`——零调用者，留着只是给下一个读代码的人制造「已实现」的错觉。
2. **接或摘**：`export-chat.ts` / `ExportView.tsx` 要么接到消息菜单上，要么删；`ProjectTerminalDock` 的调用点要么做出来，要么从两个页面摘掉（现在是渲染了个 `null`）。
3. **补注释**：`clearSessionPromptSnapshot` 空实现要写明「快照机制未迁移，此处为占位」，否则 16 个调用点会让人以为它在工作。
4. **降级为注释**：`session-scoped-agent-state` 的桩留着没问题，但建议在注释里点明「性能优化待做，功能由全局 store 兜底」。

顺便把「TODO 数」从任何质量指标里删掉，这项目不适用（大小写不敏感地数 `todo` 会数出 253 个，绝大多数是 `sessionTodo` 这类业务标识符）。

### R10 Tauri 线未产品化（低，已决策）

不是缺陷，是范围。要产品化得把输入注入、截图、发布链整体重写，这笔账在 S-306 里算过：赚体积、赔系统能力。

---

## 14. 上手路径与排查入口

**第一次跑**：

```powershell
npm install
npm run dev:full        # 编 C# Worker + Electron dev
```

**只想动前端**：`npx vite --config electron.vite.config.ts`。
**换壳线**：`npm run dev:tauri`（首次 cargo 拉依赖很久）。
**打包**：`npm run pack:installer:full`（AOT Worker + 前端 + NSIS）。

**排查先看这三处**：

| 症状 | 先看 |
|---|---|
| 界面没反应 / 白屏 | `~/.wishful-claw-dev/logs/<日期>.log` 的 `[renderer]` |
| Agent 不回复 / 工具不执行 | 同日志的 `[worker]` 与 `[ipc]` 条目；`[Worker] spawn` 是否打出 |
| 数据不对 / 会话丢 | 确认数据根：dev 与打包版是两份，别互相解释（`data-storage.md`） |

**改代码前必读**：`AGENTS.md` 的「分层约定」「AOT 编译规范」「大文件拆分」「协作纪律」。尤其协作纪律——讨论态不许改码，这条踩过坑。

---

## 附录：统计口径与命令

所有数字均可用下面这一条命令复现（仓库根目录，Node ≥ 20，无需依赖）：

```bash
node -e "const fs=require('fs'),p=require('path');const skip=new Set(['node_modules','obj','bin']);const walk=(d,o=[])=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){if(skip.has(e.name))continue;const q=p.join(d,e.name);e.isDirectory()?walk(q,o):o.push(q)}return o};const st=(fl)=>{let L=0,b=[];for(const f of fl){const n=fs.readFileSync(f,'utf8').split(/\r?\n/).length;L+=n;if(n>500)b.push([n,f])}return{c:fl.length,L,b}};const ts=['.ts','.tsx'],cs=['.cs'];const all=walk('src');const t=st(all.filter(f=>ts.includes(p.extname(f)))),c=st(all.filter(f=>cs.includes(p.extname(f))));console.log('TS',t.c,t.L,'>500',t.b.length);console.log('CS',c.c,c.L,'>500',c.b.length);console.log('TODO',all.filter(f=>/\.(ts|tsx|cs|rs)$/.test(f)).reduce((n,f)=>n+(fs.readFileSync(f,'utf8').match(/TODO|FIXME|HACK/g)||[]).length,0));"
```

其余几条用 PowerShell 更顺手：

```powershell
# TS 测试程序 / C# 回归项目
(Get-ChildItem tests -Recurse -File -Include program.ts,program.mjs).Count       # 90
(Get-ChildItem tests -Directory | Where-Object { $_.Name -like '*RegressionTests' }).Count  # 31

# 「500 行豁免」声明文件数
(Select-String -Path (Get-ChildItem src -Recurse -File -Include *.ts,*.tsx,*.cs).FullName -Pattern '500\s*行豁免').Count  # 49

# IPC 注册点（出现次数，含定义与 import 处，所以标「≈」）
$t = (Get-ChildItem src -Recurse -File -Include *.ts,*.tsx).FullName
(Select-String -Path $t -Pattern 'registerMessagePackHandler').Count  # 314
```

**口径说明**：

- 行数是**物理行**（含空行、含注释），和编辑器左侧行号一致。注意 PowerShell 的 `Measure-Object -Line` 会跳过空行，用它量 TS 得 185,665 而不是 204,488——两个数都对，只是口径不同，本文统一用物理行。
- TS 统计 `src/main` `src/preload` `src/renderer` `src/shared`，排除 `node_modules`；C# 统计 `src/runtime`，排除 `obj/` `bin/`。
- 「C# 工具 Provider 25」只数 `Tools/Providers` 目录；内置 executor（File / Search / Shell / Memory / Task 等）另计。
- `TODO/FIXME/HACK` **大小写敏感**地数（9 处）。不敏感地数会得到 253，里面绝大多数是 `sessionTodo`、`todos` 这类业务标识符，别当技术债。

---

*本文基于 2026-11-04 工作树快照。代码结构一变，第 2、5、10 节的数字就要重跑附录命令校准。*
