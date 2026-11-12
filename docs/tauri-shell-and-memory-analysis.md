# Wishful Claw 全面分析（Tauri 换壳与内存专项）

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> **这份文档回答什么**：当前仓库整体是怎么搭的、Tauri 壳处在什么进度、内存问题到底出在哪、哪些结论有实测支撑、哪些还只是推测。
> **与 [project-analysis.md](./archive/main-repo/project-analysis.md) 的分工**：那份是「架构通识版」，讲通用设计；这份聚焦本仓两条主线 —— **Rust 壳跑通** 与 **内存排查**，并且所有数字都是 2026-11-04 当天实测。
>
> 统计口径：2026-11-04，对本仓当前工作树实测。行数、文件数一律标「快照值」，改代码就会变。
> 复现命令见文末附录。

---

## 0. 结论先行

一句话：**壳跑通了（且现在真的内嵌资产了），但换壳没有换来内存收益；内存问题的主因不在壳，在渲染层，而且观测链路曾经两套都断、现已补上。**

五条硬结论：

1. **Tauri 壳已经端到端跑通**。`node scripts/dev-tauri.mjs` 一条命令拉起 vite + C# worker + Rust 壳，named pipe 连上、主窗口创建成功，整条链路没有阻塞性错误。
   **后续更正**：release 壳此前一直在连 `devUrl`（`custom-protocol` feature 未启用，T-024）。修完后页面 URL 才是 `tauri.localhost`，exe 5.4 → 9.49 MB。
2. **换壳省下的只有「壳进程底座」约 75 MB**，占 Electron 主进程 274 MB 的 27%。这部分是结构性的、可信。
3. **webview2 才是内存大头**：5 个进程 528 MB，占 Tauri 整树 733.9 MB 的 **72%**。而 WebView2 内核就是 Chromium —— **换 Tauri 换不掉 Chromium 的底噪**。
   **后续实测**：真主界面下全树静置后 **675.6 MB**（renderer 158.2 MB），并非 733.9 MB 的启动峰值。
4. **内存观测链路曾两套都断，现已补齐**：
   - Electron 侧 `logLevel` 被设成 `warn`，`logInfo` 级别的采样一条都没落盘 —— 已修（T-001）；
   - Tauri 侧原先连监控代码都没有，`diagnostics:memory` 返回全 0 —— 已补真实采样（T-002 / T-020 / T-021）。
5. **IPC 显式覆盖率只有 25.6%**（90 个渲染层 channel 里显式实现 23 个）。剩下的 74.4% 靠 `guess_worker_method` 猜名字兜底 —— 能跑，但每个未登记 channel 都在赌命名规律。

---

## 1. 规模实测

### 1.1 代码体量

| 类型 | 文件 | 行数 |
|---|---:|---:|
| TypeScript | 874 | 132,952 |
| C# | 498 | 81,430 |
| TSX | 386 | 72,247 |
| **小计（主语言）** | **1,758** | **286,629** |
| Rust | 8 | 1,626 |
| MJS | 18 | 1,908 |
| CSS | 3 | 1,469 |
| JS | 1 | 214 |

产品版本 `1.0.5`（`package.json`），依赖 62 个、devDependencies 12 个，npm scripts **113 个**。

### 1.2 模块分布

| 目录 | 文件数 | 职责 |
|---|---:|---|
| `src/renderer` | 894 | React 19 前端：`components` 429、`lib` 297、`stores` 128 |
| `src/runtime` | 446 | .NET 11 Worker，七个子项目 |
| `src/main` | 193 | Electron 主进程：`ipc` 60、`channels` 48、`lib` 30 |
| `src/shared` | 24 | 跨端契约（日志级别、诊断类型、协议常量） |
| `src/tauri` | 16 | **Rust 壳（本项目主线）** |
| `src/preload` | 2 | contextBridge |

`src/runtime` 内部：`WishfulClaw.Agent` 265 个 cs 文件（最重）、`Infrastructure` 84、`Core` 25、`Workspace` 19、`Worker` 18、`Contracts` 10、`Persona` 10。

### 1.3 质量体系

- TS 测试目录 **122 个**，C# 回归测试项目 **31 个**。
- `tests/` 下并列 `WishfulClaw.*RegressionTests`。

**读法**：TS/TSX 约 20.5 万行，C# 约 8.1 万行，**前端体量是后端的 2.5 倍**。这不是典型的「薄前端」，交互复杂度就是产品复杂度本身 —— 这也解释了为什么内存问题落在渲染层而不是 Worker。

---

## 2. 运行时拓扑

```
┌──────────────────── Renderer（Chromium / WebView2，React 19）────────────────────┐
│ 窗口：main / launcher / clipboard / file-search                                 │
└───────────────▲──────────────────────────────────┬──────────────────────────────┘
                │ 渲染→壳：MessagePack IPC          │ 壳→渲染：Tauri event
┌───────────────┴────────── 壳（二选一）───────────▼──────────────────────────────┐
│  Electron 43 主进程         │  Tauri 2 / Rust（src/tauri，1,626 行）              │
│  · app.getAppMetrics()      │  · bridge.rs  672 行：channel → worker method 分派  │
│  · pty / SSH / 8 家渠道     │  · worker.rs  276 行：named pipe 客户端             │
│  · 更新 / 托盘 / 日志落盘   │  · reverse.rs 301 行：反向请求回执                  │
│                             │  · main.rs    175 行：启动编排                      │
└───────────────▲──────────────────────────────────┬──────────────────────────────┘
                │ 命名管道帧：4B 大端长度 + MessagePack                            │
┌───────────────┴──────── WishfulClaw.Worker（.NET 11 AOT）──────────────────────┐
│ AgentLoop · Provider 流式 · 工具执行 · 上下文压缩 · SubAgent · Goal · SQLite     │
└────────────────────────────────────────────────────────────────────────────────┘
```

| 项 | Electron 侧 | Tauri 侧 |
|---|---|---|
| 壳代码量 | ~20 万行 TS | 1,626 行 Rust |
| worker 协议 | `src/main/lib/native-worker.ts` | `worker.rs`，**照抄不改** |
| 前端适配 | preload + contextBridge | `shim/api-shim.js`（214 行）注入 `window.api` |
| 数据目录 | `%USERPROFILE%\.wishful-claw` | 同左；dev 均用 `.wishful-claw-dev` |

**关键设计**：C# Worker **一个字没改**。Rust 壳只是换个前端去连同一根 named pipe。这条决定了 Tauri 线可以「旁路推进」—— 不碰后端，风险可控，也是它能在 1 天里跑通的原因。

---

## 3. Tauri 壳：已完成到什么程度

### 3.1 跑通实测

| 阶段 | 结果 |
|---|---|
| `cargo build` 首次全量 | ✅ 1m16s |
| 产物 | `src/tauri/target/debug/wishful-claw-shell.exe`，18.3 MB |
| `cargo check` 警告 | 2 条 `dead_code`（`AppState.project_dir`、`Worker.endpoint`），非阻断 |
| 启动命令 | `node scripts/dev-tauri.mjs --no-build` |
| vite dev server | ✅ 607ms，5173 |
| C# worker spawn | ✅ `bin/Debug/net11.0/WishfulClaw.Worker.exe` |
| named pipe 连接 | ✅ `\\.\pipe\wishful-claw-18e4cddb7e59cf4b032a4` |
| 主窗口 | ✅ `主窗口已创建` |

### 3.2 启动编排（`main.rs`）

1. `resolve_is_dev()` —— debug 构建即 dev，release 可用 `WISHFUL_CLAW_SHELL_DEV=1` 强制
2. 设环境变量：`WISHFULCLAW_DATA_DIR` / `WISHFULCLAW_PROJECT_DIR` / `WISHFUL_CLAW_LOG_LEVEL`（dev=info，生产=warn）
3. `Worker::start(sink)` —— spawn C# 进程 → 连 pipe → 起读任务
4. 建主窗口（1440×940，`decorations(false)`，注入 shim）

### 3.3 IPC 分派四层（`bridge.rs:162-223`）

```
channel
  ├─ 1. worker 直通       →  worker/ping、worker:request、worker:request:cancel
  ├─ 2. 诊断异步段        →  diagnostics:memory（必须 await worker）
  ├─ 3. 壳自己实现        →  local_channel()：20 个 match 分支（设置、服务商、窗口控制、日志…）
  ├─ 4. 映射表            →  THIN_FORWARDERS：56 条固定映射
  └─ 5. 兜底猜名字        →  guess_worker_method()  ← 风险点
```

**第 5 层是隐患**。`guess_worker_method` 按 `db:实体:动作 → db/实体-动作`、`域:动作 → 域/动作` 猜 worker 方法名。猜对了静默成功，猜错了返回错误但**不会有编译期检查**。

#### 实测覆盖率（2026-11-04 重测，旧版此处的 90/23 已作废）

统计口径：`src/renderer/src/lib/ipc/channels.ts` 中定义的全部 channel 字面量，逐个与 worker 侧 `.Register("…")` 注册表比对。

| 项 | 数量 |
|---|---:|
| 渲染层声明的唯一 channel | **338** |
| Tauri `bridge.rs` 显式出现 | **26** |
| 猜测能命中 worker 已注册方法 | **22** |
| Electron 主进程有本地实现 | **260** |
| **Electron 有实现、Tauri 未显式处理** | **236** |
| 猜测落空（worker 侧无此方法） | **316** |

**两个必须分清的结论**：

1. **只有 22 个 channel 的猜测能撞上真实 worker 方法**（如 `cron/list`、`mcp/call-tool` 恰好同名）。
   其余 **316 个猜测必然落空** —— 因为 worker 只注册了 **247 个方法**，且命名空间集中在
   `db`（140）、`skills`（13）、`agent`（11），**根本没有 338 个方法可对应**。

2. 猜测落空**不等于功能全坏**：`worker:request` 是通用逃逸舱口，渲染层可经它直接点名方法。
   所以真实影响是「**大部分 channel 没有静态保障，走错路也不报错**」，而不是「338 个功能坏了 316 个」。
   这两件事在排查时必须分开，否则会误判优先级。

> ⚠️ **旧记录的坑**：早期统计得出「90 个 channel」，是因为只扫了特定文件，
> 漏掉了 `channels.ts` 里其余 248 个声明。**任何覆盖率的结论都要以 `channels.ts` 全量为分母**，
> 用局部文件取样会低估一个数量级。

#### 236 个缺口的分布（Electron 有实现、Tauri 未接）

| 域 | 数量 | 域 | 数量 |
|---|---:|---|---:|
| `plugin:*`（飞书 / 微信渠道） | 46 | `plugin-asset:*` | 8 |
| `ssh:*`（连接 + 远程 fs） | 44 | `update:*` | 7 |
| `git:*` | 32 | `plugin-view:*` / `codegraph:*` / `desktop:*` / `agent:*` | 各 4 |
| `fs:*`（含 watch / glob / grep） | 21 | `shell:*` / `global:*` / `browser:*` / `memory-organization:*` / `input-draft:*` | 各 2 |
| `mcp:*` | 15 | `web:*` / `image:*` / `clipboard:*` | 各 1 |
| `extension:*` / `terminal:*` | 各 9 | | |
| `skills:*` / `cron:*` | 各 8 | | |

完整清单见 `docs/archive/tauri-analysis/tauri-missing-channels.md`。

### 3.4 已知缺口（壳侧未实现）

| channel / 能力 | 现状 | 影响 | 状态 |
|---|---|---|---|
| `browser:*`（内置浏览器全套） | 无 | 自由聊天页不可用 | ⬜ 未动 |
| `desktop:*`（屏幕控制） | 无 | 桌面自动化不可用 | ⬜ 未动 |
| `souls:*` / 插件市场 | 无 | 相关设置页空白 | ⬜ 未动 |
| `update:status` | 返回占位 | 更新提示不出现 | ⬜ 未动 |
| `log:list-files` / `log:read-file` / `log:cleanup` | **无** | 设置 → 日志页**一直空白**（点清理也无反应） | ✅ **T-004 已修** |
| `diagnostics:memory` | 全 0 占位 | 内存面板全 0 | ✅ **T-002 已修** |

**T-004 为什么值得单独提**：这三个 channel 缺失时**不报错、不弹窗** ——
`dispatch` 的兜底会把 `log:list-files` 按命名规则猜成 `log/list-files` 发给
worker，worker 没这个方法，错误只落在日志里。用户看到的就是「日志页空白」，
既不知道是坏的，也不知道为什么坏。这类「静默失效」比崩溃难查得多。

实现要点（`src/tauri/src/log.rs`）：

- **路径穿越防护**：只接受严格 `YYYY-MM-DD.log`，且**反推日历验证**
  （`2026-02-30.log` 要挡掉），拼完再 `canonicalize` 确认还在日志目录内；
- **预览截断**：超 1 MiB 只取尾部，并丢掉被截断的半行首行；
- **清理口径**：`days` 把今天算第 1 天（`days=7` = 今天 + 前 6 天），
  clamp 到 `[1, 365]`，单个文件删不掉不影响其余（best-effort）；
- 4 个单测锁住文件名校验、日期往返、清理窗口口径。

| 能力 | Electron | Tauri | 影响 |
|---|---|---|---|
| `diagnostics:memory` | 真实快照 | **全 0 占位**（`bridge.rs:249`） | 内存面板永远显示 0 |
| `log:write` / `log:read` / `log:list-files` / `log:cleanup` | 完整 | `log:write`→`null`、`log:read`→`""` | **日志系统完全不落盘** |
| `worker::log_line` | — | **只 `println!` 到 stdout** | 关掉终端日志就没了 |
| 内置浏览器 | 有（常驻 webview，见 §4.4） | **无** | 功能缺失，但少一个 ~64 MB 的 guest 进程 |
| 更新 / 托盘 / pty / SSH / 渠道 | 有 | 无 | 桌面能力缺口 |

**最要命的一条**：Tauri 壳**没有任何文件日志**。现在排查内存只能靠外部 PowerShell 采样，壳自己不知道自己的内存。

---

## 4. 内存专项

### 4.1 实测基线（同一时刻，两套壳并存）

#### Tauri 整树 —— 733.9 MB / 8 进程

| PID | 角色 | WS (MB) | Private (MB) |
|---|---|---:|---:|
| 14692 | webview2 **renderer** | 234.7 | — |
| 32052 | webview2 **gpu-process** | 152.6 | — |
| 11952 | webview2 **browser（主）** | 145.6 | — |
| 18276 | WishfulClaw.Worker | 91.9 | 62.2 |
| 12964 | wishful-claw-shell | 53.5 | 22.0 |
| 26572 | webview2 utility | 40.4 | — |
| 31380 | webview2 utility | 19.5 | — |
| 30036 | webview2 crashpad | 9.6 | — |
| **合计** | **8** | **733.9** | — |

#### Electron 整树 —— 1374.0 MB / 6 进程

| PID | 角色 | WS (MB) |
|---|---|---:|
| 8768 | 渲染进程（最大） | 567.3 |
| 29556 | 渲染 / GPU | 282.1 |
| 26604 | Electron 主进程 | 274.4 |
| 18300 | WishfulClaw.Worker | 167.3 |
| 27468 | utility | 66.5 |
| 31196 | utility | 16.4 |
| **合计** | **6** | **1374.0** |

### 4.2 结构对照

| 角色 | Electron | Tauri | 差 |
|---|---:|---:|---:|
| 壳/主进程 | 274.4 | 199.2（browser 145.6 + shell 53.5） | **−75.2** |
| 渲染进程 | 567.3 | 234.7 | −332.6 |
| GPU | 282.1 | 152.6 | −129.5 |
| utility 等 | 82.9 | 69.5 | −13.4 |
| Worker | 167.3 | 91.9 | −75.4 |
| **合计** | **1374.0** | **733.9** | **−640.1（−46.6%）** |

### 4.3 ⚠️ 这张对照表**不能**证明「Tauri 更省内存」

控制变量没做到，至少三点不同：

1. **运行时长差 10 倍** —— Electron 从 13:23 跑到现在（4 小时+），Tauri 17:32 才起（数分钟）。Worker 差的 75 MB 纯粹是时长，同一份 C# 代码。
2. **负载不同** —— Electron 窗口里有真实会话与历史消息，Tauri 很可能还是空窗口。
3. **能力不同** —— Electron 挂了 2 个常驻 webview guest（约 64 MB，§4.4），Tauri 侧没有这个功能。

**唯一能确定的结论**：`199.2 vs 274.4`，**壳进程底座省约 75 MB（27%）**。这部分与负载无关，是结构性的。

**不能确定的**：渲染层那 332 MB 差距是「Tauri 真省」还是「Tauri 没加载内容」。**必须同一会话、同一操作序列、同一时长重测才能定性。**

### 4.4 渲染层内存的真正来源：**不是**内置浏览器的磁盘缓存

> ⚠️ **本节初版写错过，已修正。** 初版把 `Partitions\wishfulclaw-browser` 的 172.9 MB 磁盘占用当成「渲染层内存来源」的证据，并引用了废弃路径。两点都错，改正过程记录如下，避免重犯。

#### 错误一：查的是废弃路径

| 路径 | 大小 | 分区最后写入 | 状态 |
|---|---:|---|---|
| `%APPDATA%\WishfulClaw` | 805.4 MB | **2026-09-09** | 旧版遗留，早已不用 |
| `~/.wishful-claw/electron-user-data` | 448.8 MB | **2026-09-17** | **现役**（由 `--user-data-dir` 证实） |

初版引用的是 `%APPDATA%` 那个 —— 一个两个月前的残留。现役路径的分区 `Cache` 最后写入也是 9 月 17 日，**内置浏览器的磁盘缓存已一个多月没写过**。

#### 错误二：磁盘占用 ≠ 内存占用

现役分区构成（408.6 MB / 4,275 文件）：

| 子目录 | 大小 | 性质 |
|---|---:|---|
| `Cache` | 247.54 MB | HTTP 缓存（图片 / JS / CSS 落盘） |
| `Code Cache` | 152.23 MB | V8 字节码缓存 |
| `GPUCache` | 5.57 MB | 着色器缓存 |
| **`IndexedDB`** | **1.24 MB** | **站点本地数据** |
| `Local Storage` | 0.74 MB | localStorage |
| 其余 | < 1 MB | — |

**IndexedDB 只有 1.24 MB**。初版点名的「知乎 / GitHub / 澎湃」目录加起来不到 100 KB。**这些全是硬盘上的文件，与 RSS 无关。**

#### 真正的内存证据：webview 常驻进程

内置浏览器用 `<webview>` 标签实现（`BrowserPanel.tsx:510`、`FreeChatPage.tsx:197`），partition 固定 `persist:wishfulclaw-browser`（`src/shared/browser-plugin.ts:8`）。实测渲染进程是两个独立进程，**不是共享渲染进程组**（初版这句也错了）：

| PID | 启动时间 | WS (MB) | 身份判定 |
|---|---|---:|---|
| 8768 | 11-03 16:09 | 556.4 | 主窗口 —— 命令行独有 `--wishful-project-dir` |
| **27468** | **11-04 14:29** | **64.2** | 二级 renderer，无该参数 ⇒ **webview guest** |

关键在于 `FreeChatPage.tsx:195` 的注释：

> `每个已打开的站点一个常驻 webview；非当前的只是不绘制，不销毁。`

配合配置 `freeChatOpenTabIds: ["deepseek", "chatglm"]` —— 两个站点各挂一个常驻 webview，切走只变 `invisible`，**进程不销毁**。Chromium 对不可见 webview 会降帧降优先级，但不释放内存。

#### 结论修正

| 初版说法 | 实际 |
|---|---|
| 内置浏览器是渲染层内存大头的证据 | ❌ **它只占 64 MB**，不是大头 |
| 567 MB 渲染进程 = 主窗口 + 浏览器共享进程组 | ❌ **两个独立进程**：556 + 64 |
| 332 MB 差距「相当一部分」是功能差异 | ❌ 最多解释 64 MB，**其余无解释** |

**这不是坏消息，是好消息**：意味 556 MB 主窗口的问题跟换壳无关、跟内置浏览器无关，是**纯渲染层的独立问题**，可以单独治。也意味着「换 Tauri」那 75 MB 的壳收益是干净的、没有被浏览器功能差异污染。

> **后续实测（T-025，2026-11-04 晚）**：Tauri 生产壳真主界面 renderer 静置后 **158.2 MB**
> （全树 675.6 MB），420 秒无泄漏。其中 **JS 堆仅 35.3 MB**，约 133 MB 在堆外
> （V8 编译后代码 / DOM / layout / style / 共享内存）—— **大头不是 JS 活对象**，
> 所以靠减 DOM 与依赖，不靠调 GC 参数。详见
> [tauri-memory-report.md](./tauri-memory-report.md) §5.7。
>
> 但 Electron 侧那 556 MB（现测 821 MB，已跑 25 小时）**仍未同口径对照**，
> 差距是「Tauri 真省」还是「加载内容不同」仍无定论。

**代码里 S-247 的核心修复在**（`sidebar-sessions-signature.ts` 存在，`WorkspaceSidebar` 用签名订阅）。
原记录里「同病挂账 4 处」已逐处核实并处理，见下表 —— **旧记录已经过时**。
T-003 只是「把已知的宽订阅清掉」，不是「证明内存问题解决」。

**挂账 4 处的实际状态（2026-11-04 逐处核实）**：

| 位置 | 记录状态 | 实测结果 | 处理 |
|---|---|---|---|
| `search-dialog.tsx:47` | 挂账未修 | ✅ **早已修**（S-297，`recent-sessions.ts` 签名订阅，还有 14 条回归测试） | 无需动 |
| `search-dialog/recent-sessions.ts:7` | 挂账未修 | ✅ 同上，就是 S-297 的实现本体 | 无需动 |
| `DispatchDialog.tsx:54` | 挂账未修 | ❌ **确认是真宽订阅** | ✅ T-003 已修 |
| `TaskDetailPane.tsx:47` | 挂账未修 | ❌ **确认是真宽订阅** | ✅ T-003 已修 |

**T-003 的做法**（`src/renderer/src/components/taskboard/dispatch-targets.ts`）：

| 判据 | 说明 |
|---|---|
| 订阅什么 | 只订签名字符串（`buildDispatchTargetsSignature` / `buildSessionTitlesSignature`） |
| 怎么展开 | 真要渲染时 `useChatStore.getState()` 取值 + `useMemo(..., [signature])` |
| 哪些字段进签名 | 只进「会被渲染或会被派发参数读取」的：`id` / `title` / `projectId` / `workingFolder` |
| 哪些坚决不进 | `messages` / `messageCount` / `updatedAt` —— 每帧都变的字段进签名等于把修复作废 |
| 分隔符 | `\u0001` / `\u0002`（标题里带 `:` `\|` `,` 的概率远高于控制字符） |

回归测试 `tests/dispatch-targets-signature/program.ts`（14 条，`npm run test:dispatch-targets`），
其中两条**反向断言**才是修复本体：
「非项目会话 churn ⇒ 签名不变」「高频字段变化 ⇒ 签名不变」。


### 4.5 观测链路：两套壳各断各的

#### Electron 侧：代码完整，但被日志级别废掉

`src/main/diagnostics/` 两文件做得相当扎实：

- `memory-monitor.ts`（165 行）：5s 采样 `app.getAppMetrics()` + `worker/memory` 端点；5min 落一次日志；单进程 >1.5 GB 或 Worker 托管堆 >800 MB 记 Warn，同 pid 十分钟去重。
- `memory-shape.ts`（129 行）：纯函数层，**明确拆出来为了「能测」**，注释里还记录了一个真实事故 —— Worker 内存曾因 camelCase/PascalCase 字段名不一致**一直记 0**，563 MB 的真实占用从没进过日志。

**但实测结果：今天 4 小时日志里，`role=` 采样行一条都没有。**

根因（已逐行核实）：

| 步骤 | 位置 | 事实 |
|---|---|---|
| 1 | `src/shared/logging.ts:10` | `DEFAULT_LOG_LEVEL = 'error'` |
| 2 | `settings/general.json` | 实际配置 `"logLevel": "warn"` |
| 3 | `src/main/index.ts:298` | `initializeLogLevelFromSettings()` —— **先**应用持久化级别 |
| 4 | `src/main/index.ts:353` | `startMemoryMonitor()` —— **后**启动 |
| 5 | `memory-monitor.ts:105/111/119` | 落日志用 `logInfo(...)` |

⇒ `minLevel = 'warn'`，`logInfo` 全部被过滤。**监控在跑，采样在采，日志一条不写。**

这不是「没做」，是「做了但静音」。而且这个失败模式**不报错、不崩、界面正常** —— 属于最难发现的那类。

#### Tauri 侧：原本完全没有，现已补齐（T-002）

**修复前（2026-11-04 前的状态，留档）**：

- `bridge.rs:249` 的 `diagnostics:memory` 返回 `{rss:0, heapTotal:0, heapUsed:0, external:0}` —— 全 0 占位。
- `worker::log_line` 只 `println!` 到 stdout（`worker.rs`），没有任何文件落盘。
- 没有采样定时器、没有阈值、没有 `worker/memory` 调用。

⇒ 换壳之后，内存问题彻底失明。

**修复后（T-002 已实现，`cargo check` + 5 个单测通过）**：

新增两个模块，`bridge.rs` 只留分派，不再堆实现：

| 模块 | 职责 | 关键决策 |
|---|---|---|
| `src/tauri/src/memory.rs` | 采样 + 阈值 + 落盘 | **按进程树枚举**，不是按名字匹配 |
| `src/tauri/src/log.rs` | 文件日志 | 格式对齐 Electron `logger.ts` |

四个实现点：

1. **为什么必须按进程树而不是按进程名**
   Electron 的 `app.getAppMetrics()` 一次拿到全部子进程；Tauri 没有等价 API ——
   WebView2 的进程由 Runtime 自己管，壳拿不到句柄列表。所以从 `std::process::id()`
   出发，用 `sysinfo` 建 parent→children 映射后向下遍历。
   按名字抓会混进别人的进程（**实测踩过**：一次遍历混进 esbuild / powershell / node，
   合计虚报 3.9 GB）。

2. **WebView2 角色靠 `--type=` 分流**
   进程名统一是 `msedgewebview2.exe`，只能靠命令行区分：
   `--type=renderer` → renderer、`--type=gpu-process` → gpu、
   `--type=utility`/`crashpad-handler` → utility、无 `--type` → 浏览器主进程。
   这段逻辑有单测（`memory::tests::webview2_roles_split_by_type_flag`），
   因为它写错**不会报错**，只会让面板显示一个错的分类。

3. **worker 走已有的 `worker/memory` 端点，字段必须按 camelCase 读**
   C# 侧 `SystemMemorySnapshot` + `JsonNamingPolicy.CamelCase`，
   按 PascalCase 读会**每个字段都 miss ⇒ 悄悄记成一行 0**。
   这正是 S-247 记录过的真实事故（563 MB 从没进过日志）。
   现在有单测锁住形状（`worker_dump_keys_are_camel_case`）。
   另外 `pid == 0` 判为「没量到」，返回 `None` —— 假数据比缺数据更坏。

4. **落盘走 `write_diagnostic_log`，不过滤日志级别**
   与 Electron 侧修完之后的逻辑同一个理由：采样是遥测数据不是噪音，
   被 logLevel 吞掉就等于排查时零数据，而且**不报错、不崩、界面正常**。
   节奏：5 秒采一次（面板用）、5 分钟写一次盘（趋势用）。

**口径对齐（能横向比是这套东西的唯一价值）**：

| 项 | Electron | Tauri | 一致？ |
|---|---|---|---|
| 单位 | 字节（`memory-shape.ts` 换算） | 字节 | ✅ |
| 分类 | main/renderer/gpu/utility/other | 同 | ✅ |
| 采样间隔 | 5 s | 5 s | ✅ |
| 落盘间隔 | 5 min | 5 min | ✅ |
| 阈值 | 单进程 1.5 GB / Worker 托管堆 800 MB | 同 | ✅ |
| 日志行格式 | `memory role=... pid=... ws=...` | 同 | ✅ |
| 首次读取 | 现采一次，不留白 | `json_or_capture` 同 | ✅ |
| 峰值 | `peakWorkingSetSize`（Electron 有） | **0**（无跨平台 API） | ❌ 见下 |

**已知局限，写清楚免得误判**：

- `peakWorkingSetBytes` 恒为 0。`ProcessMemoryCounters` 有
  `PeakWorkingSetSize`，但 `sysinfo` 不暴露跨平台接口。
  **不编造** —— 面板上那个 0 是真的没量到，不是真的没峰值。
- 日志日期用 UTC，Electron 用本地时间。**两边并排看时同一时刻会落到不同文件**。
  当前不影响单边趋势分析；真要并排比时再统一（已进风险清单 R9）。
- 采样循环由 `start_monitor` 启动，`AppState.memory` 与循环**共享同一个
  `Arc<Latest>`**。各持一份的话面板永远读不到循环写进去的数。


### 4.6 数据分层看结论

把上面拼起来，「内存占用奇高」这个问题现在可以拆成三层，**每层的责任方不同**：

| 层 | 占用（Electron 实测） | 主因 | 换 Tauri 有用吗 |
|---|---:|---|---|
| 壳进程 | 274.4 MB | Electron 主进程底座 | ✅ **省 75 MB（确定）** |
| 渲染层 | 567.3 MB（主窗口 556.4 + webview guest 64.2 中的一部分） | **主窗口自身**（25 小时累积），内置浏览器只占 64 MB | ❌ **无法靠换壳解决**（WebView2 = Chromium） |
| GPU | 282.1 MB | Chromium 合成层 | ❌ 无法省 |
| Worker | 167.3 MB | 运行时长累积 | 🟡 与壳无关，需单独治 |

**所以「跑通 Rust 壳」和「解决内存问题」是两条独立的线。** 前者换底座、省 75 MB；后者必须回到渲染层和 Worker，跟换不换壳没关系。这个预期如果一开始不纠正，后面会一直在错的地方找答案。

---

## 5. 风险清单

按「会不会咬人」排序。

| # | 风险 | 证据 | 严重度 | 状态 |
|---|---|---|---|---|
| R1 | **两套壳都缺内存观测** | Electron 被 `logLevel=warn` 静音；Tauri 无实现 | 🔴 高 | ✅ T-001/T-002 已修 |
| R2 | **Tauri 无文件日志** | `log_line` 仅 stdout；`log:write` 空实现 | 🔴 高 | ✅ T-002 已修（文件落盘）+ T-004（日志页四接口） |
| R3 | **IPC 74.4% 靠猜名字** | 90 个 channel 显式覆盖 23 | 🟠 中高 | ⬜ 未动 |
| R4 | **主窗口渲染进程 556 MB（25 小时累积），来源未定性** | 已排除内置浏览器（仅 64 MB）；S-247 修复在，挂账 4 处已核（2 处早已修、2 处 T-003 修掉） | 🟠 中高 | 🟡 代码侧已清，**仍缺采样曲线** |
| R5 | **版本号撞车未解决** | `tauri.conf.json` / `Cargo.toml` 均 `1.0.6`，撞主仓在途 | 🟡 中 | ⬜ 未动 |
| R6 | **同语义双实现漂移** | C# / TS 两侧各写一遍工具、权限、协议常量 | 🟡 中 | ⬜ 未动 |
| R7 | **crate 名仍叫 `wishful-claw-shell`** | `Cargo.toml` | 🟢 低 | ⬜ 未动 |
| R8 | ~~2 条 dead_code 警告~~ | ~~`AppState.project_dir`、`Worker.endpoint`~~ | — | ✅ **已清零（T-023）**：`project_dir` 改为真实输出到日志，`reset_unhandled_summary` 加 `#[cfg(test)]` |
| R9 | **两套壳日志日期时区不一致** | Tauri 用 UTC，Electron 用本地时间 | 🟡 中 | ⬜ 新增，见 §4.5 |
| R10 | ~~`peakWorkingSetBytes` 恒为 0~~ | — | — | ✅ **已修（T-020）**：改读 `PeakWorkingSetSize`，但注意它是进程生命期最高水位，不是采样高点 |

> **R1/R2 修完之后的新问题**：观测有了，但**还没有一条真实的采样曲线**。
> 链接被运行中的壳锁住（`wishful-claw-shell.exe` 占用），
> 需要关掉当前实例重编，然后跑 30 分钟拿到第一个时间序列。
> 在那之前，R4（556 MB 主窗口）仍然只能挂账。

> **2026-11-04 后续（T-020 / T-021 / T-022）**：观测链路已经跑通并有据可查，同时推翻了三条旧结论 ——
>
> | 旧结论 | 实测 | 详见 |
> |---|---|---|
> | 壳读数偏小是 `sysinfo` 权限不足 | 不是，是采样时机太早（窗口后 56 ms） | memory-report §5.2 |
> | 「dev server 导致内存高，生产会好」 | dev 176.5 vs prod 176.2 MB，差 0.3 MB | memory-report §5.4 |
> | 采样循环常驻 0.78% CPU 无所谓 | 渲染层零调用 = 纯浪费，已改按需采样 | memory-report §5.3 |
>
> **R4 的性质因此要改口**：主窗口那 176 MB（静置后）不是「累积泄漏」也不是「dev 开销」，
> 是应用本体的稳态占用。要降只能动渲染层依赖与打包（`index` chunk 5.37 MB），
> 与壳无关，也与观测链路无关。


### 顺带发现的既有问题

`src/tauri/src/worker.rs` 模块注释里记录了一个**已经踩过的坑**，值得留档：

> 第一版用同步 `std::fs::File` + `try_clone`，结果**所有 worker 请求静默挂死**。原因是 Windows 对同步句柄的 I/O 在同一个 FILE_OBJECT 上串行化，`try_clone` 的两个句柄共享 FILE_OBJECT，读线程阻塞在 `ReadFile` 时写线程的 `WriteFile` 被挡死。
> 换成 tokio `NamedPipeClient`（重叠 I/O，同一句柄全双工）后消失。

这个坑如果后面有人想「简化掉 tokio 依赖」，会重新踩一遍。

---

## 6. 建议的下一步

按「投入产出比」排序，不做完 R1/R2 之前，任何内存结论都是猜的。

### P0 —— 补观测（做完才谈得上优化）

1. ✅ **Electron 侧先把日志级别问题修掉**（T-001）
   - `memory-monitor.ts` 的采样行改走 `writeDiagnosticLog`（不过滤），不走 `logInfo`。
   - **判断依据**：修完后日志里应出现 `role=` 行，5 分钟一条。

2. ✅ **Tauri 侧补等价实现**（T-002）
   - 新增 `src/tauri/src/memory.rs`：`sysinfo` 按**进程树**采样，含 WebView2 全部角色；
   - 新增 `src/tauri/src/log.rs`：文件日志 + `write_diagnostic_log`（不过滤级别）；
   - worker 走**已有**的 `worker/memory` 端点，**严格按 camelCase 读**；
   - `diagnostics:memory` 从占位改成真实数据（读 `Arc<Latest>` 缓存，首次现采）；
   - 5 个单测锁住 WebView2 角色分类与 worker 字段形状。
   - **验证**：`cargo check` 通过、`cargo test` 5/5 通过。
   - **未验证**：完整链接（exe 被运行中的壳占用）。

### P0.5 —— 拿到第一条真实曲线（已完成，T-025）

0. ✅ **跑了 420 秒静置曲线**，但中途发现一个前置 bug 让数据全废：
   release 壳根本没内嵌资产（`custom-protocol` 未启用），一直在连 `devUrl` ——
   而且之前那次 176 MB 测的还是 **SplashPage**，不是主界面。
   修掉之后（T-024）才拿到真曲线：全树 800 → 753 MB，静置更久降到 **675.6 MB**，
   renderer 232.7 → 158.2 MB，**无泄漏**。详见 [tauri-memory-report.md](./tauri-memory-report.md) §5.7。
   - ✅ 日志出现 `[main] memory role=...` 行；
   - ✅ 诊断面板显示真实数字；
   - ✅ 进程数 ≥ 6。

### P1 —— 拿到可比数据

3. **受控对比**：同一会话、同一操作序列、同一时长。⚠️ 目前 Electron 那 1962 MB / 821 MB
   是跑了 25 小时的实例，**不能**直接和刚起的 Tauri 实例比。
4. ✅ **内置浏览器的真实成本已定性**：不是 408 MB 磁盘缓存（那是硬盘），
   常驻 `webview` guest 实测只有 **64.2 MB**。`freeChatOpenTabIds` 有两个站点 ⇒ 两个 guest。
5. **定性主窗口 renderer**：Tauri 侧 158 MB 中约 **133 MB 在 JS 堆外**（GC 后 JS 堆仅 35.3 MB），
   说明大头是 DOM/layout/编译后代码，不是 JS 活对象。靠减 DOM 与依赖，不靠调 GC。
   宽度订阅挂账 4 处（`search-dialog.tsx:47`、`recent-sessions.ts:7`、`DispatchDialog.tsx:54`、`TaskDetailPane.tsx:47`）仍未修。

### P2 —— 治理

5. **Worker 4 小时涨 1.8 倍**（91.9 → 167.3 MB）：有了采样曲线才能区分「正常增长」与「泄漏」。
6. **IPC 覆盖率**：把 67 个未显式覆盖的 channel 按域补齐，或至少给 `guess_worker_method` 加一个「猜出方法后先 ping 一次再转发」的校验。
7. **版本号与 crate 名**：本仓应使用独立串（如 `0.0.1-work`），避免与主仓 `v1.0.6` 混淆。
8. **首屏 chunk 治理**（T-026）：`index` 5.15 MB 单文件。`MainLayout`(340 KB) 与
   `SettingsPage`(674 KB) 都是静态 import 却互斥渲染，是可确定的拆分点。
   已定量：`gpt-tokenizer` 9.4%、`katex` 10.7%、`lucide-react` 10.5%，**无单一巨型依赖**。

---

## 附录：复现命令

```powershell
# 1. 构建 Tauri 壳
cd src\tauri; cargo build

# 2. 启动（跳过 dotnet build）
node scripts\dev-tauri.mjs --no-build

# 3. 进程内存（WS / Private）
Get-Process | Where-Object { $_.ProcessName -match 'wishful-claw-shell|WishfulClaw|msedgewebview2' } |
  Select-Object Id, ProcessName,
    @{n='WS_MB';e={[math]::Round($_.WorkingSet64/1MB,1)}},
    @{n='Priv_MB';e={[math]::Round($_.PrivateMemorySize64/1MB,1)}} |
  Sort-Object WS_MB -Descending

# 4. webview2 角色（renderer / gpu-process / browser / utility）
Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ForEach-Object {
  $t = if($_.CommandLine -match '--type=([a-z-]+)'){ $matches[1] } else { 'browser(main)' }
  [pscustomobject]@{ PID=$_.ProcessId; Type=$t; Parent=$_.ParentProcessId }
}

# 5. 进程树（按父进程归到具体壳）
Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'WishfulClaw|msedgewebview2|wishful-claw-shell' } |
  Select-Object ProcessId, ParentProcessId, Name

# 6. 内存采样是否真的落盘（关键验证）
Select-String -Path "$env:USERPROFILE\.wishful-claw\logs\2026-11-04.log" -Pattern "role="

# 7. 内置浏览器分区体积（现役路径！旧的 %APPDATA%\WishfulClaw 已废弃）
$part = "$env:USERPROFILE\.wishful-claw\electron-user-data\Partitions\wishfulclaw-browser"
Get-ChildItem $part -Recurse -File | Measure-Object Length -Sum
# 注意：这是磁盘占用，与内存无关。内存要看 webview guest 进程（附录 4/5）

# 8. webview guest 识别：主窗口有 --wishful-project-dir，guest 没有
Get-CimInstance Win32_Process -Filter "Name='WishfulClaw.exe'" | ForEach-Object {
  $isMain = $_.CommandLine -match '--wishful-project-dir'
  [pscustomobject]@{
    PID = $_.ProcessId
    角色 = if($isMain){ '主窗口' } elseif($_.CommandLine -match '--type=renderer'){ 'renderer/webview guest' } else { '-' }
    WS_MB = [math]::Round((Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).WorkingSet64/1MB,1)
    启动时间 = (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).StartTime
  }
} | Format-Table -AutoSize
```

---

*本文所有数字均为 2026-11-04 实测；推测部分已明确标注。*
