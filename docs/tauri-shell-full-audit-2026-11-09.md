# 项目全面分析（2026-11-09）

> **实测环境**：`D:\claw\wishful-work`，分支 `T3-iter-3`（审查时在 `dev/t3-iter-1`，2026-11-09 已改名切分），HEAD `ad49c5b`（T-174 已提交，工作树干净）
> **dev 壳**：PID 30596，数据目录 `.wishful-work-dev`，CDP 9334，前端 5273
> **正式版**：`C:\Program Files\WishfulClaw\WishfulClaw.exe`（5 进程）全程未碰
>
> **本文定位**：回答一个问题 —— **换成 Tauri 壳之后，以前能用的功能现在还都能用吗？**
> 除了这句，还把「为什么还差、差在哪、该不该补」分层说清楚，避免后面又按一张糊账去干。
>
> **数据来源全部当场重测**，不抄任何历史文档的数字。文中引用历史结论时会标明「引用」。

---

## 0. 一句话结论

**六条主链（聊天 / 会话 / 记忆 / Skill / 插件安装 / 渠道沟通）在 Tauri 壳下全部可用，实测全通。
日用还差三个辅助窗口（快捷启动 / 文件搜索 / 主窗口快捷键）、MCP 的运行时层，
以及一套**用户点得进去但必然空白**的设置页 SSH 面板。
残差里真正「有调用方又该补」的有 74 条（含 SSH 28），剩下 121 条是零调用方死通道 —— 不用管。**

> **本文件已更正一处错误结论**：初版把 `ssh:*` 28 条判成「本仓根本没 UI 入口，可以砍」。
> 实际设置页有完整 SSH 面板（`SshPanel.tsx` + `stores/ssh/` 10 个切片，共 78 KB），
> 壳侧 0 条实现。详见 **§5.5**，那里记了错误原因和修正后的优先级。

---

## 1. 方法与口径（先说清楚，否则数字不可比）

### 1.1 两套入口，别混

这是本文最关键的一条，也是上一轮审查踩过的坑：

| 入口 | 形态 | 通向 | 例子 |
|---|---|---|---|
| `window.api.invoke(channel, arg)` | IPC 通道 | 壳侧 handler，未命中则兜底猜 `域/动作` 转 worker | `skills:list`、`plugin:list` |
| `window.api.workerRequest(method, params)` | worker 方法 | 直接转 .NET Worker | `db/sessions-list`、`memory/read` |

**把 worker 方法名当 IPC 通道打，必然报「壳侧没有实现」** —— 那是自造的假缺口。
聊天、会话、记忆三条链的主干全走 `workerRequest`，只测 `invoke` 等于这三条链一条没测。

### 1.2 覆盖率分母

权威分母 = `src/renderer/src/lib/ipc/messagepack-channel-routing.ts` 的
`MESSAGEPACK_INVOKE_CHANNELS`（357 条字面量）+ `HOOK_IPC_CHANNELS`（8 条）= **365**。

不用 `channels.ts` 的 338 —— 那是一张常量表，漏了一批通道。

### 1.3 「有实现」的判据

`src/tauri/src/**` 里出现该通道的字符串字面量，或命中按前缀分流的族
（`session-follow-up:` / `git:` / `content-length:` / `pane:` / `cron:` / `update:`）。
判据偏宽 —— 宁可误判成「已覆盖」，也不给一份虚高的缺口清单。

### 1.4 软失败必须抓

Worker 用 `{ error: "..." }` 表达失败而不抛异常。只看「没抛异常」会把
`Unsupported method` 当成通过。本文所有探针都显式检查 `value.error`。

---

## 2. 这仓是什么（规模和形状）

### 2.1 与主仓的关系

| | 主仓 `wishful-claw` | 本仓 `wishful-work` |
|---|---|---|
| 宿主 | Electron | **Rust / Tauri**（WebView2） |
| 需求编号 | `S-xxx` | **`T-xxx`**（三位补零） |
| 产品名 | WishfulClaw | **Wishful Work**（进程 `wishful-work`） |
| 数据目录 | `~/.wishful-claw` | dev `~/.wishful-work-dev`，装机 `~/.wishful-work` |
| 主线 | 迭代新功能 | **跑通 Rust 壳 + 解决内存问题** |

本仓改动默认实验性质，**不自动往主仓搬**。

### 2.2 代码规模（当场统计，`.ts/.tsx/.js/.mjs/.cjs/.rs/.cs/.css/.sql`）

| 分组 | 本仓 | 主仓 |
|---|---:|---:|
| 渲染层 `src/renderer` | 805 文件 / 158 608 行 | 821 / 159 451 |
| Worker `src/runtime` | 416 / 78 090 | 419 / 76 286 |
| **壳 `src/tauri`** | **49 / 23 073** | — |
| **Electron 主进程 `src/main`** | **—（已删）** | **189 / 34 121** |
| 共享 `src/shared` | 22 / 3 526 | 23 / 3 331 |
| 宿主 `src/host` | 63 / 11 644 | — |
| sidecar | 6 / 1 509 | — |
| 测试 `tests` | 187 / 33 877 | 208 / 37 523 |
| **合计** | **1 734 / 334 191** | 1 686 / 313 734 |

**这张表本身就是核心结论**：渲染层和 Worker 几乎 1:1 平移（差 <1%），
真正的差额在 **34 121 行 Electron 主进程 → 23 073 行 Rust 壳**，净少 11 000 行。
这 11 000 行就是下面所有缺口的来源，不是哪个人偷懒。

### 2.3 壳的文件分布（47 个 `.rs`，23 073 行）

```
bridge.rs      1541   IPC 总入口
channel.rs     1228   渠道配置层
main.rs        1146   启动 / 建窗 / 托盘
clipboard_history.rs 1060  ← T-174 新增
fs.rs           924
sidecar.rs      861
memory.rs       813
image_generate.rs 806
reverse.rs      740
worker.rs       692
mcp.rs          629
desktop/capture.rs 586
pane.rs         525
git.rs          524
log.rs          473
plugin_view.rs  467
follow_up.rs    461
image.rs        458
clipboard.rs    452
cron.rs         439
media.rs        436
desktop/input.rs 416
clipboard_window.rs 404 ← T-174 新增
memory_organization.rs 401
extension.rs    387
draft.rs        386
agent_changes.rs 360
其余 20 个      < 300
```

### 2.4 模块级对照（主仓 `src/main` vs 本仓 `src/tauri/src`，按关键词）

| 模块 | 主仓 | 本仓 | 判定 |
|---|---:|---:|---|
| clipboard | 657 行 / 1 文件 | **1 916 / 3** | ✅ 已超过（T-174 补齐） |
| launcher / quick | **2 803 / 15** | **0** | ❌ **整块没搬** |
| file-search | **1 040 / 3** | **0** | ❌ **整块没搬** |
| ssh | **1 631 / 8** | **0** | ❌ 没搬（且无 UI 入口） |
| terminal | **965 / 3** | **0** | ❌ 没搬（要重写 PTY 层） |
| mcp | 1 011 / 4 | 629 / 1 | ⚠️ 只搬了配置层，运行时层缺 |
| channel / plugin | 12 388 / 70 | 2 643 / 5 | ⚠️ 数字小，但**实测全通**（见 §3.5） |
| cron | 1 343 / 9 | 439 / 1 | ⚠️ 偏小 |
| updater | 1 292 / 3 | 150 / 1 | ⚠️ 偏小 |
| desktop | 1 361 / 9 | 1 839 / 5 | ✅ |
| skill | 124 / 1 | 193 / 1 | ✅ |
| memory | 504 / 3 | 1 464 / 3 | ✅ |
| git | 656 / 2 | 524 / 1 | ✅ |
| image | 573 / 6 | 1 264 / 2 | ✅ |
| draft / dialog / notify / login-item | — | — | ✅ 本仓更全 |

**`channel/plugin` 那一行要单独说明**：行数是主仓的 21%，但实测 8 个渠道
全部能列、能取状态、能读配置。原因是本仓把渠道逻辑推到 sidecar（Node）
执行，Rust 侧只做转接 —— 行数少不代表能力少。**别拿行数判功能**，这是本文
第二次强调（第一次是 §1.1 的两套入口）。

---

## 3. 六条主链运行时实测（全部真打一发）

探针：`.wishful-claw/tmp/parity-runtime2.mjs`、`memory-runtime.mjs`
页面：`Wishful Work` @ `http://127.0.0.1:5273/`，`projectDirName = .wishful-work-dev`

### 3.1 总表

| 主链 | 结果 | 关键证据 |
|---|---|---|
| 聊天 / 会话 | ✅ 全通 | `db/projects-list` → 数组 6；`db/sessions-list` → **数组 57**；`worker/ping` → `{ok,pid}` |
| 记忆 | ✅ 5/6（1 条是死方法） | `memory/read` → content 869 字；`memory/entries` → entries 5；`memory/search` → hits 0（库空，非故障） |
| Skill | ✅ 全通 | `skills:list` → **数组 41**；`skills:read` → `{content}`；`skills:list-files` → `{files}` |
| 插件安装 / 扩展 | ✅ 全通 | `extension:list` → 数组 1；`extension:aggregate-info` → `{declared,synced}`；`plugin-asset:catalog` → 数组 2 |
| 渠道沟通 | ✅ 全通 | `plugin:list` → 数组 8；`plugin:status` → `"stopped"`；`plugin:settings-get` → `{autoStart,shellRequiresApproval}`；`channel/config-list` → 数组 8 |
| MCP | ⚠️ 只验证了配置层 | `mcp:list` → 数组 0（**没配 server，运行时层无法验证**） |
| **SSH** | ❌ **面板在、后端全缺** | `ssh:group:list` / `ssh:connection:list` / `ssh:session:list` 三条首调全报「壳侧没有实现」；见 §5.5 |
| 设置 / 系统 | ✅ 全通 | `settings:get`、`app:system-info`、`app:is-development`（`"true"`）、`log:read` |

### 3.2 `memory/list` 为什么报 Unsupported —— 不是缺口，是死方法

- Worker `MemoryModule.cs` 注册了 10 个方法：`stats / read / write / search / append /
  update / demotion-candidates / batch-status / entries-by-status / entries`。**没有 `list`**。
- `memoryList()` 只在 `memory-helpers.ts:80` 定义，**全仓零调用方**（`Grep memoryList` → 只有定义那一行）。

结论：这是个躺着的死函数，主仓也早就换成 `memory/read` + `memory/entries` 了。
**不补，登记为死代码清理即可**。

### 3.3 MCP：配置层有，运行时层没有

`mcp:list / add / update / remove` 四条已覆盖（配置能存能读）。
缺的 4 条全是运行时：
`mcp:connect` / `mcp:disconnect` / `mcp:server-info` / `mcp:all-servers-info`。

主仓对应 `ipc/mcp-handlers.ts`（395 行）+ `mcp/mcp-client.ts`（387 行）。
**这是本迭代唯一需要先做架构决策的一刀**：MCP 要 spawn 子进程 + JSON-RPC 握手，
走 Rust 直写（`tokio` + `std::process`）还是照渠道模式走 sidecar。

因为没有已配的 server，运行时层这次**没能实测** —— 这条缺口是「没验证」，不是「已验证不通」。
补的时候要连带补一条能跑通的验收路径。

---

## 4. 辅助窗口：三个里只成一个

### 4.1 三件套对照

| 窗口 | vite html | 渲染层 | 壳侧建窗 | 运行时 |
|---|---|---|---|---|
| 主窗口 | ✅ `index` | ✅ | ✅ `main.rs` | ✅ 正常 |
| 剪贴板面板 | ✅ `clipboard` | ✅ | ✅ `clipboard_window.rs` | ✅ **T-174 已交付** |
| 快捷启动器 | ✅ `launcher` | ✅ | ❌ **无** | ❌ 9/9 通道入口缺失 |
| 文件搜索 | ✅ `file-search` | ✅ | ❌ **无** | ❌ 3/3 通道入口缺失 |
| 插件视图 | — | — | ✅ `plugin_view.rs`（`WebviewUrl::External` 开本地 html） | ✅ |

**注意第三列和第一、二列的关系**：html 入口和渲染层**全都在**，缺的只是壳侧那段
`WebviewWindowBuilder`。所以这三块不是「要从零写」，是「最后一公里没接」。

### 4.2 实测：辅助窗口通道

```
✗ launcher:get-config              【入口缺失】兜底猜成 launcher/get-config
✗ launcher:get-custom-apps         【入口缺失】
✗ launcher:get-recent              【入口缺失】
✗ launcher:search                  【入口缺失】
✗ launcher:get-everything-status   【入口缺失】
✗ file-search:count                【入口缺失】兜底猜成 file-search/count
✗ file-search:take-initial-keyword 【入口缺失】
✗ file-search:redetect             【入口缺失】
✗ main-window:get-config           【入口缺失】兜底猜成 main-window/get-config
✓ clipboard:get-config             {accelerators,enabled,hideOnBlur,maxDays,maxItems}
✓ clipboard:get-history            数组 20
```

壳侧真实存在的窗口（`getAllWebviewWindows`）：
```
["main", "clipboard"]
```

**`main-window:get-config` 也缺** —— 这条影响的不只是辅助窗口，而是
**设置 → 快捷键 → 主窗口 tab 渲染不出来**，属于用户直接看得见的坏。

### 4.3 后果

设置页「快捷键」有三个 tab：主窗口 / 快速搜索 / 剪贴板增强。
现在**只有剪贴板能渲染**，另外两个因为首调就抛异常，`setState` 不执行，
整块渲染成空 —— 用户看到的是三个 tab 里两个空白。

---

## 5. 缺口清单（分层，别混着看）

### 5.1 全景

```
权威分母 365
├ 已覆盖      198 (54.2%)
└ 缺口        167
  ├ 有真实调用方   46   ← 只有这部分值得评估
  └ 零调用方      121   ← 死通道，不用管

分母外（从未进分母）41 条，壳侧未处理 28 条 —— 对应四个未迁移窗口
```

### 5.2 46 条有调用方的缺口，按族聚

| 族 | 条数 | 性质 | 该不该补 |
|---|---:|---|---|
| `ssh:*` | **28** | **设置 → SSH 面板 UI 在位，壳侧 0 条实现** | ✅ **P1，见 §5.5** |
| `terminal:*` | 5 | **会话底栏终端 dock UI 在位，壳侧 0 条实现** | ✅ **P1，见 §5.6** |
| `mcp:*` | 4 | 运行时层，需架构决策 | ✅ **本迭代** |
| `process:*` | 3 | `spawn/kill/write/list/status`，后台进程管理 | ⚠️ 需先查 UI 入口，见 §5.6 |
| `browser:*` | 3 | `clear-cookies/import-cookies/set-device` | ❌ WebView2 `<webview>` 协议不支持，**壳技术栈先天差异** |
| `plugin:*` | 2 | `session-task-complete`、`weixin:login-wait` | ✅ 两条微信登录都缺，见 §5.6 |
| `commands:*` | 1 | `commands:load` | ⚠️ 小 |

> **`terminal:*` 原判「⏸ 独立大工程」也已更正** —— 我当时只看到「要重写 PTY」，
> 没查 UI 在不在。实际 `BottomTerminalDock.tsx`（16.2 KB）+ `LocalTerminal.tsx`（10 KB）
> 挂在会话面板上，是常驻可见的。工程量大不等于可以不做，它是用户点得到的东西。

**「壳技术栈先天差异」要单独立类**：`browser:*-cookies` / `set-device` 不是移植漏了，
是 WebView2 的 `<webview>` 协议上就没有对等能力。往这个方向使劲是白费。

### 5.3 分母外 41 条（四个未迁移窗口）

| 窗口 | 条数 | 状态 |
|---|---:|---|
| `launcher:*` | 20（前 14 属快捷启动，后 7 属文件搜索） | ❌ 全缺 |
| `file-search:*` | 8 | ❌ 全缺 |
| `main-window:*` | 2 | ❌ 全缺 |
| `clipboard:*` | 10 | ✅ **T-174 已补齐** |

### 5.4 顺带发现的两条

`plugin:sessions:list-all` 与 `plugin-view:list` 报「壳侧没有实现」。
前者零调用方（零成本补），后者服务插件视图窗口管理（`list/close/status` 三条）。
归到「零调用方收尾」那一刀。

### 5.5 `ssh:*` 28 条 —— **本节是对本文件初版结论的更正**

> **初版写的是「本仓根本没有 SSH 面板 UI 入口，补了没地方点」。这句是错的，已改正。**
> 错误原因：我只用 `Grep "ssh"` 扫了 `*.tsx`，命中一堆散在聊天页里的 `sshConnectionId` 字段，
> 没去 `components/settings/` 下按文件名找。**按字段名搜索代替按功能目录排查，是方法论错误。**

#### 事实

**设置页里有完整的 SSH 面板**：

```
src/renderer/src/components/settings/SshPanel.tsx          12 235 字节
src/renderer/src/components/settings/SshConnectionDialog.tsx 11 805 字节
src/renderer/src/stores/ssh/                               10 个切片文件，共 78 KB
  connections-slice.ts 9.8K   sessions-slice.ts 10.7K   sftp-slice.ts 15.9K
  explorer-slice.ts 13.7K     transfers-slice.ts 4.0K    list-dir.ts 3.9K
  events.ts 5.9K              types.ts 6.5K              store.ts 1.2K   ui-slice.ts 1.3K
```

不是「有没有 UI」的问题 —— 是一个**完整的多文件子系统**：分组、连接 CRUD、连通性测试、
交互式会话、SFTP 上传下载、远端目录浏览、传输事件推送。

#### 实测（`scripts/probes/ssh-panel-runtime.mjs`）

`SshPanel.tsx:53` 的 `React.useEffect(() => { void loadAll() })` 一进面板就打 3 条：

```
✗ ssh:group:list         channel 在壳侧没有实现（兜底猜成 ssh/group-list，worker 不认识）
✗ ssh:connection:list    channel 在壳侧没有实现（兜底猜成 ssh/connection-list，worker 不认识）
✗ ssh:session:list       channel 在壳侧没有实现（兜底猜成 ssh/session-list，worker 不认识）
✗ ssh:connection:create  未实现
✗ ssh:connection:test    未实现
== 汇总 ==  未实现 5 条
```

`loadAll()` 里三个 `Promise.all` 的成员全部抛异常 ⇒ **整个 SSH 面板必然是空的**，
连「新建」按钮都点不动（`doSave` 走 `ssh:connection:create`）。

#### 为什么这 28 条比别人特殊

| | 其它缺口 | `ssh:*` |
|---|---|---|
| UI 在不在 | 部分在（launcher 缺建窗） | **全在，且是完整子系统** |
| 用户能不能点进去 | 能 | **能 —— 设置 → SSH** |
| 点进去看到什么 | 空 | **空** |
| 补的实现量 | 小 | **大** |

#### 主仓是怎么实现的（决定工作量）

**不是 Rust 能顺手补的**：

- 主仓用 **Node `ssh2` 包**（`package.json` 里 `ssh2 ^1.17.0` + `@types/ssh2`），
  跑到 Electron 主进程：`src/main/ssh/` 5 个文件（`connection-pool.ts` 8579 字节、
  `repository.ts` 8383、`ssh-exec.ts` 3385、`ssh-test.ts` 4198、`auth.ts` 2267）
  \+ `src/main/ipc/ssh-handlers.ts`（7784）+ `src/main/ipc/ssh-fs-handlers.ts`（14390）
  \+ `src/main/db/ssh-dao.ts`（3192）。**合计约 45 KB / 1600 行。**
- 本仓 `src/tauri/Cargo.toml` **没有任何 SSH crate**（无 `russh` / `libssh2` / `thrussh`）。
- 本仓 worker **没有任何 `ssh/` 方法**（`Grep "ssh/" src/runtime` → 0 命中）。
- 本仓 `src/tauri/src/` 里 SSH 只有**事件名转发**：`events.rs:50-65` 转 `ssh:output` /
  `ssh:exec-output` / `ssh:status` / `ssh:fs:upload:events` 等，没有实现方；
  `log.rs:406` 把 `ssh:exec` 记为未处理通道。**等于只有出口、没有入口。**

两条路：

| 路线 | 做法 | 代价 | 判断 |
|---|---|---|---|
| **A. Rust 直写** | 引 `russh`（纯 Rust，`tokio` 异步，不依赖 libssh2 C 库）重写连接池 + SFTP | 1600 行量的 Rust，含 SFTP 与传输进度事件 | 工期最长，但没有 Node 运行时依赖 |
| **B. 走 sidecar** | sidecar（Node）里用 `ssh2`，几乎**照抄主仓那 5 个文件**；Rust 只做通道转接 | 与渠道/插件同模式，代码可直接搬 | **推荐**。`sidecar.rs` 861 行已有基建，通道转接也是现成套路 |

**我的建议是 B**，理由：主仓那 1600 行是验证过能跑的，照抄风险最低；
走 sidecar 与本仓已有的「Rust 转接 + Node 干活」模式一致，不用为了 SSH 单独引入一套异步 IO 架构。
代价是 sidecar 需要能拿到 `ssh2`（本仓 `package.json` 里**已经声明了** `ssh2 ^1.17.0`，依赖不用加）。

#### `ssh:export` / `import:preview` / `import:apply` 三个可能更好做

这三条是纯文件解析（读 `~/.ssh/config`、导出连接为 JSON），不碰网络。
如果只想先让面板「不完全空白」，可以先补这三条 —— 但它们不是 `loadAll()` 的首调，
补了面板主体依旧是空的，**所以不算止血，只是面子**。不建议先做。

#### 更正后的定性

**这不是「可以砍的缺口」，是「用户点得进去、必然看到空白的功能盲区」，优先级 P1。**
上一版把它列进「明确不做」是错的，已经从那张表里删掉。

### 5.6 同一类错误的系统性复查（2026-11-09 10:40 补测）

SSH 判错之后，我换了方法重查一遍：**不按字段名扫，按「面板文件 → 它调的通道」归集，再逐个实测**。

新增探针：
- `scripts/probes/settings-panel-channels.mjs`（静态归集，设置页 50 个文件 + stores 17 个文件）
- `scripts/probes/settings-runtime-check.mjs`（运行时，24 条）
- `scripts/probes/ssh-panel-runtime.mjs`（SSH 专项 5 条）

**结果：又挖出 4 处「UI 在、后端缺」，其中两处比我原判的严重。**

| 位置 | 缺什么 | 原判 | 更正 |
|---|---|---|---|
| 设置 → App 插件 → Codegraph 资源 | `codegraph:asset-status` / `download-assets` / `remove-assets` | 「⚠️ 小」 | **首屏就调 `asset-status`，区块必然报错**。`codegraph-asset-section.tsx` 15.7 KB，完整 UI |
| **终端**（会话底栏 dock） | `terminal:create/get/input/resize/kill/output` | 「⏸ 独立大工程」 | **UI 全在**：`BottomTerminalDock.tsx` 16.2 KB + `LocalTerminal.tsx` 10 KB，挂在 `SessionConversationPane` 上。**用户看得见这个 dock，点开就是坏的** |
| 微信登录 | `plugin:weixin:login-start` / `login-wait` | 「后者影响微信登录」 | 已确认两条**都缺**。而飞书扫码 `plugin:feishu:install-start` **实测通过**（返回 `{expireIn,installId,interval,message}`）—— 同类功能一半能一半不能 |
| 后台进程 | `process:list/kill/write/output` | 「⚠️ 看要不要」 | `background-process-slice.ts` 有 5 条调用方。要看后台进程 UI 有没有入口，未查 |

**同时确认「UI 在、后端也在」的**（好消息，别再重复查）：
`browser:emulation-status` ✅、`diagnostics:memory` ✅（返回 `{capturedAt,paneCount,processes,sidecar}`）、
`skills:*` 全部 ✅、`extension:*` 全部 ✅、`git:commit-graph` ✅。

#### 这暴露了什么

**我原来的缺口清单是「按 IPC 分母 365 算的」，不是「按功能完整度算的」。**
两者不等价：一条通道如果在分母外（41 条未进 `MESSAGEPACK_INVOKE_CHANNELS`），
它缺了也不会出现在「缺口 167」里。`codegraph:*` 就是这种情况。

**所以「覆盖 54.2%」这个数不能拿来回答「功能还能用吗」。** 要回答那个问题，
只能按功能模块查 —— 设置页一个面板一个面板地过，会话页一个 dock 一个 dock 地过。
这是本轮最大的方法论收获，写在这里供以后照做。

#### 修正后的功能盲区清单（用户点得进去、看到坏的）

| # | 区域 | 缺的通道数 | 优先级依据 |
|---|---|---:|---|
| 1 | **设置 → 快捷键 → 主窗口 tab**（默认 tab） | 2 | 一进设置就看，P0 |
| 2 | **设置 → SSH** | 28 | 完整子系统全空，P1 |
| 3 | **会话底栏终端 dock** | 6+ | dock 常驻可见，P1 |
| 4 | 设置 → App 插件 → Codegraph | 3 | 首屏必报错，P2 |
| 5 | 微信登录 | 2 | 同族飞书可用，对比明显，P2 |
| 6 | 后台进程 | 3 | 需先查 UI 入口，P3 |

---

## 6. 本次审查发现的**流程问题**（比代码问题更该先修）

### 6.1 分支名和迭代编号对不上 —— **已处置（2026-11-09）**

审查时的情况：

```
分支：dev/t3-iter-1
迭代：docs/plans/t3-iter-3/
```

HEAD 上是 `380a1ff docs: 开 t3-iter-3 迭代`，但**从来没建 `dev/t3-iter-3` 分支**。

**处置结果**（用户指定分支前缀用 `T` 开头）：

1. `dev/t3-iter-1` → **`T3-iter-1`**（`git branch -m`，历史完整保留）
2. 从 `T3-iter-1` 建 **`T3-iter-3`** 并切过去

**命名规则同步改了**：分支从 `dev/w3-iter-{M}` 改为 **`T3-iter-{M}`** ——
`T` 是 Tauri 的 T，与需求前缀 `T-` 同源；而 `w3` 与主仓的 `v3` 只差一个字母，
cherry-pick 时容易认错。规则已写进 `docs/iteration-naming.md` §2.1。

**目录名故意不改**：`docs/plans/t3-iter-3/` 原地保留。
改名收益只是「目录好看」，代价是 changelog、几十个需求单、`PROGRESS.md` 里的相对链接成片失效。
**约定：分支名与目录名不要求一致** —— 前者答「在哪条线干活」，后者答「历史归档在哪」。

> **后记（2026-11-09 当天下午，这节的结论已被推翻）**：用户随后定的是
> **分支 `dev/t3-iter-{M}`、目录 `docs/plans/t3-iter-{M}/`、进度 `docs/progress/t3-iter-{M}.md` 三处同名**，
> 并且**目录确实改了**。上面「改名代价是成片死链」这个判断本身没错，但漏了一个前提：
> 死链**可以在改名时一次性全部替换掉**，40 个文件两个脚本就扫完了。
> 一次性的替换成本 ≪ 长期「看目录要查表才知道对应哪条分支」的认知成本。
> 已实际执行：`git mv` 两个目录 + 三个进度文件，全仓正则替换 40 个文件，`v3-iter-*` 一个字节没动。
> 规则见 `docs/iteration-naming.md` §2.1.1（命名沿革）/ §2.1.4（改名怎么处理引用）。

### 6.2 需求单与迭代归属

`docs/plans/t3-iter-3/requirements/` 原有 T-174 ~ T-179，本轮新增 T-180 ~ T-183，
共十个文件。T-174 已交付，其余为**已登记未开工**，状态字段都是「📝 已登记」，这是对的。

但 `t3-iter-1/requirements/` 里堆着 T-064 ~ T-173 共 47 个文件，
其中 T-138 ~ T-173 这 36 条**没有任何迭代归属**。这个账 §6.3 之后单独立迭代平。

### 6.3 量具自己会坏，且坏得不报错

这次审查我自己踩了三次，都记下来免得再犯：

1. **探针把 worker 方法名当 IPC 通道** → 六条主链里三条被误判成「全缺」。
2. **`benign` 正则把「壳侧没有实现」判成「合理拒绝」** → 26 条探测全绿，实际有硬缺口。
   修法：`Unsupported method` / `壳侧没有实现` 一律判失败，没有例外。
3. **拿覆盖率当功能完整度** → `ssh:*` / `terminal:*` / `codegraph:*` 三处被判「可以不做」。
   根因见 §5.5 与 §5.6：分母外的通道缺了不计入，而「技术难度」也不是「用户看不到」。

量具坏掉比代码坏掉更危险 —— 代码坏了会崩，量具坏了会给你一份安心的假报告。
**第 3 条尤其阴险：报告里的数字全是真的（198/365 确实是 54.2%），
但用它回答「功能还能用吗」就是错的。** 指标对、问题不对，比指标错更难发现。

### 6.4 PowerShell 处理中文/转义的两个坑

- `Get-Content -Raw | Add-Content` 按 ANSI 写，**中文全变乱码**。写中文文档一律走 Node 的 `fs`。
- 内联 `node -e "...正则..."` 里 `['"]` 这类字符会被 PowerShell 吃掉。量具一律落成 `.mjs` 文件再跑。

---

## 7. 建议的迭代登记

按本仓规矩（一个迭代 = 一个 `plans/` 目录 + 四件套 + `progress/`），
本次审查的产出应该这样登记，**不新开迭代** —— t3-iter-3 刚开，范围正好对得上：

| 编号 | 标题 | 来源 | 优先级 |
|---|---|---|---|
| **T-177** | `main-window:*` 2 条（设置→快捷键→主窗口 tab 空白） | **存量已登记**，本轮 §4.2 实测复核 | **P0**（用户直接可见，且只 2 条通道，最小一刀） |
| T-174 | 剪贴板增强 | ✅ **已交付**（`ad49c5b`） | — |
| **T-181** | **设置页 SSH 面板：28 条通道全缺** | **本轮 §5.5（新发现，初版判错已更正）** | **P1**（用户点得进去、必然空白；建议走 sidecar 照抄主仓） |
| T-175 | 快捷启动（存量，+ 补壳侧建窗） | 已登记 | P1 |
| T-176 | 文件搜索（存量） | 已登记 | P2 |
| T-178 | MCP 运行时 12 条（存量） | 已登记 | P1（需架构决策） |
| T-179 | 零调用方通道收尾（`plugin-view:list/close/status`、`plugin:sessions:list-all`） | 存量 | P3 |

**本轮新增登记四条**：

| 编号 | 标题 | 来源 | 优先级 |
|---|---|---|---|
| **T-180** | 死代码清理：`memoryList()` 等零调用方导出函数 | 本轮 §3.2 实测 | P3 |
| **T-181** | 设置页 SSH 面板 28 条通道 | 本轮 §5.5 实测 | **P1** |
| **T-182** | 会话底栏终端 dock 通道（`terminal:*` + PTY 层） | 本轮 §5.6 实测 | **P1** |
| **T-183** | Codegraph 资源区块 3 条 + 微信登录 2 条 | 本轮 §5.6 实测 | P2 |

> 注：`main-window:*` 我一开始差点误登记成新编号 —— 它其实早就是 T-177，
> 只是从没开工。**开新单前先翻一遍 `requirements/` 已有编号**，这是本轮自找的一次返工。
>
> 更贵的两次返工是**判「功能有没有入口」时用错了代理指标**：
> `ssh:*` 我按字段名扫 `*.tsx`，被聊天页里一堆 `sshConnectionId` 干扰，误判「没 UI」；
> `terminal:*` 我看「要重写 PTY」就判「独立大工程不做」，没查 dock 在不在。
> **两次都是同一个错：拿技术难度或字段名当代理指标，没去功能目录里看 UI 到底在不在。**

**明确不做**（写进文档，避免下轮又捡起来）：

| 项 | 原因 |
|---|---|
| `browser:*-cookies` / `set-device` 3 条 | WebView2 `<webview>` 协议先天差异，**不是缺口**（已实测 `browser:emulation-status` 是通的，说明不是整块不支持） |
| `memory/list` | 死方法 |

> **`ssh:*` 与 `terminal:*` 曾被我列进这张表，已双双删掉。**
> 更正见 §5.5 与 §5.6 —— 两处 UI 都在位，后端全缺，是 P1 不是「可以砍」。
> 错误根因是同一个：**按字段名/技术难度判，没按功能目录查 UI 在不在。**

---

## 8. 复现方式

```powershell
# 静态覆盖率
node scripts/probes/ipc-gap-scan.mjs
node scripts/probes/ipc-gap-scan.mjs --json     # 结构化

# 运行时（dev 壳须在跑，CDP 9334）
node scripts/probes/six-chains-runtime.mjs    # 六主链
node scripts/probes/memory-runtime-check.mjs  # 记忆明细
node scripts/probes/aux-window-runtime.mjs    # 辅助窗口
node scripts/probes/subsystem-parity-check.mjs  # Skill/扩展/渠道

# 门禁
npm test                                        # 120/120
cd src/tauri; cargo test                        # 325/325
npx tsc -p tsconfig.web.json --noEmit
npx tsc -p tsconfig.node.json --noEmit
```

---

## 9. 一句话收尾

**这仓已经能日用**，六条主链实测全通、门禁全绿。
剩下的活不是「让 Tauri 追上 Electron」，而是「把 11 000 行差额里用户真会点的那几块接上」——
快捷键面板两个空格、快捷启动、文件搜索、MCP 连得上，**还有设置页那个必然空白的 SSH 面板**。

按 §7 的顺序走，别去碰 terminal / browser 那两堆。
`ssh` 那堆**不是能砍的**，是要单独排一刀的（28 条，建议走 sidecar 照抄主仓 1600 行）——
这条是本轮审查判错、事后再纠正的，§5.5 里写着为什么错。
