# Wishful Work 全面分析（2026-11-10）

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> 分析时间：**2026-11-10 11:41 – 12:10**｜分支 `dev/t3-iter-3`｜HEAD `db38670`｜版本 `1.0.6`
> 分析对象：`D:\claw\wishful-work`（本仓），对照主仓 `D:\claw\wishful-claw`
> 方法：**全部数字来自正在运行的 dev 壳实测**（PID 10008，CDP 9334），不引用旧文档结论。
> 性质标注：**【实测】** 有命令输出、**【源码】** 逐行核对、**【推断】** 未验证。

---

> ## ⚠️ 勘误（2026-11-10 14:30，本节数字已被覆盖）
>
> **§0 与 §5 里的 193/110/72/11/61 全部作废。** 那一版的探针有三处判据混账，
> 详见 `docs/plans/t3-iter-3/requirements/T-228.md` 第八节：
>
> | 漏洞 | 后果 |
> |---|---|
> | 裸 `not found` 吃掉 `Connection not found` | 5 条 SSH 通道虚报缺口 |
> | 55 条事件通道被当调用请求打 | 34 条虚报缺口 |
> | 副作用黑名单不进 `caller-report` | `process:kill` 等 19 条「真坏了」的通道从统计消失 |
>
> **修正后的账（同一台 dev 壳重跑，333 条平账）：**
>
> | 类别 | 数量 |
> |---|---:|
> | 声明总数 | 333 |
> | 有正常响应 | **196** |
> | 事件通道（单向推送，无 invoke 落点） | 41 |
> | 副作用跳过（需人工验证） | 25 |
> | 参数/环境不满足（通道在，不是缺陷） | 24 |
> | **真缺口** | **47** |
>
> 真缺口 47 条里，**4 条有真实调用方**、43 条是零调用方死名字；
> 另有 **19 条「未判定但有调用方」**（被黑名单挡住，含 `process:*`、`terminal:*`、`fs:*`）。
> **源码复核后真实待修面 ≈ 6 条**（见 §5.2：19 条未判定里 17 条是活的）。
>
> 同轮修掉 **T-229**（15 条渠道平台工具正向入口），有响应 188 → 196，未知 101 → 47。

---

## 0. 结论先行

**壳成了，但不是干净的那种成。** 主窗口能日常用，六条主链全通；剩下的账分两类，性质完全不同：

| 类别 | 数量 | 性质 |
|---|---:|---|
| 通道声明总数 | 333 | `channels.ts` 里的名字 |
| 有正常响应 | **196** | 调用返回了业务数据或预期的参数校验错 |
| 事件通道 | **41** | 壳→渲染层单向推送，没有 invoke 落点 |
| 副作用跳过 | **25** | 探针不敢打，需人工验证或源码核对 |
| 参数/环境不满足 | **24** | 通道**在**，只是空参调用被拒 —— **不是缺陷** |
| 真缺口 | **47** | 桥里确实没有落点 |

**47 条真缺口里，只有 4 条有真实调用方，43 条是零调用方的死名字。**

> 上表是 2026-11-10 15:xx 定稿口径（原版写 193/110/72/11/61，第二次写 9/38，均已作废，见顶部勘误）。
> **47 / 4 / 43 三个数已两次采样一致，可以当常量引用。**

旧文档 `project-analysis-2026-11-09.md` §0 写「缺口 161（46 条有真实调用方）」，
把「登记过但没人调用」的通道也算成了可用性缺陷，**高估约 4 倍**。

| 维度 | 现状 | 判定 |
|---|---|---|
| Electron 退场 | 0 依赖、0 处 `import 'electron'` | ✅ |
| WebView 引擎 | WebView2（`webview2-com 0.39.1`） | ✅ |
| 六条主链 | 全通（`six-chains-runtime.mjs` 26/26） | ✅ |
| 数据库 | 6 项目 / 58 会话，读写正常 | ✅ |
| 渠道平台工具 | 15 条正向入口已接通（T-229） | ✅ |
| 内存 | 全树 8 进程 **976.5 MB**（不含 dev vite） | 🟡 无暴涨，但基数偏高 |
| 真缺口 | 47 条中 **4 条**有调用方 | 🟡 边界功能 |
| 硬骨头 | `process:*`（主仓同样没实现）、SSH 文件树写 | 🔴 见 §8 |

**一句话**：能当主力用，但先别指望后台进程面板和 SSH 远程文件编辑。
斜杠命令（`commands:load`）已确认**主仓同样未实现**，不属「补齐已有功能」，见 T-226。

---

## 1. 项目定位与仓间关系

本仓是主仓的实验分支，目标只有两个：**跑通 Tauri（Rust）壳**、**解决内存问题**。

| 项 | 主仓 `wishful-claw` | 本仓 `wishful-work` |
|---|---|---|
| Electron 壳 | 在用 | **已完全移除** |
| 壳实现 | `src/main`（TypeScript） | `src/tauri`（Rust） |
| 产品名 | Wishful Claw | **Wishful Work** |
| 渲染层 | 同一套 | 同一套（775 个 ts/tsx） |
| 数据目录 | `~/.wishful-claw` | `~/.wishful-work`（dev：`~/.wishful-work-dev`） |
| 需求前缀 | `S-` | **`T-`**（三位补零） |
| 分支 | `dev/*` | `dev/t3-iter-N` |
| 远程 | `wishful-73/wishful-claw` | `wishful-73/wishful-work`（**GitHub 404**） |

### 1.1 命名遗留

用户原话：「为什么叫 shell-tauri 是我当时不太理解的，我希望给我改名叫 tauri 就行」。
当前目录已经是 `src/tauri`，**没有 `shell-tauri` 残留**。`src/tauri/src/` 下模块命名也干净
（`main.rs` / `bridge.rs` / `pane.rs` / `brand.rs` / `updater.rs` / `single_instance.rs` 等 71 个 `.rs`）。

### 1.2 远程仓库是空的

```
git remote origin = https://github.com/wishful-73/wishful-work.git   → 404
git ls-remote --heads origin                                          → 失败
```

用户 11-10 09:37 已明确：「发布源头走 GitHub releases，本仓的源头」，并补充「本仓因为是私有的，
所以发布可以暂时不用操心，只需要本地打包就行了」。**更新签名链路因此挂起**，见 §9.2。

---

## 2. 架构分层

四层，边界清楚：

```
┌─────────────────────────────────────────────────────────┐
│  Rust 壳  src/tauri/          71 文件 / 24 247 行        │
│  窗口、托盘、单实例、WebView2 宿主、IPC 路由、更新器      │
└───────────────────────┬─────────────────────────────────┘
                        │ postMessage / WebView2 消息
┌───────────────────────▼─────────────────────────────────┐
│  渲染层  src/renderer/src/    775 文件 / 138 948 行       │
│  React 界面、stores、IPC 客户端（333 通道声明）           │
└───────────────────────┬─────────────────────────────────┘
                        │ MessagePack over sidecar
        ┌───────────────┴───────────────┐
        ▼                               ▼
┌──────────────────┐         ┌────────────────────────┐
│ sidecar          │         │ C# runtime             │
│ 6 文件           │         │ 478 文件 / 68 807 行    │
│ 178 489 行       │         │ agent、工具、记忆、DB   │
│ ssh/terminal 等  │         │ WishfulClaw.Worker.exe │
└──────────────────┘         └────────────────────────┘
```

**【实测】四层规模**

| 层 | 文件 | 行数 | 备注 |
|---|---:|---:|---|
| Rust 壳 | 71 | 24 247 | 含 `launcher/`、`es/`、`file_search/` |
| 渲染层 | 775 | 138 948 | `.ts` + `.tsx` |
| C# runtime | 478 | 68 807 | `.cs` |
| sidecar | 6 | 178 489 | `.mjs`，单文件极厚（`runtime.mjs` 为主） |

**注意**：sidecar 用 6 个文件写了 17.8 万行，是所有层里密度最高的。这层出问题时定位成本最高，
因为它没有类型、没有编译期检查，且是 `ssh` / `terminal` 的实现承载方。

---

## 3. 功能对等现状

### 3.1 已实测通过（本轮）

`scripts/probes/six-chains-runtime.mjs 9334` → **26/26 全通过**。

| 域 | 通道 | 结果 |
|---|---|---|
| `terminal` | `terminal:create` | ✅ 返回 `term-7460918d-…`，`powershell.exe` |
| `terminal` | `terminal:list` | ✅ 带 buffer |
| `ssh` | `ssh:connection:list` | ✅ 返回连接数组 |
| `mcp` | `mcp:list` | ✅ `[]` |
| `mcp` | `connect` / `status` / `list-tools` / `call-tool` | ✅ **端到端通**，见 §3.3 |
| `extension` | `extension:list` | ✅ |
| `plugin` | `plugin:list` | ✅ |
| `skills` | `skills:list` | ✅ |
| `launcher` | `get-config` / `get-recent` / `search` | ✅ 搜到 Google Chrome |
| `file-search` | `file-search:query {keyword:'chr'}` | ✅ 真实文件命中 |
| `prompts` / `agents` | `prompts:list` / `agents:list` | ✅ `[]` |
| `db` | `db/projects-list` / `db/sessions-list` | ✅ 6 项目 / 58 会话 |

### 3.2 辅助子系统

| 子系统 | 代码位置 | 状态 |
|---|---|---|
| 快捷启动 | `src/tauri/src/launcher/` + `src/renderer/src/launcher/` | ✅ 实测可用 |
| 文件搜索 | `src/tauri/src/launcher/file_search/`（含 `es/` 探测） | ✅ 实测可用 |
| 剪贴板增强 | 壳内面板 + 快捷键 | ✅ 已迁（真机快捷键未手验） |
| 终端面板 | `components/terminal/BottomTerminalDock.tsx`、`LocalTerminal.tsx` | ✅ 组件在，通道通 |
| SSH 面板 | `components/settings/SshPanel.tsx`、`SshConnectionDialog.tsx` | ✅ **组件存在** |
| SSH 终端 | `components/terminal/AgentSshTerminal.tsx` | ✅ 组件存在 |

### 3.3 MCP 运行时层：端到端已通（T-232，本轮新验）

之前一直是盲区 —— `mcp:list` 能返回，但**「能连 / 能列工具 / 能调工具」从来没验过**。
卡在「本机没有 MCP server」，网上下载又要联网 + 引外部依赖。

**换思路解决**：MCP 就是 JSON-RPC over stdio，手写 90 行最小 server 就能验完。
新增 `scripts/probes/mcp-echo-server.mjs`（零依赖），先脱壳自测协议合规，再接壳。

| 步骤 | 通道 | 结果 |
|---|---|---|
| 连接 | `mcp:connect` | ✅ `{"success":true}` |
| 状态 | `mcp:status` | ✅ `"connected"` |
| 列工具 | `mcp:list-tools` | ✅ 2 个工具，`inputSchema` 完整 |
| 调工具 | `mcp:call-tool add(2,40)` | ✅ `42` |
| 调工具 | `mcp:call-tool echo('hello')` | ✅ `hello` |
| 断开 / 删除 | `mcp:disconnect` / `mcp:remove` | ✅ 子进程回收，`list` 回到 `[]` |

**反向验证也做了**：用 `cmd /c echo`（不是 MCP server）得到
`MCP error -32000: Connection closed` —— 这个**失败**恰好证明链路是真的
（真起进程、真发 `initialize`、对方不合规就如实报错），不是硬编码返回 `connected`。

**未覆盖**：`sse` / `streamable-http` 传输、`read-resource`、`get-prompt`、
`refresh-capabilities`。属覆盖广度，不是能力缺失。详见 `requirements/T-232.md`。

---

## 4. 本轮推翻的旧结论（重要）

旧文档有两条判断与源码/实测不符，**必须改正，否则会误导后续排期**。

### 4.1 ❌「SSH 28 条无 UI 入口」→ 错

**旧文档原文**（`project-analysis-2026-11-09.md` L184）：

> 「这 44 条里 33 条是 `ssh:*`(28) + `terminal:*`(5)，都因为本仓没有 SSH 面板和终端面板入口。」

`tauri-parity-audit.md` L392 同样写：

> 「SSH 28 条、终端 5 条本仓**根本没有 UI 入口**，补了也没地方点。」

**【源码】实际组件全在**：

```
src/renderer/src/components/settings/SshPanel.tsx
src/renderer/src/components/settings/SshConnectionDialog.tsx
src/renderer/src/components/terminal/AgentSshTerminal.tsx
src/renderer/src/components/terminal/BottomTerminalDock.tsx
src/renderer/src/components/terminal/LocalTerminal.tsx
src/renderer/src/stores/ssh-store.ts
```

**【实测】SSH 通道的错误全是「参数不对」，不是「通道不存在」**：

| 通道 | 返回 | 判读 |
|---|---|---|
| `ssh:connection:update` | `id is required` | ✅ 通道在，缺参数 |
| `ssh:connection:delete` | `id is required` | ✅ 通道在，缺参数 |
| `ssh:fs:mkdir` / `delete` / `move` / `write-file` | `Connection not found` | ✅ 通道在，连接 ID 无效 |
| `ssh:connection:get-secrets` | sidecar 未实现方法 | ❌ 真缺 |
| `ssh:exec-output` | sidecar 未实现方法 | ❌ 真缺（事件类） |
| `ssh:fs:upload:events` | sidecar 未实现方法 | ❌ 真缺（事件类） |
| `ssh-window:open` | 壳侧无实现 | ❌ 真缺 |

**结论**：SSH 的账不是 28 条，是 **4 条**（3 条事件 + 1 条窗口）。

### 4.2 ❌「缺口 161 / 46 条有调用方」→ 数字口径错

**旧文档 §0**：`204 / 365 = 55.9%`，缺口 161，46 条有真实调用方。

**【实测】重算（11-10 15:xx 定稿）**：

```
声明总数           333   (channels.ts)
有正常响应         196   = 58.9%
跳过（副作用黑名单）  25
事件通道（非 invoke） 41
真缺口              47
参数校验失败        24
                        ────
平账              333
```

**平账校验**：196 + 25 + 41 + 47 + 24 = 333 ✅

**抖动说明**：两次采样分别得到「有响应 196 / 参数失败 24」与「194 / 26」，
差的是一条 `git:*` 通道 —— 它依赖真实仓库状态，空参调用偶尔能过。
**结论不受影响**：真缺口恒为 47，「有调用方 4 / 零调用方 43」两次完全一致。
引用这些数字时请当成「某次采样值」，不要当成常量。

> **⚠️ 与 11-09 版数字（110 缺口 / 72 真缺口 / 11 有调用方）的差异来自判据修复，不是功能变化。**
> 下面三条修复都是**探针自身缺陷**，修完数字才落到 47：
>
> 1. **`UNKNOWN` 正则裸 `not found` 吃掉业务错误** —— `Connection not found` 被判成「通道没实现」，
>    虚报 5 条 `ssh:fs:*` 缺口。已加 `NON_EXISTENT_OBJECT` 前置剔除。
> 2. **事件通道被当成 invoke 缺口** —— 41 条事件走 invoke 必然失败。已按
>    `MESSAGEPACK_EVENT_CHANNELS` 单独记入 `events` 字段，不算缺口。
> 3. **`caller-report` 用 `invokeSet` 正向过滤** —— 把 `seedance-video:*`（3 条）和
>    `ssh:connection:get-secrets`（1 条）**真缺口**滤掉了，因为它们既不在 invoke 表也不是事件。
>    已改成负向判据（排除 event/send）。**负向判据比正向判据安全**。

47 条真缺口按调用方分类（脚本 `scripts/probes/caller-report.mjs`）：

| 分类 | 条数 | 含义 |
|---|---:|---|
| **有调用方** | **4** | 用户点得到，点了会坏 → 真缺陷 |
| 零调用方 | 43 | 只在 `channels.ts` 登记，全仓无调用点 → 死名字 |

**另有 25 条「未判定」**（被探针副作用黑名单跳过，没敢真执行）：有调用方 19、零调用方 6。
这批**不是缺口**，是没验过 —— 源码核对下来多数是活的（见 §5.2）。

分母也不同：旧文档用 365（`MESSAGEPACK_INVOKE_CHANNELS` 351 + 事件 55 混算），
本轮的 333 是**渲染层实际声明的通道数**（`channels.ts`），口径更硬。

### 4.3 ✅ 「launcher / file-search 没实现」→ 曾误判，已纠正

上一轮探针曾用错通道名（`launcher/search` 而非 `launcher:search`），得出「未实现」的结论。
**实为探针缺陷**，纠正后 `launcher:search` 搜到 Google Chrome、`file-search:query` 返回真实文件。
本条已写进 `tauri-parity-audit.md`，此处只作留痕：**通道冒号式 vs 斜杠式是历史坑**。

| 形态 | 用途 |
|---|---|
| `ssh:connection:list` | 渲染层调用的通道名 |
| `ssh/connection/list` | sidecar 方法表键（斜杠式） |

**探针写错任何一种，都会得到「未实现」的假结论。**

---

## 5. 真缺口清单（4 条有调用方）

这 4 条是**唯一确定会直接影响用户**的缺口：

| # | 通道 | 调用方 | 影响 | 严重度 |
|---|---|---|---|---:|
| 1 | `commands:load` | `lib/commands/command-loader.ts:32` | **斜杠命令列表空** | 🟠 P1 |
| 2 | `process:list` | `agent-store/slices/background-process-slice.ts:73` | 进程面板空 | 🟠 P1 |
| 3 | `browser:clear-cookies` | `settings/AppPluginPanel.tsx` | 设置页清 cookie 无反应 | 🟡 P2 |
| 4 | `browser:import-cookies` | `settings/AppPluginPanel.tsx` | 设置页导入 cookie 无反应 | 🟡 P2 |

**`process:*` 是主仓继承的，不是本仓漏迁。** 查主仓 `D:\claw\wishful-claw` 全树：
`process:spawn/kill/write/status/list/output` 只有 `channels.ts` 声明 + 渲染层调用，
`src/main/**` 里**零 handler**，`src/runtime/**/*.cs` 里也**零 `process/` 方法**。
⇒ 主仓本来就没有这套 handler，本仓 Tauri 壳是「照抄了调用方、没人接」的同一个坑。

**`commands:load` 同理**：主仓 `src/renderer/src/lib/commands/` 只有
`command-loader.ts`(1600B) + `system-command.ts`(3246B)，都是前端封装，无后端实现。
详见 `requirements/T-226.md`（已降级 P2）。

### 5.1 43 条零调用方（记账即可，不必排期）

这些名字在 `channels.ts` 里登记了，但**全仓搜不到任何调用点**。补了也没有 UI 能触发：

```
sync:*            7 条   config:get / config:set / providers:list / connection:test / status / run / conflicts:resolve
plugin:sessions:* 7 条   list / messages / create / clear / delete / rename / find-by-chat
souls:*           6 条   builtin-list / market-list / categories / download-remote / get-target-paths / install
plugin:stream:*   4 条   start / update / append / finish
commands:manage-* 4 条   list / read / create / save
agents:manage-*   3 条   list / read / save
seedance-video:*  3 条   start / cancel / job-update
process:*         2 条   spawn / status
migration:*       2 条   preview / apply
session-window:*  2 条   open / focus-if-open
其它              3 条   fs:import-profile-avatar / shell:exec / notify:session
```

**判读**：`souls:*`、`sync:*`、`migration:*`、`commands:manage-*`、`agents:manage-*` 在渲染层
**只有常量定义、无调用点** —— 属于历史遗留的死声明。`IPC.SHELL_EXEC` 同理。

### 5.2 未判定 25 条（探针跳过了，源码核对后多数是活的）

探针把这些加进了副作用黑名单，**没敢真执行**（怕弹窗 / 改盘 / 杀进程）。
逐条查壳侧源码，结论如下：

| 通道 | 壳侧落点 | 判定 |
|---|---|---|
| `fs:write-file` / `-binary` | `fs.rs:113` / `fs.rs:120` | ✅ 真实现 |
| `fs:mkdir` / `delete` / `move` | `fs.rs:116` / `:117` / `:118` | ✅ 真实现 |
| `fs:select-file` / `-folder` / `-save-file` | `dialog.rs:28` / `:57` / `:75` | ✅ 真实现（真弹窗） |
| `fs:watch-dir` / `fs:watch-file` | `fs.rs:718` / `fs.rs:766` | ✅ 真实现 |
| `terminal:create` / `input` / `kill` | `terminal.rs:43` 前缀转发 → sidecar | ✅ 真实现 |
| `shell:abort` | `bridge.rs:184` → `shell/abort` | ✅ 真实现 |
| `extension:install-from-folder` | `bridge.rs:259` | ✅ 真实现 |
| `image:persist-generated` | `image.rs:39` | ✅ 真实现 |
| `process:kill` / `process:write` | **无字面量，无 worker 方法** | ❌ 真缺口 |
| `process:output` | `events.rs:46` 仅事件名注册 | ⚪ 事件，非 invoke |

**⇒ 25 条里 19 条有调用方的部分，实际上 17 条是活的**，只有 `process:kill` / `process:write`
 是真缺口（和 `process:list` 同一个根因）。

> **「需要修的总面 = 23 条」这个数字是保守上限**：它把 19 条未判定全按坏的算。
> 源码核对后真实待修面 ≈ **6 条**（4 条确定缺口 + `process:kill` + `process:write`）。

### 5.3 已修复：`plugin:feishu:*` / `plugin:weixin:*` 14 条（T-229）

上一版把它们算在 61 条零调用方里，**是误判**：它们不是没实现，是**实现了但正向入口没接**。

`channel.rs::is_channel_tool()` 只在 `reverse.rs:266`（worker→壳→sidecar 反向链路）被调用；
正向 `channel::handle` 分发入口**没有对应分支**，14 条 `plugin:feishu:*` / `plugin:weixin:*`
全部掉进 `bridge.rs` 兜底猜测。修法是在 `channel.rs` 补一条分支调用已有的
`runtime_channel_tool()`。**修复后 15 条全部 ✅ 有响应**，详见 `requirements/T-229.md`。

### 5.4 24 条「参数校验失败」——不是缺陷

空参调用被参数校验拒掉，通道本身是通的：

| 域 | 条数 | 典型返回 |
|---|---:|---|
| `fs` | 12 | 路径不存在 |
| `git` | 8 ~ 9 | 非 git 仓库（**唯一抖动项**，依赖真实仓库状态） |
| `shell` | 5 | 缺 command |
| `ssh` | 2 | `Connection not found` |
| `settings` | 1 | 缺键 |
| `ai-provider` | 1 | 缺 provider |

**别把这批算进缺口**，否则数字会虚高。

---

## 6. 内存现状

### 6.1 全树快照【实测 12:05】

壳 PID 10008，dev 模式，含 vite：

| PID | 进程 | 类型 | WS |
|---:|---|---|---:|
| 10008 | `wishful-work.exe` | 主进程 | 141.9 MB |
| 7296 | `WishfulClaw.Worker.exe` | C# runtime | 99.8 MB |
| 11652 | `msedgewebview2.exe` | **renderer** | **381.1 MB** |
| 34168 | `msedgewebview2.exe` | browser | 146.6 MB |
| 9156 | `msedgewebview2.exe` | gpu-process | 137.9 MB |
| 24128 | `msedgewebview2.exe` | utility | 39.4 MB |
| 11776 | `msedgewebview2.exe` | utility | 20.1 MB |
| 18644 | `msedgewebview2.exe` | crashpad | 9.7 MB |
| 23564 | `node.exe` | **dev vite**（打包版没有） | 141.9 MB |

**合计**：不含 vite **976.5 MB**；含 vite 1 118.4 MB。

### 6.2 大头是 webview2 renderer，不是我们的代码

`381.1 MB` 占全树 **39%**。主进程只有 141.9 MB，worker 99.8 MB。
这和 11-05 的结论一致：**渲染层才是内存主战场**，不是 worker。

### 6.3 worker 无泄漏【实测】

连续两次采样（间隔约 1 分钟）：

| 时刻 | managed | totalAllocated | recycled = alloc − managed |
|---|---:|---:|---:|
| 12:04 | 27.2 MB | 305.1 MB | 277.9 MB |
| 12:05 | 27.7 MB | 305.6 MB | 277.9 MB |

**`recycled` 一字节没动 ⇒ 无泄漏。** 判据按 11-09 修订版：只看 `recycled`，
`managed` 只涨不跌是常态，不能当泄漏证据。

LOH 25.0 MB / frag 5.1 MB，`sessions=1`。对比 11-05 那天的 `frag=406.7 MB`，**没有复现**。

### 6.4 用户报的「2-4G 几分钟上去」

用户 11-05 原话：「之前是放反复截图和读图，然后就暴涨了」。

**【实测】`stress-screenshot.mjs --rounds 40`（11-07 已验证）**：heap 69.0 → 68.9 MB（净 **-0.1**），
renderer 218 → 212 回落，截图后 LOH 1.8 MB / frag 3.9 MB。

**这条链路当前复现不出来。** 但不能说已根治 —— 用户当时的场景是真实长挂机，
而我跑的是 40 轮压测。**判定：未复现，非已修复。**

---

## 7. 代码质量观察

### 7.1 格式化规范（T-220 已收口）

- BOM：85 个已清
- 混合换行：16 处已清
- `check-mojibake.mjs`：2 598 文件通过

### 7.2 质量基线【实测】

| 检查项 | 结果 |
|---|---|
| `npm test -- --ts-only` | 81/81 |
| `cargo test`（`src/tauri`） | 482 passed / 0 failed / 1 ignored |
| `dotnet build src/runtime/WishfulClaw.sln -c Debug` | 0 error |
| `check-doc-ids.mjs` | 222 编号 / 缺失 0 |

**基线是干净的。** 这是能持续迭代的前提。

### 7.3 已知的结构性欠债

| 项 | 说明 |
|---|---|
| `sidecar` 单文件过厚 | 6 文件 17.8 万行，无类型、无编译期检查 |
| 文档死链 | `docs/archive/main-repo/*` 与 `docs/PROGRESS.md ./[通道]` |
| `src/main` 已删 | 两个旧探针因此 ENOENT（`ipc-main-coverage.mjs`） |
| 探针判据错 | `scripts/probes/ipc-runtime-gap.mjs` 以 worker 有无方法为判据，把壳侧自实现全判成缺口，**不可信** |

**`ipc-runtime-gap.mjs` 必须废弃或重写** —— 它会持续产出假缺口，是旧文档数字虚高的源头之一。

---

## 8. 硬骨头（真正需要动手的）

### 8.1 P1：`commands:load` 整链缺失（**主仓同样没有**）

`lib/commands/command-loader.ts:32` 调用，但壳侧与 C# 侧**都无注册**：

```
Grep 'commands/load' in src/runtime  → 无匹配
Grep 'PROCESS_|commands:load' in 主仓 src/main → 无匹配
```

`commands:list` 返回 `[]` 是**兜底值**，不是空数据。用户打字 `/` 看到的是
`use-slash-commands.ts:126` 的 `Promise.all([listCommands(), loadSkills()])` 里
**skills 兜底的那部分**，所以菜单不会全空 —— 这也是为什么一直没人发现命令项是空的。

**降级理由**：主仓 `src/renderer/src/lib/commands/` 只有 `command-loader.ts`(1600B) +
`system-command.ts`(3246B)，都是前端封装。这不是「本仓漏迁」，是上游就没有。
见 `requirements/T-226.md` 第八节，状态 **P0 → ⏸ 暂缓（P2）**。

### 8.2 P1：`process:*` 系列（**主仓同样没有**）

`process:kill` / `list` / `write` / `status` / `spawn` 在 `background-process-slice.ts`
有调用点，但**壳侧零字面量、worker 侧零 `process/` 方法**。

查主仓同树：`channels.ts` 有 6 条声明、`background-process-slice.ts` 有调用，
但 `src/main/**` **零 handler**、`src/runtime/**/*.cs` **零方法**。
⇒ **这套 handler 从来没被实现过**，不是本仓漏迁。

这与已修的 T-224（停止进程死锁）容易混：T-224 修的是 `shell:abort` 的槽位自锁，
**agent 真正执行 shell 走的是 `shell:*` 那条路，是通的**。
`process:*` 是另一套「后台进程面板」的接口，面板本身是空的。

### 8.3 ✅ 已澄清：SSH 文件树写操作**不是缺口**

上一版把 `ssh:fs:write-file` / `-binary` / `mkdir` / `delete` / `move` 列进 P1，
**是探针误判**。判据修复后（`Connection not found` 不再算「未实现」），
这 15 条 `ssh:fs:*` 全部 `✅ 有响应`，`src/host/ssh/ssh-fs-handlers.ts` 全注册。
报错只是缺 `connectionId`，属参数问题。

### 8.4 已修（本轮提交 `db38670`）

| 需求 | 内容 |
|---|---|
| T-223 | 队列丢图：`chat-store/index.ts` 入队处补 `extractEditableImages` |
| T-224 | 停止进程死锁：`LocalIpcWorkerServer.cs:236` 控制类请求插队，不进 `dispatchSlots` |
| T-229 | 渠道工具正向入口：`channel.rs::handle` 补 `runtime_channel_tool` 分支 |

**T-224 遗留**：只在空载测了 8 ms 返回，**满槽位场景未实证**。

---

## 9. 风险清单

### 9.1 壳崩溃：非必现单次异常

11-10 01:59 曾观察到 2 秒退出（`0xc0000005` / `0xc0000374`），
但随后 `npm run dev:tauri -- --no-build` 实跑 **PID 23592 存活 169 s+**，
日志打满 `startup +120s`、`启动打点结束（+120s 内未崩溃）`。

**判定**：**非必现**。`.wishful-claw/dumps` 为空。
`0xc0000374` 是 fastfail，本来就不产 dump（`startup_trace.rs` 头注释已写明）。

**可疑点（未证实）**：

- `main.rs:711` T-061「最小化期间冻结 WebView2 bounds」的 `SetWindowSubclass`（`SUBCLASS_ID = 0x060_061`，`main.rs:744`）
- `clear_stale_hover` 的 `EnumChildWindows` + `find_render_host`（`main.rs:830-846`，`GetClassNameW` CAP=64）
- `main.rs:908-922` 的 `SC_RESTORE` / `WM_SIZE` 分支

T-185 曾修 `GetClassNameW` 越界读（`480b9e5`），T-062 引入 hover 清理（`6b1631c`）。
**`unsafe` 计数**：main.rs 9 / pane.rs 6 / single_instance.rs 4 / login_item.rs 2 / brand.rs 1 / memory.rs 1 / memory_organization.rs 1。
main.rs 行号：753 / 756 / 767 / 783 / 788 / 825 / 826 / 864 / 978。

### 9.2 更新签名链路挂起

- 私钥目录 `D:\claw\wishful-work\.wishful-claw\updater\wishful-work.key`（`.wishful-claw/*` 在 `.gitignore` 内）
- `npx tauri signer generate` 踩坑：`--password ""` 报 `a value is required`，须写 `--password=`
- `scripts/build-tauri.mjs` 已改成「有私钥才签、无则跳过」，未签名构建不会变红
- **阻塞点**：GitHub 仓库 404，没有 release 源头

用户已说发布暂不操心，**本项可长期挂起**。

### 9.3 dev / 正式数据目录混淆

用户 11-05 明确要求：「需要固化成启动 dev 测试这些就不会出现弄到正式库，不能老是认错又犯错」。

当前约束：

- dev 数据目录 `C:\Users\龚翼\.wishful-work-dev`
- 正式 `.wishful-work`
- 环境变量：`WISHFULCLAW_DATA_DIR`、`WISHFULCLAW_INSTANCE_KIND`
- **启动验证实例前需清空这两个变量**
- 约定命令 `npm run dev:tauri`，**不允许手敲个性化命令**

### 9.4 CDP 端口只能靠环境变量

```
WISHFUL_CLAW_CDP_PORT
```

Rust 侧 `webview_env.rs` 是**唯一来源**。命令行传 `--remote-debugging-port` **会被忽略**。

**事故记录**：2026-11-09 `0x8007139F` —— 主窗口与剪贴板面板参数不一致就建不出窗口。

端口分配：打包版 **9336**，dev 壳 **9334**，vite **5273**。

---

## 10. 推进优先级建议

按「用户能不能真用起来」排序，不按缺口数量排：

| 顺序 | 事项 | 理由 |
|---:|---|---|
| 1 | 真机手点四项 | 渠道扫码 / 终端 / 托盘 / 剪贴板快捷键 —— **探针替代不了手验** |
| 2 | 带会话 4 小时挂机 | 验 T-040 闲置淘汰（2 小时 + 上限 8 条）是否真触发 |
| 3 | `commands:load`（P2） | 主仓同样没有，不算漏迁；`/` 菜单有 skills 兜底，不阻塞 |
| 4 | `process:*` 系列（P2） | 主仓同样没有，面板本来就空；**不要和 `shell:abort` 混为一谈** |
| 5 | 废掉 `ipc-runtime-gap.mjs` | 它产假缺口，会持续误导排期 |
| 6 | 语音出站（主仓 S-352） | 需飞书 opus / 微信 silk 真凭据，盲改等于交假功能 |

**已从排期移除**：

- **SSH 文件树写操作 5 条** —— 判据修复后确认是**活的**（§8.3），虚报。
- **61 → 43 条零调用方通道** —— 补了没入口，记账即可。
- **Codegraph 接入** —— 用户 11-09 已定「图谱本身不归我们管」。
- **更新签名** —— 发布链路 GitHub 404，本仓私有暂不做分发。

**真正剩下的硬伤只有 `process:*` 一套**，而它是主仓欠的账，不是壳的问题。

---

## 11. 量具与复现

本仓的「能不能用」必须靠运行态探针回答，静态扫描会骗人。现有工具：

| 探针 | 用途 | 可信度 |
|---|---|---|
| `scripts/probes/six-chains-runtime.mjs 9334` | 六条主链运行态 | ✅ 可信 |
| `scripts/probes/mem-snapshot.mjs 9334` | worker 内存三字段 + LOH | ✅ 可信 |
| `scripts/probes/subsystem-parity-check.mjs` | 子系统对等 | ✅ 可信 |
| `scripts/probes/stress-screenshot.mjs` | 截图链路压测 | ✅ 可信 |
| `scripts/probes/ipc-runtime-gap.mjs` | 「缺口」扫描 | ❌ **不可信，判据错** |
| `scripts/probes/ipc-main-coverage.mjs` | 主进程覆盖 | ❌ **ENOENT，`src/main` 已删** |
| `scripts/probes/caller-report.mjs` | 缺口 × 调用方交叉 | 🆕 本轮新写 |

### 11.0 探针副作用事故（2026-11-10 13:36 修复）

**现象**：用户报「测试打开了一大堆另存为和选择文件夹」。

**核实**：枚举 `wishful-work.exe`（PID 10008）的顶层窗口，抓到 **7 个活着的模态对话框**：

```
vis=True  class=#32770  title=另存为      ×2
vis=True  class=#32770  title=选择文件夹  ×3
vis=True  class=#32770  title=打开        ×1
```

**根因**：`src/tauri/src/dialog.rs` 里 `fs:select-file` / `fs:select-save-file` /
`fs:select-folder` 是**真实实现**（`blocking_pick_file` / `blocking_pick_folder`，
阻塞式原生对话框）。探针把 333 条通道无差别各打一次，这几个一打就弹窗；
跑两轮攒了 7 个，还是模态的，一直挡主窗口。

**修法**：探针加**副作用黑名单**，25 条通道改为「只记账、不实际执行」：

| 类别 | 通道 |
|---|---|
| 原生文件对话框 | `fs:select-file` / `fs:select-save-file` / `fs:select-folder` |
| 写磁盘 | `fs:write-file` / `write-file-binary` / `mkdir` / `delete` / `move` / `watch-*` |
| 真执行 | `shell:exec` / `shell:abort` / `terminal:create` / `terminal:input` / `terminal:kill` |
| 起进程 | `process:spawn` / `kill` / `write` / `output` |
| 开窗口 | `window:capture-region` / `ssh-window:open` / `session-window:open` / `focus-if-open` |
| 装东西 | `extension:install-from-folder` / `image:persist-generated` |

**只读的放行**：`process:list` / `process:status` / `cron:list` / `cron:runs` /
`cron:run-detail` / `browser:emulation-status` —— 整块前缀拉黑会误伤 20 多条可测通道。

**修后实测**：308 条实打 / 25 条跳过 / **跑完零弹窗**。
数字同步变化：未知 110 → 101，其它失败 29 → 19 —— 掉的那 9 条本来就不该测。

**教训**：探针的判据不能只有「有没有响应」。凡是**会让用户看见新窗口、启动新进程、
改动磁盘或数据库**的通道，都必须先归类再决定打不打。这类通道的可用性靠人点一次验，
或者源码核对，不能靠批量打。

### 11.1 探针踩坑（血泪，别重犯）

1. **`taskkill /F /IM xxx.exe /T` 会卡死**（全系统扫名），改按 PID `Stop-Process -Id`，0.4 秒完成
2. PowerShell 不接受 `&` 作命令分隔符：`不允许使用与号(&)`
3. PowerShell `>` 重定向写 **UTF-16 BOM**，`JSON.parse` 报 `Unexpected token '\uFFFD'` → 用 `writeFileSync`
4. 探针每次发消息都覆盖 `ws.onmessage` 会串号 → **必须按 id 用 Map 分发**，每条加单条超时
   （`shell:exec` 会真跑起来挂死，曾 3 次 280–300 s 超时）
5. 探针收**位置参数**：`node scripts\probes\mem-snapshot.mjs 9334`，**不是** `--port`
6. `cdp-eval.mjs` 要 `--expr`：`node scripts\probes\cdp-eval.mjs 9334 --expr "..."`；
   嵌套引号易炸，改用临时 `.mjs` 文件
7. `Select-String` 无 `-Recurse` 参数，用 Grep 工具
8. **长命令必须用常驻终端跑**，别用同步执行阻塞自己（用户 11-10 已明确要求三次）

---

## 12. 附：本轮新增/修正

| 项 | 内容 |
|---|---|
| 新增 | `scripts/probes/caller-report.mjs`（缺口 × 调用方交叉，可复跑） |
| 新写 | 本文档 `docs/project-analysis-2026-11-10.md` |
| 修正 | 旧文档「SSH 28 条无入口」「缺口 161 / 46 有调用方」两条结论（本文 §4） |
| 确认 | 六链 26/26、DB 6 项目 58 会话、worker `recycled` 277.9 MB 两次持平 |

**数据时效**：本文所有实测数字取于 2026-11-10 11:41–12:10，dev 壳 PID 10008。
下一轮复核请重跑 §11 的三条可信探针，别直接引用本文数字。
