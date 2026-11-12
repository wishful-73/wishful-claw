# Tauri 壳 IPC 覆盖率终审（T-068）

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> 2026-11-07 · 本仓 `wishful-work`
> 量具：`scripts/probes/ipc-gap-scan.mjs`（自检 `ipc-gap-verify.mjs`，8/8 通过）

## 0. 一句话结论

> **2026-11-09 复核（当前口径）**：**权威分母 365，壳侧覆盖 260（71.2%），缺口 105。**
> 缺口里**只有 7 条渲染层真有调用方，而且主仓本身也没这个功能**（自创语义，不该补）；
> 其余 98 条零调用方，是死通道。
> ⇒ **从「用户点得下去的功能」看，IPC 覆盖已经到顶，T-158 结项。** 详见 §9。

> **2026-11-07 首版（历史，保留作对比）**：覆盖率 153（41.9%），缺口 212 ——
> 其中 68 个渲染层真有调用方（该补），144 个零调用方（死通道）。

另有一批**从未进过分母**的通道（`launcher:*` / `file-search:*` / `clipboard:*` 等 41 条），壳侧 36 条未处理，它们对应 4 个还没做的辅助窗口。

---

## 1. 先把口径钉死

之前这份文档给过好几组数字（179/403、160/368、160/403……），每轮都不一样。原因是**三个集合并成一个大分母在算**，而它们的语义根本不同：

| 集合 | 条数 | 语义 | 「有实现」意味着什么 |
|---|---:|---|---|
| `MESSAGEPACK_INVOKE_CHANNELS` | **357** | 渲染层 → 壳/worker，**要返回值** | 必须真有一个 handler |
| `HOOK_IPC_CHANNELS`（数组里展开） | **8** | 同上 | 同上 |
| `MESSAGEPACK_SEND_CHANNELS` | 7 | 渲染层 → 壳，fire-and-forget | 只要求收得到 |
| `MESSAGEPACK_EVENT_CHANNELS` | 55 | 壳 → 渲染层，**推送** | **不存在「实现」这个概念** |

**只有 INVOKE 该算覆盖率分母。** EVENT 那 55 条拿去问「有没有实现」是错的：它们是壳主动推的，渲染层只管收。

- **权威分母 = 357 + 8 = 365**
- 三集合合计 419，去重 415（INVOKE∩EVENT 1 条、SEND∩EVENT 3 条）

> **`channels.ts` 的 338 不是分母。** 它是一张常量表，漏了一批通道。

---

## 2. 本轮修好的四个「让结论失真」的缺陷

这些都是**量具自己坏了**，不是壳的问题。不修的话每轮报出来的数字都不能用。

### ① 数组边界用 `indexOf('])')` → 会静默截断

```js
// 旧
const body = src.slice(src.indexOf('MESSAGEPACK_INVOKE_CHANNELS'), src.indexOf('])', bodyStart))
```

数组中间的注释里只要出现 `])`，就会提前截断，**不报错**，分母悄悄变小。现在改成**括号配平**（跳过字符串与注释）。同时也纠正了 `HOOK_IPC_CHANNELS` 的取法 —— 整文件扫会把 `HOOK_REVERSE_METHODS` 的 `hooks/run` 也收进来，虚增一条。

### ② 扫描靠整文件单引号配对 → 一次错位全盘报废

`clipboard/main.tsx` 里 `'clipboard:hide'` **明明白白写着**，旧正则却扫不到：JSX 里的英文撇号 / 注释里的单引号让 `'([^']+)'` 在整文件范围错位，66 个字面量只认出 2 个。

现在改用 `['"](./[通道形状])['"]`，**不跨行、不跨引号**，配对不可能错位。

### ③ 常量表被当成「路由表」跳过 → 走常量的通道全被算成零调用方

渲染层大量写成 `ipcClient.invoke(IPC.FS_READ_FILE_BINARY, ...)`，通道名只出现在 `channels.ts`。旧版把 `channels.ts` 归进「路由表，跳过」，于是这些通道全部被报成「零调用方」。

现在把 `channels.ts` 解析成 `CONST -> 'channel'` 映射，再扫 `IPC.CONST` 的引用点。**这一条修完，`live` 从 0 涨到 68。**

### ④ 分母外通道单独成段 → 真实缺口看不见

`window.api.invoke(ch)` 走 `toMessagePackChannel()`，对**任何** channel 都直接拼 `:msgpack`，不查表。所以不在 365 里的通道照样会被调进来。

实测 41 条分母外通道有真实调用方，`file-search:query` 就在里面 —— 而它正是 T-072 要做的那个窗口。

### ⑤ 泛型参数带 `[]` 的 invoke 直接蒸发

```ts
window.api.invoke<LogFileInfo[]>('log:list-files', {})   // 旧正则匹配不到
```

旧正则 `\.invoke\s*(?:<[^>()]*>)?` 在 `LogFileInfo[]` 的 `[` `]` 上失配，于是 `log:list-files` / `log:read-file` / `log:cleanup` **三条真实通道既不进分母、也不进「分母外」段，从报告里彻底消失**。

而壳侧 `bridge.rs:499-514` 明明已经实现了它们 —— 也就是说：**这是量具漏报，不是壳缺实现**。如果只看报告，会以为日志页好好的；如果有人照着「缺口清单」去补，就是白干一遍。

现在不再用正则啃泛型：先定位 `.invoke(` 或 `.invoke<`，**从第一个 `(` 之后取引号串**，中间泛型内容有多长、带多少 `<>[]` 都不影响。

---

## 3. 现状数字

```
权威分母            365   (357 字面量 + 8 HOOK 展开)
壳侧已覆盖          153   41.9%
缺口                212
  ├─ 有真实调用方    68   ← 该补
  └─ 零调用方       144   ← 死通道，补了也没人用
分母外但被调用       41   其中壳侧未处理 36
```

算术自洽：`153 + 212 = 365`，`68 + 144 = 212`。

---

## 4. 该补的 68 个（按调用点数量）

| 通道 | 调用点 | 归属 |
|---|---:|---|
| `ssh:fs:read-file-binary` | 7 | SSH 文件（预览器读图/音频/docx 全靠它） |
| `plugin:exec` | 6 | 插件执行 |
| `ssh:fs:list-dir` | 5 | SSH 目录树 |
| `ssh:fs:read-file` | 4 | SSH 读文件 |
| `ssh:fs:stat-path` / `ssh:fs:write-file` | 3 / 3 | SSH |
| `process:kill` / `ssh:connection:list` / `terminal:input` / `terminal:resize` | 2 each | 进程 / SSH / 终端 |
| `browser:*`（3）、`commands:load`、`extension:*`（4）、`mcp:*`（4） | 1 each | 各自成族 |
| `plugin-asset:*`（6）、`plugin:*`（10）、`ssh:*`（14）、`terminal:*`（3） | 1 each | 各自成族 |

**按族看，SSH 一家占了 30 条**，是最集中的缺口。这是主仓 `ssh:*`（40 条）没迁完的直接后果。

### 4.1 这 68 条里没有一条是「忘了映射」—— 全是功能没落地（T-124 实测）

上一版把 68 条当成一个整数量级去谈「补」。**这个说法会误导人**，因为它暗示「加个映射就行」。
本轮逐族验证后，结论要改写成下面两句话：

> **`THIN_FORWARDERS` 表里一条 ssh / mcp / terminal / plugin 都没有**（`src/tauri/src/bridge.rs:89-183`），
> 所以这 68 条全部落到最后的兜底猜测分支。兜底把 `ns:verb` 猜成 `ns/verb` 发给 worker，
> worker 不认识就回 `Unsupported method`。

**运行时实测**（`soft-fail-scan.mjs --channel`，10 条只读通道）：

| 通道 | 结果 |
|---|---|
| `ssh:connection:list` / `ssh:group:list` / `ssh:session:list` | 壳侧未实现（如实报错） |
| `mcp:all-servers-info` | 壳侧未实现 |
| `plugin:list` / `plugin:list-providers` / `plugin:status` | 壳侧未实现 |
| `commands:load` | 壳侧未实现 |
| `process:list` | 壳侧未实现 |
| `terminal:get` | 壳侧未实现 |

**10/10 如实报错，没有一条能靠兜底猜中而通过。** T-121 那次「兜底恰好猜对四条」是巧合，不是常态 ——
`extension:*` 之所以能通，是因为 worker 真有一个同名 method；`ssh:*` / `terminal:*` 在 worker 侧也不存在。

**再按「主仓有没有这个能力」分两类**（判据见 §4.2）：

| 类别 | 条数 | 含义 | 该怎么做 |
|---|---:|---|---|
| **功能缺失**（主仓有，Rust 侧没写） | 52 | `ssh:*` 28 + `plugin:*` 14 + `plugin-asset:*` 6 + `mcp:*` 4 | 独立需求，要重写子系统 |
| **两边都没有**（主仓也没有） | 4 | `process:list/kill/write` + `commands:load` | 渲染层单方面在调，**不是移植缺口**，该删调用方或另议 |
| **协议不对等** | 3 | `browser:{clear,import}-cookies`、`browser:set-device` | 见 T-121：`<webview>` 在 WebView2 里根本不渲染 |
| **独立大工程** | 5 | `terminal:*` | 依赖 `node-pty`（主仓 `terminal-handlers.ts` 25KB 全是 PTY 会话管理），Rust 侧要换 `portable-pty` 重写 |
| **兜底能通的假缺口** | 4 | `extension:{install-from-folder,update,remove,read-asset}` | T-121 已实测：worker 有同名 method，兜底 `域/动作` 恰好猜对。**不要动** |

> **表内合计 68**（52 + 4 + 3 + 5 + 4），按 `scripts/probes/ipc-gap-scan.mjs` 的族分布核对：
> `ssh` 28 + `plugin` 14 + `plugin-asset` 6 + `terminal` 5 + `mcp` 4 + `extension` 4 + `process` 3 + `browser` 3 + `commands` 1。

**`commands:load` 归到「两边都没有」的依据**（这条单独查过，容易误判）：
主仓 `src/main` 全部 `.ts` 里搜 `commands:load` / `COMMANDS_LOAD` **零命中** ——
主仓也只是在 `channels.ts:334` 和 `messagepack-channel-routing.ts:347` 登记了常量，
从没有 handler。渲染层 `command-loader.ts:32` 单方面在调，主仓那条路同样走不通。



### 4.2 `terminal:*` 为什么要单列

`BottomTerminalDock` 挂在 `SessionConversationPane` 上，`TitleBar.tsx:144` 有开关按钮 ——
**主窗口可达，用户点一下就会撞上**，不是「没落地功能」。

但代价不成比例：主仓那 25KB 不是映射层，是 PTY 会话存储（spawn / onData / onExit / 按发起窗口路由 /
opt-in 的 64KB 回滚缓冲）。**Rust 侧没有等价物**，要引入 `portable-pty` 并重写这一整套。
判定：**不按「补 IPC」做，按「移植终端子系统」立项**。

### 4.3 分类判据（下次照做，别重新猜）

```powershell
# ① 先看 THIN_FORWARDERS 和 dispatch 链有没有它
Select-String -Path src\tauri\src\bridge.rs -Pattern '"(ssh|mcp|terminal|plugin):'
# ② 再运行时打一发，看是「未实现」还是「软失败」
node scripts/probes/soft-fail-scan.mjs --channel <ch> --port 9334
# ③ 再核主仓有没有这个能力（没有 ⇒ 不是移植缺口）
Get-ChildItem D:\claw\wishful-claw\src\main -Recurse -Include "*ssh*","*terminal*"
```

**三步缺一不可。** 只看静态扫描会把「功能缺失」误判成「该补映射」，只看运行时会把
「两边都没有」误判成「本仓欠账」。T-121 和 T-124 各栽在其中一个上。


---

## 5. 零调用方的 144 个 —— 别再花时间

`plugin:*` 29、`ssh:*` 10、`hooks:*` 8、`sync:*` 7、`team-runtime:*` 7、`mcp:*` 6、`souls:*` 6，其余零散。

这些**渲染层没有任何引用**。要么是主仓也有但本仓没做的功能，要么是纯死通道。

> **`hooks:*` 8 条要注意**：它们定义在 `src/shared/hooks/types.ts` 的 `HOOK_IPC_CHANNELS` 里，并通过 `...Object.values(HOOK_IPC_CHANNELS)` 进了分母，但**全仓没有任何地方引用这个常量**。也就是说这 8 条是「登记了但没人用」—— 删掉常量更诚实，留着只是让分母虚高。

---

## 6. 分母外的 41 条 —— 多数是多窗口的功能

| 族 | 条数 | 对应窗口 | 壳侧状态 |
|---|---:|---|---|
| `launcher:*` | 17 | 快速启动器 | **全缺** |
| `clipboard:*` | 8 | 剪贴板历史 | **全缺** |
| `file-search:*` | 5 | 文件搜索独立窗（含 `:init`/`:status` 推送） | **全缺** |
| `log:*` | 3 | 日志面板 | ✅ **已实现** |
| `main-window:*` / `app:*login-item*` | 4 | 设置面板 | 部分缺 |
| 其他 | 4 | | |

壳侧 36 条未处理。

> **`log:*` 是已实现却被旧量具漏报的例子**（§2 缺陷⑤）。`bridge.rs:499-514` 三个 handler 都在，泛型正则把它们扫没了。别照着旧报告去补 —— 那是白干。

`launcher` / `clipboard` / `file-search` 需要新建窗口 → 归 T-072。

---

## 7. 工具用法

```powershell
# 覆盖缺口全表
node scripts/probes/ipc-gap-scan.mjs

# 反向验证（拿 6 个已知答案 + 2 条算术断言自检）
node scripts/probes/ipc-gap-verify.mjs
```

**改完量具必须跑 verify。** 这个脚本前三版全是「看起来对」但结论假的 —— 分母少一截、调用方扫不到、常量表被跳过。判据坏掉的量具比没有量具更糟：它会让人去补一个不存在的缺口，或者漏掉一个真实缺口。

---

## 8. 与 T-072 的关系

T-072（多窗口面全缺）的 `file-search` 部分，通道全部落在**分母外**。这意味着：修 T-072 不会让 41.9% 这个数字变化 —— 那 41 条根本不在统计范围里。

**口径建议**：以后报覆盖率时同时给两个数：
- **主窗口链路**（365 分母）：153/365 = 41.9%
- **多窗口链路**（41 分母外）：5/41 = 12.2%（`log:*` 3 条已实现，计入）

合成一个数没有意义，因为它们的宿主是两类东西（`bridge.rs` 的分发 vs 独立窗口）。

---

## 9. 2026-11-09 复核：缺口从 212 降到 105，剩下的没有一条值得补

`node scripts/probes/ipc-gap-scan.mjs --json` 实测：

| 指标 | 2026-11-07 | 2026-11-09 | 变化 |
|---|---:|---:|---:|
| 权威分母 | 365 | 365 | — |
| 已覆盖 | 153 | **260** | **+107** |
| 缺口 | 212 | **105** | **−107** |
| 其中「渲染层有调用方」 | 68 | **7** | **−61** |
| 其中零调用方（死通道） | 144 | 98 | −46 |
| 分母外 invoke | 41 | 41 | — |
| 分母外未处理 | 36 | **0** | **−36** |

### 9.1 剩下 7 条「有调用方」的，主仓自己也没有

脚本的 `mainTrace` 字段为空 —— 意思是 `src/main` 与 `src/runtime` 里**看不到这个功能的任何痕迹**：

| 通道 | 调用点 |
|---|---|
| `process:kill` / `process:list` / `process:write` | `background-process-slice.ts` |
| `browser:clear-cookies` / `browser:import-cookies` / `browser:set-device` | `AppPluginPanel.tsx`、`apply-browser-device.ts` |
| `commands:load` | `command-loader.ts` |

**照抄补实现等于自创语义** —— 谁维护进程表、cookie 存哪、命令从哪读，主仓没有答案。
这几条已经在 T-188（`process:*`）和 T-189（`commands:*`）里判过「主仓本身就没有这套功能」，
`browser:*` 三条同理：需要先设计「浏览器分区的 cookie 归属」，不是补个 handler 的事。

### 9.2 剩下 98 条零调用方的

前缀分布：`plugin:*` 12、`hooks:*` 8、`sync:*` 7、`team-runtime:*` 7、`souls:*` 6、
`agent-changes:*` 4、`plugin-audio:*` 4、`agents:*` 4、`commands:*` 4、`image:*` 3、
`extension:*` 3、`skills:*` 3、`db/plugin-*` 12，其余各 1–2 条。

渲染层在这些通道上**零调用点** —— 补了也没人问。真正用到时再补，那时才有真实的参数契约。

### 9.3 所以 T-158「45 条该搬」已经搬完

T-158 登记时的 45 条属于「有调用方 + 主仓有实现」这一类。本次扫描该类别**归零**。
T-158 可以结项。

> **口径提醒**：71.2% 这个数不要再拿去当「还差 29% 才能用」的进度条。
> 分母里混着大量「主仓自己都没有的通道」，它们永远补不完，也不该补。
> 判断能不能用只有一个标准：**用户点得下去的那个按钮，背后有没有 handler** ——
> 那个检查叫 `ipc-main-coverage.mjs`，不是这个脚本。
