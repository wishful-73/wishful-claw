# Wishful Work 全面分析（2026-11-10）

> 分析时间：**2026-11-10 11:41 – 12:10**｜分支 `dev/t3-iter-3`｜HEAD `db38670`｜版本 `1.0.6`
> 分析对象：`D:\claw\wishful-work`（本仓），对照主仓 `D:\claw\wishful-claw`
> 方法：**全部数字来自正在运行的 dev 壳实测**（PID 10008，CDP 9334），不引用旧文档结论。
> 性质标注：**【实测】** 有命令输出、**【源码】** 逐行核对、**【推断】** 未验证。

---

## 0. 结论先行

**壳成了，但不是干净的那种成。** 主窗口能日常用，六条主链全通；剩下的账分两类，性质完全不同：

| 类别 | 数量 | 性质 |
|---|---:|---|
| 通道声明总数 | 333 | `channels.ts` 里的名字 |
| 有正常响应 | **193 ~ 194** | 调用返回了业务数据或预期的参数校验错（**运行时抖动 ±1，见 §5.2**） |
| 壳侧无实现 | **110** | 其中 **72** 条是真 invoke 缺口 |
| 参数/环境不满足 | 30 | 通道**在**，只是空参调用被拒 —— **不是缺陷** |

**72 条真缺口里，只有 11 条有真实调用方，61 条是零调用方的死名字。**

这是本轮最重要的一条校正。旧文档 `project-analysis-2026-11-09.md` §0 写「缺口 161（46 条有真实调用方）」，
把「登记过但没人调用」的通道也算成了可用性缺陷，**高估约 4 倍**。真实影响日常使用的缺口是 **11 条**。

| 维度 | 现状 | 判定 |
|---|---|---|
| Electron 退场 | 0 依赖、0 处 `import 'electron'` | ✅ |
| WebView 引擎 | WebView2（`webview2-com 0.39.1`） | ✅ |
| 六条主链 | 全通（`six-chains-runtime.mjs` 26/26） | ✅ |
| 数据库 | 6 项目 / 58 会话，读写正常 | ✅ |
| 内存 | 全树 8 进程 **976.5 MB**（不含 dev vite） | 🟡 无暴涨，但基数偏高 |
| 真缺口 | 72 条中 **11 条**有调用方 | 🟡 边界功能 |
| 硬骨头 | `commands:load`、`process:*` 4 条、SSH 文件树写操作 | 🔴 见 §8 |

**一句话**：能当主力用，但先别指望斜杠命令、后台进程面板和 SSH 远程文件编辑。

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

**【实测】重算**：

```
声明总数           333   (channels.ts)
有正常响应         193   = 58.0%   ← 相邻两次采样可能 193/194
壳侧无实现         110
其中真 invoke 缺口  72   (排除 34 条实为事件的噪声)
```

**抖动说明**：两次采样分别得到「有响应 193 / 其它失败 30」与「194 / 29」，
差的是一条 `git:*` 通道 —— 它依赖真实仓库状态，空参调用偶尔能过。
**结论不受影响**：真缺口恒为 72，「有调用方 11 / 零调用方 61」两次完全一致。
引用这些数字时请当成「某次采样值」，不要当成常量。

72 条真缺口按调用方分类（脚本 `scripts/probes/caller-report.mjs`，本次新写）：

| 分类 | 条数 | 含义 |
|---|---:|---|
| **有调用方** | **11** | 用户点得到，点了会坏 → 真缺陷 |
| 零调用方 | 61 | 只在 `channels.ts` 登记，全仓无调用点 → 死名字 |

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

## 5. 真缺口清单（11 条有调用方）

这 11 条是**唯一会直接影响用户**的缺口，按严重度排序：

| # | 通道 | 调用方 | 影响 | 严重度 |
|---|---|---|---|---:|
| 1 | `commands:load` | `lib/commands/command-loader.ts:32` | **斜杠命令打不开，静默失败** | 🔴 P0 |
| 2 | `process:kill` | `agent-store/slices/background-process-slice.ts`、`sub-agent-slice.ts` | **无法杀后台进程** | 🔴 P0 |
| 3 | `process:list` | `background-process-slice.ts` | 进程面板空 | 🟠 P1 |
| 4 | `process:write` | `background-process-slice.ts` | 无法向进程写 stdin | 🟠 P1 |
| 5 | `ssh:fs:write-file` | `cowork/use-file-tree-actions.ts`、`layout/use-preview-save.ts` +2 | SSH 远程文件存不了 | 🟠 P1 |
| 6 | `ssh:fs:write-file-binary` | `preview/viewers/spreadsheet-viewer.tsx` | 远程表格存不了 | 🟠 P1 |
| 7 | `ssh:fs:mkdir` | `cowork/use-file-tree-actions.ts` | 远程建目录失败 | 🟡 P2 |
| 8 | `ssh:fs:delete` | `cowork/use-file-tree-actions.ts` | 远程删文件失败 | 🟡 P2 |
| 9 | `ssh:fs:move` | `cowork/use-file-tree-actions.ts` | 远程移动失败 | 🟡 P2 |
| 10 | `browser:clear-cookies` | `settings/AppPluginPanel.tsx` | 设置页清 cookie 无反应 | 🟡 P2 |
| 11 | `browser:import-cookies` | `settings/AppPluginPanel.tsx` | 设置页导入 cookie 无反应 | 🟡 P2 |

### 5.1 61 条零调用方（记账即可，不必排期）

这些名字在 `channels.ts` 里登记了，但**全仓搜不到任何调用点**。补了也没有 UI 能触发：

```
souls:*           6 条   souls:builtin-list / market-list / categories / download-remote / get-target-paths / install
sync:*            7 条   config:get / config:set / providers:list / connection:test / status / run / conflicts:resolve
plugin:sessions:* 7 条   list / messages / create / clear / delete / rename / find-by-chat
plugin:stream:*   4 条   start / update / append / finish
plugin:feishu:*  12 条   send-image / send-file / send-mention / list-members / send-urgent / download-resource + 6 条 bitable:*
plugin:weixin:*   2 条   send-image / send-file
commands:manage-* 4 条   list / read / create / save
agents:manage-*   3 条   list / read / save
process:*         2 条   spawn / status
migration:*       2 条   preview / apply
session-window:*  2 条   open / focus-if-open
cron:*            2 条   remove / run-finished
其它              6 条   fs:import-profile-avatar / shell:exec / notify:session / prompts:load / window:capture-region / image:create-gif-from-grid
```

**判读**：`souls:*`、`sync:*`、`migration:*`、`commands:manage-*`、`agents:manage-*` 在渲染层
**只有常量定义、无调用点** —— 属于历史遗留的死声明。`IPC.SHELL_EXEC` 同理。

### 5.2 29 ~ 30 条「其它失败」——不是缺陷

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

### 8.1 P0：`commands:load` 整链缺失

`lib/commands/command-loader.ts:32` 调用，但 **C# 侧完全无注册**：

```
Grep 'commands/list|commands/load' in src/runtime → 无匹配
```

`commands:list` 返回 `[]` 是**兜底值**，不是空数据 —— 静默失败。
用户打字 `/` 打不出命令列表，且**没有任何报错**。

### 8.2 P0：`process:*` 四通道

`process:kill` / `list` / `write` 在 `background-process-slice.ts` 有调用点，但壳侧无实现。
这与已修的 T-224（停止进程死锁）是**同一块能力的两半**：T-224 修了 `shell:abort` 的死锁，
但后台进程面板走的是 `process:*`，**这条路根本没通**。

### 8.3 P1：SSH 文件树写操作

`ssh:fs:write-file` 等 5 条，`use-file-tree-actions.ts` 在真实调用。
SSH 项目里改文件 → 保存失败。

### 8.4 已修（本轮提交 `db38670`）

| 需求 | 内容 |
|---|---|
| T-223 | 队列丢图：`chat-store/index.ts` 入队处补 `extractEditableImages` |
| T-224 | 停止进程死锁：`LocalIpcWorkerServer.cs:236` 控制类请求插队，不进 `dispatchSlots` |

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
| 1 | `commands:load`（P0） | 斜杠命令是高频入口，坏得静默 |
| 2 | `process:*` 四通道（P0/P1） | 与 T-224 同源，后台进程面板整块不可用 |
| 3 | SSH 文件树写操作 5 条（P1） | SSH 项目里改文件是本仓核心场景之一 |
| 4 | 真机手点四项 | 渠道扫码 / 终端 / 托盘 / 剪贴板快捷键 —— **探针替代不了手验** |
| 5 | 带会话 4 小时挂机 | 验 T-040 闲置淘汰（2 小时 + 上限 8 条）是否真触发 |
| 6 | 废掉 `ipc-runtime-gap.mjs` | 它产假缺口，会持续误导排期 |
| 7 | 校正 §4 两份旧文档 | 已完成，见 §4 |
| 8 | 语音出站（主仓 S-352） | 需飞书 opus / 微信 silk 真凭据，盲改等于交假功能 |

**不建议现在做的**：Codegraph 接入（用户 11-09 已定「图谱本身不归我们管」）、
61 条零调用方通道（补了没入口）、更新签名（发布链路 404）。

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
