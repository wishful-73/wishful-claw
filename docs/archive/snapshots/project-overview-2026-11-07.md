# 项目全面分析（2026-11-07）

> **实测时间**：2026-11-07 13:20 ~ 13:45，当前工作树 `D:\claw\wishful-work`，分支 `dev/t3-iter-1`，HEAD `512993b`，工作树干净。
>
> **本文定位**：`docs/` 下已有 8 份分析文档，都是「某一轮的专项诊断」。本文是**当前时刻的全景快照 + 已知债务清点**，回答「这仓现在是什么、缺什么、下一步干什么」。
>
> **数字口径**：行数 / 文件数一律标「快照值」，改代码就会变。IPC 覆盖率、版本号、回归套件数是**当场跑脚本得的**，不是抄旧文档。
>
> | 文档 | 定位 | 时点 |
> |---|---|---|
> | [`project-analysis.md`](../main-repo/project-analysis.md) | 架构通识 + 风险清单 R1~R10 | 11-04 |
> | [`tauri-shell-and-memory-analysis.md`](../../tauri-shell-and-memory-analysis.md) | 换壳动因 + 内存首次定性（内存部分已被推翻） | 11-04 |
> | [`project-analysis-2026-11-05.md`](./project-analysis-2026-11-05.md) | 内存真凶定位（Worker 组包放大 + 会话缓存无淘汰） | 11-05 |
> | [`analysis-2026-11-05-round2.md`](../main-repo/analysis-2026-11-05-round2.md) | 放大链路专查 | 11-05 |
> | [`project-baseline-2026-11-06.md`](./project-baseline-2026-11-06.md) | 全貌收口（前一份全景） | 11-06 |
> | [`tauri-ipc-coverage.md`](../../tauri-ipc-coverage.md) | IPC 逐通道覆盖（数字以它为准） | 11-07 |
> | [`tauri-memory-report.md`](../../tauri-memory-report.md) | 内存实测原始数据 | 11-07 |
> | [`upstream-bugs-2026-11-06.md`](../main-repo/upstream-bugs-2026-11-06.md) | 主仓缺陷同步台账 | 11-06 |
> | **本文** | **全景 + 债务清点 + 下一步** | 11-07 |

---

## 0. 一句话结论

**同一份 React 前端，两套宿主：Electron 壳是主仓的正式形态（完整可用）；Rust/Tauri 壳已跑通主链路（IPC 覆盖 41.9%），但宿主能力面还缺 4 个辅助窗口；内存的两条主要放大链路已修并复测通过，剩下的不是泄漏而是平台门槛成本；当前最大的工程债不在功能，在「壳侧大文件普遍没有豁免标记」和「编号登记有缺口」。**

六个硬数字：

| 指标 | 实测值 | 怎么得的 |
|---|---|---|
| IPC 覆盖率 | **153 / 365 = 41.9%** | `node scripts/probes/ipc-gap-scan.mjs` |
| 其中真有调用方的缺口 | **68 条**（另 144 条零调用方） | 同上 |
| 分母外通道未处理 | **36 / 41 条** | 同上（对应 4 个没做的辅助窗口） |
| dev 壳进程树 | **8 进程 / 711 MB**（运行 11 分钟） | `Get-CimInstance Win32_Process` 遍历子树 |
| 需求登记 | **127 个唯一编号 / 129 行**，`T-001 ~ T-128` | `docs/PROGRESS.md` 解析 |
| 超 500 行文件 | **55 个**，其中 **11 个无豁免标记** | 扫 `src/` 全量 |

---

## 1. 项目是什么

### 1.1 形态

桌面 AI Agent 应用。核心设计是**前后端彻底分离**：

```
渲染层（React 19）          src/renderer   801 文件 / 143,238 行
   │                        只管画，不持有会话历史
   │  MessagePack IPC（两种线格式：JSON 与 :msgpack 二进制）
   ▼
宿主（二选一，接口语义对齐）
   A. Electron 主进程       src/main      188 文件 / 30,676 行   ← 主仓正式形态
   B. Rust/Tauri 壳         src/tauri/src  40 文件 / 13,293 行   ← 本仓实验主线
   │
   │  命名管道帧协议（MessagePack，异步全双工）
   ▼
C# Worker（.NET 11）        src/runtime   412 文件 / 66,733 行   ← 七层架构，两套壳共用
```

**关键设计**：渲染层一行不改。Tauri 壳靠 `src/tauri/shim/api-shim.js`（705 行）注入出与 Electron preload 完全一致的 `window.api` 形状，前端感知不到宿主换了。

### 1.2 本仓与主仓的关系

| 项 | 主仓 `wishful-73/wishful-claw` | 本仓 `wishful-work` |
|---|---|---|
| 关系 | 正式产品线 | 从主仓 v3-iter-7 发版点后拉出的**实验仓** |
| 迭代编号 | `v3-iter-{M}`，需求 `S-{NNN}` | `t3-iter-{M}`，需求 `T-{NNN}`（三位补零）<br>（2026-11-09 起；此前为 `w3-iter-{M}`） |
| 产品名 | `WishfulClaw` | `Wishful Work`（exe / 窗口 / 托盘 / Cargo 包名） |
| 数据目录 | `~/.wishful-claw` | 开发落 `~/.wishful-claw-tauri-dev` |
| dev 端口 | 5173 / CDP 9333 | **5273 / CDP 9334** |
| 主线目标 | 持续做新迭代 | ① 跑通 Rust 壳 ② 解决内存问题 |

改动默认**不自动**回灌主仓，要不要同步由负责人裁定。主仓的缺陷修复会挑选同步（见 `upstream-bugs-2026-11-06.md`）。

### 1.3 代码规模（2026-11-07 快照）

| 目录 | 文件 | 行数 | 说明 |
|---|---:|---:|---|
| `src/renderer` | 801 | 143,238 | React 前端（`.ts/.tsx` 口径） |
| `src/main` | 188 | 30,676 | Electron 主进程（同上） |
| `src/shared` | 22 | 3,113 | 前后端共享类型与常量 |
| `src/preload` | 2 | 208 | Electron preload 桥 |
| `src/runtime` | 412 | 66,733 | C# 七层（`.cs`） |
| `src/tauri/src` | 40 | 13,293 | Rust 壳（`.rs`） |
| `src/tauri/shim` | 1 | 705 | `api-shim.js` |
| `tests` | 86 + 125 | 16,208 + 17,015 | C# 回归 `.cs` / TS 套件 |
| `scripts` | 111 | 12,473 | 构建 + 门禁 + 探针（`.mjs`） |

**仓库体积**（排除 `node_modules` / `target` / `obj` / `bin`）：**96.6 MB**。其中 `docs/` 占 10 MB（787 个 md 文件）。

---

## 2. Rust 壳进度

### 2.1 已经跑通的（不是「能编译」，是「能干活」）

当前活着的 dev 壳：**PID 10464**（`D:\claw\wishful-work\src\tauri\target\debug\wishful-work.exe`），13:19:18 启动。

进程树实测（13:28 采样）：

| PID | 进程 | 角色 | WS |
|---:|---|---|---:|
| 10464 | `wishful-work.exe` | Rust 壳 | 74.3 MB |
| 27532 | `WishfulClaw.Worker.exe` | C# worker（**Release** 构建） | 81.3 MB |
| 28300 | `msedgewebview2.exe` | browser（宿主） | 141.3 MB |
| 28232 | `msedgewebview2.exe` | gpu-process | 137.3 MB |
| 24448 | `msedgewebview2.exe` | **renderer** | 208.6 MB |
| 12164 | `msedgewebview2.exe` | utility | 38.9 MB |
| 14776 | `msedgewebview2.exe` | utility | 19.7 MB |
| 21616 | `msedgewebview2.exe` | crashpad-handler | 9.7 MB |
| | | **合计 8 进程** | **711 MB** |

worker 走的是 `bin/Release/net11.0/`（T-031 之后 Release 优先），不是 Debug。

**壳侧能做的**（`src/tauri/src/` 40 个文件，按能力域）：

| 模块 | 行数 | 承载 |
|---|---:|---|
| `bridge.rs` | 998 | 唯一入口 `bridge_invoke`：四层分派（worker 直通 → 诊断 → 壳本地 → 兜底猜测） |
| `main.rs` | 940 | 启动编排、单实例锁、`SetWindowSubclass` 拦 `WM_SIZE`、hover 清理、CDP 参数 |
| `fs.rs` | 794 | `fs:*` 全套（读写 / glob / grep / 监听 / 二进制），**必须壳做**——worker 侧零 `fs/` 注册 |
| `memory.rs` | 613 | 进程树采样 + WebView2 角色分类 + LOH/累计分配 |
| `worker.rs` | 547 | 命名管道客户端 + `agent/stream` 零重编码快路径 |
| `desktop/{capture,input,grid}` | 1,246 | 截图（BitBlt）/ 输入注入 / 相对坐标网格 |
| `plugin_view.rs` / `pane.rs` | 792 | 插件视图窗口 / 子 WebView 面板 |
| 其余 25 个模块 | — | 剪贴板 / cron / git / http / log / mcp / 通知 / 托盘 / 自启 / 反向上游请求 / 记忆整理调度器 … |

### 2.2 IPC 覆盖：静态口径 vs 运行时真相

**静态扫描**（`scripts/probes/ipc-gap-scan.mjs`，只认代码里的字面量）：

```
权威分母 365（messagepack-channel-routing.ts）
壳侧已覆盖 153  (41.9%)
缺口 212   其中被真实调用 68、零调用方 144
Rust 字面量 469 条 / 前缀族 4 个：session-follow-up: git: pane: update:
```

自检 `ipc-gap-verify.mjs` **12/12 通过**，已挂进 `npm test` 的静态守卫段。

**但这个口径把问题说小了。** 壳运行时日志里有两条独立信号。用新探针 `scripts/probes/ipc-runtime-gap.mjs` 复算（**全量 36 个日志文件**）：

```
node scripts/probes/ipc-runtime-gap.mjs
──────────────────────────────────────
worker 已注册方法   249 个（src/runtime 全树 Register("...")）
未登记 channel       878 次 / 121 条通道   （走兜底转发）
兜底猜错             445 次 / 106 条通道   （用户点了没反应）
兜底救回             433 次              （worker 认识，只是壳没登记分支）
```

| 信号 | 含义 | 实测 |
|---|---:|---|
| `未登记 channel` | 壳侧没有专门分支，走兜底转发 | **878 次 / 121 条 / 13 域** |
| `兜底猜错 … worker 不认识` | 兜底也救不回来，**用户点了没反应** | **445 次 / 106 条** |
| 兜底救回（差值） | worker 认识，只是壳没登记分支 | **433 次** |

**`兜底救回 433 次` 这个数很关键**：它证明「未登记 = 坏掉」不成立 —— 近一半未登记通道靠兜底转发正常工作。判据只能是「兜底猜错」，不能是「未登记」。

也就是说：**静态说 68 条，运行时实际有 106 条在报错**。差的那批不是静态扫描漏了调用点，而是**调用方藏在动态拼接里**（`IPC[someVar]`、store 里的循环注册），静态匹配字符串抓不到。

失败按域的分布（全量日志累计，同一条通道可能被多次重试）：

| 域 | 失败次数 | 通道数 | Electron 侧实现文件 | 迁到 Rust/worker 的可行性 |
|---|---:|---:|---|---|
| `ssh` | **180** | 42 | `ssh-handlers.ts`(198) + `ssh-fs-handlers.ts`(393) | ❌ 依赖 `ssh2` 原生库，需整套 SSH/SFTP 连接池 |
| `plugin` | 83 | 23 | `channel-feishu-handlers.ts` + `index.ts` | 🟡 需评估 |
| `plugin-asset` | 36 | 11 | `plugin-asset-handlers.ts`(89) | 🟡 纯文件 + HTTP，可迁 |
| `terminal` | 32 | 7 | `terminal-handlers.ts`(613) | ❌ 依赖 `node-pty` 原生模块 |
| `mcp` | 25 | 4 | `mcp-handlers.ts`(350) | ✅ **零 Electron 导入、零原生依赖，最该先搬** |
| `process` | 20 | 3 | 散在 `misc-handlers.ts` | 🟡 纯 `child_process` |
| `browser` | 19 | 3 | `misc-handlers.ts` | ❌ 绑 WebView2 / BrowserView |
| `launcher` | 14 | 5 | `ipc.ts` | 🟡 |
| `agent-runtime` | 13 | 1 | `native-agent-runtime.ts`(346) | 🟡 |
| `commands` / `file-search` | 7 / 7 | 1 / 3 | `ipc.ts`、`file-search.ts` | 🟡 |
| `clipboard` | 6 | 2 | `clipboard-enhancer.ts` | 🟡 壳已有 `clipboard.rs`，可能只是没接 |
| `main-window` | 3 | 1 | `main-window-config.ts` | ✅ 壳内 `window.rs` 已有，纯接线缺失 |

**为什么会大面积兜底失败——根因不是「通道名猜错」**

我把 106 条失败通道的兜底目标逐个拿去比对 worker 实际注册的方法（`src/runtime/**/ *Module.cs` 里的 `Register("...")`，全树共 **249 个**）：

> **106 条全部不在 worker 的方法表里。W 类命中数 = 0。**

`bridge.rs` 的 `guess_worker_method` 只是做 `域:实体:动作 → 域/实体-动作` 的字符串改写（`db` 特例）。但这个改写只有在 **worker 真的实现了那个方法** 时才有意义。而 ssh / terminal / browser / launcher 这些域的能力 **从来只存在于 Electron 主进程**（Node 侧的 `ssh2`、`node-pty`、`webContents`），worker 里连一个 `ssh/` 前缀的方法都没注册过。

对照 `bridge.rs` 自己的注释——它明确写了拒绝「静默假成功」的理由，这个改造是对的：以前 `launcher:get-config` 会「成功」返回 `{error: ...}`，界面当配置对象读，**字段全是 undefined，用户看到点了没反应、日志里也没异常**。现在至少会抛 Err、能 toast、能进日志。**兜底猜错从隐性 bug 变成显性报错，这是进步，不是退步。**

**关键判断**：补缺口没有捷径，正确姿势是「**实现能力**」不是「加一行转发」。T-124 已重分类过一次，T-129 用运行时数据再次证实，并量化了 W 类为 0。

**分母外 41 条，壳侧未处理 36 条**，对应 4 个还没做的辅助窗口：

| 窗口 | 通道 | 需求号 |
|---|---:|---|
| 快速启动器 | `launcher:*` 16 | T-072 |
| 剪贴板历史 | `clipboard:*` 8 | T-072 |
| 文件搜索 | `file-search:*` 5 | T-072 |
| 主窗口配置 | `main-window:*` 4 | T-072 / T-070 的 `--hidden` 也挂在这 |

`vite.renderer.config.mts` 把这 4 个 HTML 入口**全编进了 `dist-renderer`**（124 文件 / 16.36 MB），但 `tauri.conf.json` 的 `app.windows` 是空数组、`capabilities/default.json` 只放行 `["main"]` —— **产物齐全，运行时打不开**。

### 2.3 三个结构性缺口

| 缺口 | 优先级 | 状态 |
|---|---|---|
| 多窗口面（4 个辅助窗口） | P2 | ⬜ T-072，产物齐全但无宿主 |
| 全局快捷键 | P3 | ⬜ T-073，主仓靠 PowerShell + `SetWindowsHookEx` 桥接进程实现，不是 `globalShortcut` 一行能搞定 |
| `ssh:*` 命令面 | P2 | 28 条通道零实现 |

---

## 3. 内存：定性与边界

### 3.1 判据（别再搞错）

**看能不能回落，不看数值高低。** 必须和 `usedJSHeapSize` 一起看。

- `peak` 是历史最高，`ws` 是当前。**renderer 能回落 ⇒ 峰值不是泄漏**；worker 只涨不降 ⇒ 真问题。
- `private` 和 `managed` 要分开看。本轮曾靠 `private > WS` 的「倒挂」才挖出 worker。
- worker 的 `ws` 是工作集，会随 GC 抖动。判泄漏看 `managed` / `loh`。

### 3.2 已治愈的两条链路（有实测）

| 链路 | 原始病灶 | 修复 | 复测结果 |
|---|---|---|---|
| 反复截图 | base64 进 LOH，`frag=406.7 MB` | T-041/042/045/049 + T-033 LOH 压缩 | **40 次往返 heap 净 -0.1 MB**，`loh=1.8 MB`，`frag=3.9 MB` |
| 组包放大 | 每轮把全会话图片重拼 **5.13x** | T-045 三层（一遍判完 / `WriteDataUrlUtf8` / 只判形态） | 降到 **2.59x**，回归 11 套全绿 |
| 会话缓存驻留 | `SessionConversationManager` static 字典无淘汰 | T-040（2h 闲置 + 上限 8 条 + 每 10 分钟后台 Timer） | **容量闸运行时已验**：`resident=8 reason=capacity` 真实触发 3 次，13 轮负载 `sessionCount` 精确卡在 8 |
| `request_debug` 全量 body | 每轮推整份 base64 到 renderer | T-049 `RequestDebugBodyTrimmer` | 11,983,135 → **2,695 字符（0.02%）** |

**壳自己的日志**（`memory.rs` 的 `role=worker` 采样行）三天对比：

| 日期 | 采样数 | worker ws 峰值 |
|---|---:|---:|
| 11-05 | 241 | **1096.5 MB** |
| 11-06 | 95 | 92.8 MB |
| 11-07 | 23 | 96.4 MB |

**降 11 倍。** `frag` 上限从 406.7 MB 降到 11.6 MB（差 35 倍）。

### 3.3 已证伪的假设（别再查）

| 假设 | 结论 |
|---|---|
| Server GC 能省 | ❌ 假。默认就是 Workstation GC，`DOTNET_gcServer=0` 纹丝不动 |
| 换 AOT 能省那 212 MB | ❌ 假。AOT worker 的 `managed` 仍是 212.7 MB，一字不差；只省 23 MB 工作集 |
| renderer 是主因 | ❌ 假。静置 420 s 越降越低 |
| `SessionSummaryPanel` 全量 `SELECT *` 撑 2-4G | ❌ 假。全库仅 5 会话命中，合计 12.3 MB |
| 「切过的会话数」驱动增长 | ❌ 假。只有**发过消息**的会话建后端条目 |

### 3.4 剩下的真实成本（不是泄漏）

- renderer `private` 比 `jsHeap` 高出的 ~171 MB = V8 编译码 + DOM + WebView2 共享内存。**GC 动不了，也不随会话涨**。
- `gpu-process` 137.3 MB（本机实测）= WebView2 默认开销，**非本仓可控**。
- 8 进程 711 MB 里，Rust 壳自己只占 74.3 MB（10.5%）。

### 3.5 还没验的（诚实记账）

- **长时间挂机下 LOH 是否重新堆积**：11-06/11-07 两天的日志里 `sessions` 从未大于 0，dev 壳从没跑过「发消息 → 建会话 → agent 干活」的完整长跑。
- **T-040 时间闸（2h 闲置）有没有真触发过**：**容量闸已运行时验证通过**（`reason=capacity` 真实触发 3 次、`resident=8`、13 轮负载不破 8 条）；**时间闸 `reason=idle` 仍零条**，运行时没等满 2 小时。别拿容量闸的结论顺延过去。详见 `tauri-memory-verification.md` §5.1.1。
- **反复读图**（非截图）：未单独压测。

---

## 4. 质量体系

### 4.1 测试规模

| 面 | 数量 | 跑法 |
|---|---:|---|
| TS 套件（`npm run test:*`） | **96** | `npm test -- --ts-only` |
| C# 回归（`WishfulClaw.*RegressionTests`） | **35** | `npm test -- --csharp-only` |
| Rust 单测（`cargo test`） | 233+ passed | `cd src/tauri && cargo test` |
| 探针脚本（`scripts/probes/`） | **124** | 各脚本自带用法头注释 |

`tests/` 目录共 **131** 个子目录 = 35 个 C# 回归套件 + 96 个 TS 套件工程，一一对应。

> `package.json` 里 `test:*` 有 97 条，但 `test:clean` 是清理 `.wishful-claw/tmp` 的工具脚本、不跑测试，**真正的套件是 96 条**。数套件别直接数 `test:*`。

### 4.2 门禁

`npm test` 的**静态守卫段排在所有套件之前**（T-100）：

```
== 静态守卫 ==
  守卫:事件方向      node scripts/check-event-direction.mjs
  守卫:版本号        node scripts/check-version.mjs
  守卫:IPC量具自检   node scripts/probes/ipc-gap-verify.mjs
```

当场跑的结果：

```
== 版本号一致性 ==
  package.json                 1.0.6
  src/tauri/tauri.conf.json    1.0.6
  src/tauri/Cargo.toml         1.0.6
  src/tauri/Cargo.lock         1.0.6
ok 四处一致：1.0.6

ipc-gap-verify: 12 通过 / 0 失败
```

版本守卫是 T-115 加的 —— 加之前 `package.json` 停在 1.0.5、`tauri.conf.json` 已经 1.0.6，界面左下角显示 v1.0.5 而装出来的包是 1.0.6。

### 4.3 数据目录三层防护（T-052，必须理解）

**根因**：从正在运行的正式版派生的 shell 会继承 `WISHFULCLAW_DATA_DIR=C:\Users\<user>\.wishful-claw`，任何从这里起的 worker / 测试 / 探针都写 838 MB 真实库。11-05 一天内踩两次。

三层固化，**不依赖任何人记得**：

1. **C# 侧** `WishfulClawDataDir`：实例身份（`WISHFULCLAW_INSTANCE_KIND`，未声明视为 prod）+ 源码树判据（上溯找 `src/runtime/WishfulClaw.sln`，源码树构建**强制**非 prod）+ 解析到生产库自动改写到同级 `-dev`（stderr 留痕）。
2. **入口消毒**：`dev-tauri.mjs` 的 `sanitizeChildEnv` / `run-tests.mjs` 的 `sanitizedTestEnv` 删掉继承的生产路径并声明 dev 身份。
3. **宿主显式喂身份**：Electron `native-worker.ts`（按 `app.isPackaged`）、Rust 壳 `main.rs`（按 `is_dev`）。

逃生舱 `WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1`（与 Electron S-293 同名同义）。回归 `WishfulClaw.DataDirGuardRegressionTests` 10 项。

---

## 5. 工程债清点（本轮新发现，不在 PROGRESS 里）

### 5.1 【P2】Tauri 侧 6 个超 500 行文件全部没有豁免标记

`AGENTS.md` 第 175 条是硬线：超 500 行必须拆分，只有四类可豁免，且**必须在文件头写明豁免理由与豁免日期**，否则审查一律判 ❌。

全仓 55 个超 500 行文件里，**44 个带「豁免 / 待拆分」标记，11 个没有**。这 11 个里 **Tauri 侧占 6 个且全无标记**：

| 文件 | 行数 |
|---|---:|
| `src/tauri/src/bridge.rs` | 998 |
| `src/tauri/src/main.rs` | 940 |
| `src/tauri/src/fs.rs` | 794 |
| `src/tauri/src/memory.rs` | 613 |
| `src/tauri/src/worker.rs` | 547 |
| `src/tauri/src/desktop/capture.rs` | 529 |

另 5 个在 C# 侧（既有欠账，非本轮引入）：`ProviderContentHelpers.cs` 582、`OpenAIChatRequestBuilder.cs` 540、`DbMessageToolsQueries.cs` 534、`DbMessageParts.cs` 529、`DbClient.Schema.cs` 515。

对比 C# 侧：`AgentLoop.cs`（840 行）第 1 行就是 `// 500-line exemption (line count per this file as of 2026-10-28)` 加五段理由。**Tauri 侧一行都没写。**

这不是「忘了写注释」，是**规范在本仓最大的一块新代码面上没落地**。两条路：要么补豁免理由（真拆不动的话），要么拆。`bridge.rs` 的四层分派结构上确实可拆成 `dispatch/{worker,local,fallback}.rs`。

> ⚠️ **判据坑**：扫豁免标记时正则要同时认中文「豁免 / 待拆分」和英文 `exemption` / `500-line`。C# 侧用的是英文写法，只按中文扫会把 4 个已豁免文件误判成欠账（本文第一版就是这么错的：报 15 个，实际 11 个）。

### 5.2 【P3】`ipc-gap-scan.mjs` 的 `--json` 参数是空的

脚本第 29 行写着：

```
用法: node scripts/probes/ipc-gap-scan.mjs [--json] [--verbose]
```

实测 `--json` 输出仍是人读文本，**没有任何 JSON 分支**：

```
node scripts/probes/ipc-gap-scan.mjs --json
→ 权威分母 365（messagepack-channel-routing.ts）
  壳侧已覆盖 153  (41.9%)
  ...
```

后果：想拿机器可读的缺口清单做后续自动化（比如「按家族批量建需求」）就做不到。要么删掉这个参数名，要么真实现它。

### 5.3 【P3】`T-120` 编号缺口

`PROGRESS.md` 里 `T-001 ~ T-128` **缺 T-120**。全 `docs/` 递归搜索 0 命中，`git log --all --grep=T-120` 也是 0 条。

⇒ 编号被跳过，不是漏登记。按三位补零规则这不算错，但下次有人按号段对账时会当成「有需求丢了」。建议在 `PROGRESS.md` 补一行说明，或者干脆启用 T-120。

### 5.4 【P3】`package.json` 的 name / description 还是主仓名字

T-053 把 exe、窗口标题、托盘 tooltip、HTML title、Cargo 包名、identifier、AUMID 全改了，但：

```json
"name": "wishful-claw",
"version": "1.0.6",
"description": "Wishful Claw - Agent 编程软件",
```

`src/tauri/Cargo.toml` 是 `name = "wishful-work"`，`tauri.conf.json` 是 `productName: "Wishful Work"`。

影响不大（Electron 打包才读 name），但**版本守卫核的是 `version` 不是 `name`**，所以这个漂移不会被任何门禁拦住。

### 5.5 【P3】`src/tauri/tmp_guess.pdb` 1.2 MB 落在源码根

未跟踪（`*.pdb` 在 `.gitignore` 里），但文件确实在 `src/tauri/` 根目录，时间戳 11-04 17:59。典型的「手工编译产物放到源码目录」。删掉即可，别跟着代码走。

### 5.6 【P3】`experiments/` 下两个与主线无关的样张

| 目录 | 文件数 | 性质 |
|---|---:|---|
| `experiments/tauri-shell` | 54 | 最早的验证样张，只放测试页；`.probe/` 里有六项验收的证据 |
| `experiments/avalonia-shell` | 13 | Avalonia 探针，`MainWindow.axaml` + `MemoryProbe.cs` |

样张留着有价值（验收数字都从 `.probe/` 出来，`AGENTS.md` 也提到），但**接替 `src/tauri/` 之后它们的定位要写清楚**，否则下一个人会困惑「到底哪个是主线」。

### 5.7 【P2】`HOOK_IPC_CHANNELS` 8 条进了分母但零调用方

`src/shared/hooks/types.ts:41` 定义 8 条 `hooks:*` 通道，`messagepack-channel-routing.ts:356` 用 `...Object.values(HOOK_IPC_CHANNELS)` 展开进了 `MESSAGEPACK_INVOKE_CHANNELS`。

但**整个渲染层没有任何地方引用这个常量去调用** —— 只有 `messagepack-channel-routing.ts` 自己引入了一次。

后果：分母里凭空多 8 条永远不可能被覆盖的通道。按「登记了没人用，删掉更诚实」的原则，这 8 条应该从分母剥离（或者把 hook 功能真做出来）。

---

## 6. 文档体系现状

### 6.1 规模

| 位置 | md 文件数 | 说明 |
|---|---:|---|
| `docs/` 顶层 | 38 | 架构 / 流程 / 专项分析 |
| `docs/plans/` | 643 | 主仓带过来的历史计划（v1/v2/v3 三代） |
| `docs/progress/` | 53 | 迭代进度明细 |
| `docs/archive/main-repo/iterations/` | 38 | 早期迭代记录 |
| `docs/archive/main-repo/reviews/` | 15 | 代码审查报告 |
| **合计** | **787** | **10 MB** |

**643 个 plans 占了 82%**，且绝大多数是主仓历史（`iter-v3-*`、`plan-s2xx`）。这是从主仓整体拷贝的必然结果，不是本仓造的债 —— 但检索成本真实存在。

### 6.2 `PROGRESS.md` 的结构

| 段落 | 内容 |
|---|---|
| `t3` 迭代表 | 2 行（t3-iter-1、t3-iter-2） |
| 跑通期需求（T-001 ~ T-063） | 无迭代号，直接列表 |
| 迭代 2 及之后 | 按需求逐行 |
| v1 / v2 / v3 三张表 | **主仓历史，本仓不再续写** |

表格是**倒序**（新的在上），**绝不重排** —— 按 id 升序重排会把历史顺序全搅乱。判据：`git diff --numstat` 只有插入才对，出现删除就是错了。

---

## 7. 未完成项（按优先级）

### P1 —— 有真实调用方且有用户在等

| 项 | 内容 |
|---|---|
| `ssh:*` 命令面 | 28 条通道零实现，渲染层有 46 处调用点。需要整套连接池 + SFTP |
| 长时间挂机复测 | LOH 是否重新堆积（**仍未验**）、T-040 时间闸 `reason=idle` 是否触发（**仍未验**）；容量闸已验 |

### P2 —— 结构性缺口

| 项 | 需求号 | 内容 |
|---|---|---|
| 多窗口面 | T-072 | 4 个辅助窗口，产物齐全无宿主。建议**先只做 `file-search`**（不依赖全局快捷键，渲染层调用已成型），验证「Tauri 多窗口 + capabilities 扩展」这条路 |
| `plugin:*` 运行时 | — | 14 条通道（exec / start / stop / 资产下载器 / 微信飞书登录） |
| Tauri 侧大文件豁免标记 | — | 6 个文件无标记（见 §5.1） || `hooks:*` 分母剥离 | — | 8 条零调用方通道白占分母（见 §5.7） |

### P3 —— 清理类

`--json` 未实现、`T-120` 编号缺口、`package.json` name 漂移、`tmp_guess.pdb` 残留、`experiments/` 定位说明。

---

## 8. 工具环境陷阱（实测踩过，省下重踩的时间）

| 陷阱 | 表现 | 正确做法 |
|---|---|---|
| PowerShell 按 GBK 读文件 | 中文变 `寮€鍙戣繘搴?` | `Get-Content -Encoding UTF8` |
| `Set-Content -Encoding UTF8` 写 BOM | tauri 的 JSON 解析器拒收；Cargo 配置损坏 | 含中文源文件用 `Write` / `Edit` 工具写 |
| 批量 `Stop-Process -Name` | **曾经误杀用户正在跑的壳** | 只按 PID 杀 |
| `ShowWindow(SW_MINIMIZE)` | 不走 `WM_SYSCOMMAND`，测不出真实用户路径 | `PostMessage(WM_SYSCOMMAND, SC_MINIMIZE/SC_RESTORE)` |
| `window.api.projectDirName` | 是**字符串属性不是函数** | 别写 `()`，会 TypeError |
| `diagnostics:memory` 字段 | 全是 **camelCase + bytes**（不是 MB） | 别当 MB 读 |
| `:msgpack` 通道返回值 | 是编码后的 `Uint8Array`，不是解析后的对象 | 用 `decodeMessagePackPayload` 自己解 |
| Rust exe 被运行实例锁住 | `cargo build` 报文件占用 | `CARGO_TARGET_DIR=...\.wishful-claw\build-check` 绕开 |
| 泄漏探针自己坏了 | `stress-cycle` 报 4 条 +23~+30 MB WARN，全是误报 | 探针必须每步 GC，判定只认 GC 后 |
| 自己写的验收探针 | `minimize-reload-check` 把「用户手动滚动」判成 bug | 探针判据要先自检 |

---

## 9. 复现命令

```powershell
# 当前规模
Get-ChildItem src\renderer -Recurse -File -Include *.ts,*.tsx |
  Where-Object { $_.FullName -notmatch 'node_modules|\\out\\|dist' } | Measure-Object

# IPC 覆盖率（权威数字）
node scripts/probes/ipc-gap-scan.mjs
node scripts/probes/ipc-gap-verify.mjs      # 12/12 自检

# 门禁
node scripts/check-version.mjs
node scripts/check-event-direction.mjs

# 版本四个来源
npm test -- --no-build --filter 守卫

# 内存（dev 壳起来后，CDP 9334）
node scripts/probes/mem-gc-truth.mjs
node scripts/probes/mem-snapshot.mjs

# 超 500 行且无豁免标记（注意：标记有中英两种写法，只扫中文会误判）
Get-ChildItem src -Recurse -File -Include *.ts,*.tsx,*.rs,*.cs |
  Where-Object { $_.FullName -notmatch 'node_modules|\\out\\|dist|\\obj\\|\\bin\\' } |
  ForEach-Object {
    $l = (Get-Content $_.FullName | Measure-Object -Line).Lines
    if ($l -gt 500) {
      $head = Get-Content $_.FullName -TotalCount 12 -Encoding UTF8 | Out-String
      if ($head -notmatch '豁免|待拆分|exemption|exempt|500-line') { "$l`t$($_.FullName)" }
    }
  }
```

**启动铁律**：只能用 `npm run dev:tauri`。脚本自动隔离数据目录（T-052）、固定 5273 + CDP 9334。手敲个性化命令 = 绕过防护。

---

## 10. 下一步建议（按性价比）

1. **补 Tauri 侧 6 个文件的豁免标记或拆分** —— 成本最低、收益最直接：现在每次代码审查都要重新判一遍「这是有意豁免还是忘了拆」。
2. **跑一次长时间挂机复测**（发消息 → 建会话 → 挂 2 小时以上），把 §3.5 那三个「没验」的账目清掉。这是内存结论唯一的硬边界。
3. **`file-search` 窗口先落地**，验证 Tauri 多窗口这条路。走通再决定 launcher / clipboard。
4. **`ssh:*` 单独立项**，别混在「补 IPC 缺口」里 —— 28 条通道是工程量，不是补漏。
5. **清理 §5 的 P3 小事**（`--json`、`tmp_guess.pdb`、`package.json` name、`T-120` 说明），一次性做完，别拖着占脑子。
