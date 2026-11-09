# 项目现状基线（2026-11-06）

> **本文回答什么**：这个仓现在**是什么状态** —— 两套壳并存到哪一步、Rust 壳通了哪些、内存问题的真实答案是什么、质量门禁在哪、下一步该干什么。
>
> **与已有文档的分工**（`docs/` 下已有 8 份分析，都是「某一轮的诊断」；本文是**汇总后的单一入口**，不重复推导过程）：
>
> | 文档 | 定位 | 是否仍有效 |
> |---|---|---|
> | `project-analysis.md` | 架构通识（11-04） | ✅ 分层设计仍准 |
> | `project-structure.md` | 目录地图 | ✅ |
> | `tauri-shell-and-memory-analysis.md` | 11-04 换壳 + 内存首次定性 | ⚠️ 内存部分被 11-05 推翻 |
> | `project-analysis-2026-11-05.md` | 11-05 全面复核 | ✅ 主要参考 |
> | `analysis-2026-11-05-round2.md` | 11-05 放大链路专查 | ✅ |
> | `tauri-shell-gap-analysis.md` | 宿主能力面缺口 | ✅ 逐项状态看 `PROGRESS.md` |
> | `tauri-ipc-coverage.md` | IPC 逐通道覆盖 | ✅ 数字以它为准 |
> | `tauri-memory-report.md` | 内存实测原始数据 | ✅ |
> | **本文** | **全貌收口 + 可执行下一步** | — |
>
> **数据口径**：2026-11-06 17:00 对当前工作树实测。行数/文件数一律标「快照值」，改代码就会变。

---

## 0. 一句话结论

**这是一个「同一份前端 + 两套宿主」的实验仓**：Electron 壳（主仓正式版的形态）完整可用；Rust/Tauri 壳已经跑通主链路，但**宿主能力面还缺 4 个窗口入口**；内存问题的主因已经从「悬案」变成「已定位并大部收口」——**renderer 的按次泄漏已修，worker 的组包放大已修，剩下的都不是泄漏而是门槛成本**。

三条硬数字：

| 指标 | 实测 |
|---|---|
| Rust 壳 IPC 覆盖 | **153 / 376 = 40.7%**（真缺口只有 3 条有调用方） |
| 全树冷启内存 | **724 MB / 7 进程**（renderer 273.8、gpu 133.6、browser 125.5、worker 73.1） |
| 需求完成度 | **PROGRESS.md 98 行登记 / 94 个唯一编号**（88 ✅ / 3 ⬜ / 2 ❌ / 1 ⚠️ / 1 🔄 / 1 🟡→✅），最大编号 T-103；另有 **6 条只在明细里有章节、总览漏登记**（见 §8.2） |

---

## 1. 项目是什么

### 1.1 形态

**Wishful Claw** 是一个桌面 AI Agent 应用。核心设计是**前后端彻底分离**：

```
┌─ 渲染层（React 19）───────────┐   只管画，不持有会话历史
│  src/renderer   879 文件       │
└──────────┬───────────────────┘
           │ MessagePack IPC（两种线格式）
┌──────────▼───────────────────┐
│ 宿主（二选一）                 │
│  A. Electron 主进程（192 文件）│   ← 主仓正式版形态
│  B. Rust/Tauri 壳（40 文件）   │   ← 本仓主线
└──────────┬───────────────────┘
           │ 命名管道：4 字节长度前缀 + MessagePack 帧
┌──────────▼───────────────────┐
│ .NET 11 Worker（412 文件）     │   ← 唯一的真相源
│  Agent 循环 / 模型调用 / 工具   │
│  SQLite / 会话内存 / 上下文压缩 │
└──────────────────────────────┘
```

**关键架构约定（这条决定了很多后续设计，别搞反）**：

- 会话消息**全部**在 Worker 的 `SessionConversation` 里，渲染层每轮只发「这一轮新增的用户消息」，不重发历史。
- 因此有懒恢复、缓存前缀、压缩占位化、会话淘汰这一整套东西。
- 工具执行会从 Worker **反向请求**回来（截图、终端、SSH、渠道路由），走 `reverse.rs` 的 pending 表。

### 1.2 本仓与主仓的关系

| 项 | 主仓 `wishful-claw` | 本仓 `wishful-work` |
|---|---|---|
| 定位 | 正式产品，持续推进 | 实验仓：跑通 Rust 壳 + 做优化试验 |
| 迭代前缀 | `v3-iter-N` / 需求 `S-NNN` | `t3-iter-N` / 需求 **`T-NNN`**（Tauri 的 T，固定三位补零）<br>（2026-11-09 前为 `w3-iter-N`） |
| 产物名 | `WishfulClaw` | **`wishful-work`**（进程/安装包都分开，避免搞混） |
| 数据目录 | `~/.wishful-claw` | `~/.wishful-claw-tauri-dev` |
| 端口 | 5173（electron-vite） | **5273**（vite），CDP **9334** |
| 变更流向 | — | 本仓改动**实验性质**，是否回搬由人决定 |

**版本号现状（不一致，待对齐）**：

| 文件 | 版本 |
|---|---|
| `package.json` | `1.0.5` |
| `src/tauri/tauri.conf.json` | `1.0.6` |
| `src/tauri/Cargo.toml` | `1.0.6` |

---

## 2. 代码量与目录

### 2.1 实测规模

| 层 | 文件 | 行数 | 说明 |
|---|---:|---:|---|
| `src/renderer` | 879 | 166,870 | React 渲染层 + 4 个 HTML 入口 |
| `src/main` | 192 | 34,877 | Electron 主进程（11 个子目录） |
| `src/preload` | 2 | 230 | 桥接 |
| `src/shared` | 23 | 3,492 | 跨层类型/常量 |
| `src/runtime` | 412 | 76,639 | .NET 11 Worker |
| `src/tauri`（Rust） | 40 | 16,530 | Tauri 2 壳（物理行，含注释与测试） |
| `tests` | 302 | 237,554 | 测试代码比产品代码还多 |

> 行数是**物理行**（含注释、空行），统计时排除 `node_modules` / `obj` / `bin` / `target` / `dist-renderer`。
> 之前笔记里用 `Measure-Object -Line` 得到的是**非空行**，比物理行少约 12%，两套数字别混用。

`src/runtime` 7 个子项目：`Core` / `Contracts` / `Agent` / `Infrastructure` / `Persona` / `Workspace` / `Worker`。

`src/main` 11 个子目录：`assets` / `channels` / `db` / `diagnostics` / `ipc` / `lib` / `mcp` / `plugins` / `priority-shortcuts` / `quick-launcher` / `ssh`。

### 2.2 Rust 壳模块表（`src/tauri/src/`）

| 文件 | 行 | 职责 |
|---|---:|---|
| `bridge.rs` | 1,285 | **前端 → Worker 的总分派桥**（最核心，含 50 条转发表 + 33 条分支 + 兜底猜测） |
| `main.rs` | 1,008 | 启动、窗口、插件注册、单实例锁、数据目录解析、CDP 参数 |
| `fs.rs` | 924 | 文件系统全家桶（含 watch、glob、grep） |
| `memory.rs` | 803 | 进程树采样、WebView2 角色分类、5s/5min 监控 |
| `worker.rs` | 670 | 命名管道通信、worker 进程发现、超时/取消 |
| `mcp.rs` | 629 | MCP 服务管理（含本地读配置） |
| `desktop/` | 1,839 | 截图（GDI BitBlt）/ 输入注入（SendInput）/ 网格，含 349 行测试 |
| `git.rs` | 524 | 32 个 git channel 压成 5 个 worker 方法 |
| `pane.rs` | 511 | **子 WebView**（`<webview>` polyfill 落点，T-102） |
| `log.rs` | 473 | 日志四接口（list-files / read-file / cleanup / write） |
| `plugin_view.rs` | 467 | 插件视图独立窗口 |
| `image.rs` | 458 | 图片持久化 / 编解码 |
| `reverse.rs` | 445 | Worker 反向请求 + 渲染端回执配对 |
| `cron.rs` | 439 | 定时任务数据库半边 |
| `memory_organization.rs` | 401 | 记忆整理调度器（T-082 整块迁入） |
| `follow_up.rs` / `extension.rs` / `draft.rs` / `media.rs` / `agent_changes.rs` | — | 各域能力 |
| `tray.rs` / `nav.rs` / `brand.rs` / `single_instance.rs` / `login_item.rs` / `updater.rs` / `notify.rs` / `dialog.rs` / `clipboard.rs` / `skills.rs` / `sysinfo_channel.rs` / `events.rs` / `http.rs` | — | 宿主侧单项能力 |

### 2.3 历史残留

`experiments/tauri-shell/` —— 54 文件 / 1.47 MB，**被 git 追踪 63 个文件**（含 `.probe/` 的证据截图与内存采样）。这是早期样张，与 `src/tauri/` 并存。**当前活代码只有 `src/tauri/`**，实验目录读代码时别走错。

---

## 3. 一次请求怎么走（真实链路）

```
用户点发送
  ↓
渲染层 ipcClient.invoke(channel, args)
  ↓  ← 这里分两种线格式，最容易踩坑的地方
  ├─ 通道名带 ":msgpack" 后缀 → 参数是 MessagePack 字节，返回也必须是字节
  │                             （调用方紧接着自己 decode）
  └─ 普通通道 → 结构化克隆能过的普通对象
  ↓
宿主 bridge_invoke(channel, payload)   ← 四段分派，顺序不能乱
  ① worker:request* / worker/ping   前端自拼方法名的直通
  ② 壳自己实现的能力                settings / ai-provider / 窗口 / 环境判定 …
  ③ THIN_FORWARDERS 表（50 条）     照 electron 的 worker-forward-handlers.ts
  ④ 兜底 guess_worker_method        按命名规律猜，猜不中明确报错（便于逐个补）
  ↓
Worker 命名管道（4 字节长度前缀 + MessagePack）
  ↓
Agent 循环 → 模型 → 工具
  ↓  ← 工具需要宿主能力时反向请求回来
reverse.rs pending 表 → 渲染端 / 宿主执行 → 回执配对
```

**分派顺序的坑（已固化在注释里）**：`draft.rs` 必须在 `THIN_FORWARDERS` 之前；`cron:list` 必须在之前（否则被猜成 `cron/list`，worker 没这方法）；`renderer-ready` 也要在之前（它不只透传，还要立刻扫一轮）。

**为什么 `:msgpack` 必须区分**：把二进制当 JSON 传，参数会变成 `{0:...,1:...}` 这种垃圾，前端解码直接抛错 —— 表现是「设置读不到 / 判定不出 dev / 一进界面就要求初始化」。

---

## 4. Rust 壳进度

### 4.1 已落地（能用的部分）

| 域 | 状态 |
|---|---|
| 主窗口 + 托盘 + 关闭守卫 | ✅ 关窗进托盘，托盘退出；最小化就是最小化（T-060/T-081/T-085） |
| 单实例唤起 | ✅ `single_instance.rs` + `shell.lock`（T-086） |
| 数据目录三层隔离 | ✅ 见 §6 |
| `db:*` 全套（消息/任务/目标/计划/子 Agent 历史） | ✅ 走 `THIN_FORWARDERS` |
| `fs:*`（含 watch） | ✅ 26 条 |
| `git:*` | ✅ 32 → 5 个 worker 方法 |
| 桌面能力（截图/输入注入） | ✅ GDI + SendInput，落 `spawn_blocking`（T-037/T-097） |
| 子 WebView（内置浏览器/免费对话） | ✅ `pane.rs`（T-102） |
| 插件视图窗口 | ✅ `plugin_view.rs`（T-084） |
| 通知 / 开机自启 / 自更新状态机 | ✅（T-069/T-070/T-016） |
| `oc-media://` 本地媒体协议 | ✅（T-087） |
| 导航守卫 | ✅ `nav.rs` 纯函数 `decide()` + 5 条单测（T-067） |
| 记忆整理调度器 | ✅ 整块迁入（T-082） |
| MCP 增删改查 | ✅ `mcp.rs`（T-076/T-077） |

### 4.2 IPC 覆盖（权威数字）

| 集合 | 数量 | 说明 |
|---|---:|---|
| `MESSAGEPACK_INVOKE_CHANNELS` | **376** | **唯一权威分母**（369 字面量 + 7 个 hook 展开） |
| `MESSAGEPACK_SEND_CHANNELS` | 7 | fire-and-forget |
| 壳 → 渲染端 EVENT | 58 | 壳主动推，不存在「实现」概念 |

```
覆盖 153 / 376 = 40.7%     缺口 223
其中被真实调用：3 条（pet:exp-add / pet:tts-cancel / pet:tts-stream）
零调用方死通道：220 条
```

**结论：继续按通道数追覆盖率已经没有性价比。** 剩下 220 条静态零调用方（`plugin:*` 43、`ssh:*` 38、`mcp:*` 10 ……），补了也没消费者。接下来的活应该**按「用户能感知到坏」排序**。

> ⚠️ **记忆与旧笔记里的「403」是过期数字**，已被 376 取代。

### 4.3 剩余结构性缺口（3 项，都是「能力没造」不是「抄漏了」）

| 缺口 | 优先级 | 内容 |
|---|---|---|
| **多窗口面**（T-072） | P2 | 渲染层 4 个 HTML 入口全编进了 `dist-renderer`，但**壳只建 `main` 一个窗口**（`tauri.conf.json` 的 `app.windows` 是空数组、capabilities 只有 `["main"]`）。缺 `launcher:*`（16）、`file-search:*`（5）、`clipboard:*`（8）、`plugin:*` 若干 —— 实测分母外 40 条 invoke 里 35 条壳侧未处理，全在这三块 |
| **全局快捷键**（T-073） | P3 | 主仓 `priority-shortcuts/` 还另起 PowerShell + C# `SetWindowsHookEx` 桥接进程拿真实前台窗口与光标位置；`pe-icon-extractor.ts` 直读 PE 资源。不做 launcher 就没有消费方 |
| **Electron worker 托管堆**（T-030） | 主仓范围 | `managed=1060 MB`，15 小时 +136 MB 不回落。**属主仓应用层，不在「跑通壳」内** |

### 4.4 构建链路

```
npm run dev:tauri
  → scripts/dev-tauri.mjs
      ① dotnet build -c Release（与壳的查找优先级对齐，T-091）
      ② vite（端口 5273，已在服务就复用）
      ③ cargo run（env 消毒后）
```

**启动必须走这个入口**。不要手敲 `cargo run` —— T-052 的消毒层挂在入口脚本上，绕过入口就绕过了防护（会连到正式库）。

> ⚠️ **T-091（构建配置不一致，极易误判）**：`worker.rs:resolve_worker_path` 自 T-031 起按 `["Release", "Debug"]` 优先级查找，而 `dev-tauri.mjs` 原脚本只跑裸 `dotnet build`（默认 Debug）。后果是：只要 `bin/Release` 里躺着一份旧产物，**壳永远加载 Release，开发期改的 C# 代码一次都不生效** —— 表现就是「改了没反应」「验证脚本测的是旧逻辑」。
>
> 现在两侧已对齐到 Release，并通过 `WISHFUL_CLAW_WORKER_PATH` 显式指定绝对路径。想切 Debug 用 `WISHFUL_CLAW_WORKER_CONFIG=Debug`。
>
> **这条也漏登记在 PROGRESS.md 里**（见 §8.2），是本次分析发现的。

`tauri.conf.json` 关键项：

| 键 | 值 |
|---|---|
| `productName` | `Wishful Work` |
| `identifier` | `com.wishfulwork.desktop` |
| `devUrl` | `http://127.0.0.1:5273` |
| `frontendDist` | `dist-renderer` |
| `beforeBuildCommand` | `node ../../scripts/build-frontend-tauri.mjs` |
| `app.windows` | **`[]`**（窗口在 `main.rs` 里手建 —— 多窗口缺口的原因也在这） |

**前端产物现状**：`dist-renderer` = **124 文件 / 16.36 MB / 0 个 `.map`**。最大两个 chunk：`index` 4.82 MB、`setup` 3.55 MB。

---

## 5. 内存：真实答案

### 5.1 三块账，必须分开看

| 进程 | WS | private | managed | 性质 |
|---|---:|---:|---:|---|
| renderer | 273.8（peak 517.5） | 117–171 | 36（GC 后） | **能回落 ⇒ 峰值不是泄漏** |
| worker（Tauri） | 73–162 | 249–253 | **177–212 MB** | 启动即定，三次独立启动完全一致 |
| worker（Electron） | 510 | 657 | **1060 MB** | **15 小时 +136 MB，真涨** ← 最大单项 |
| gpu-process | 133.6（peak 268） | 120–145 | — | WebView2 默认，非可控 |

**最新一次采样（2026-11-06，dev 壳）**：

```
memory total ws=724.1MB processes=7
  main     wishful-work.exe  ws= 51.6  peak= 74.2
  browser  webview2:browser  ws=125.5  peak=139.9
  gpu      webview2:gpu      ws=133.6  peak=268.0
  renderer webview2:renderer ws=273.8  peak=517.5
  worker   WishfulClaw.Worker ws= 73.1  managed=9.8  frag=10.8  loh=13.6
```

### 5.2 判据（别再搞错）

> **GC 后回得去就不是泄漏。** 必须和 `usedJSHeapSize` 一起看。
>
> **别用工作集（WS）判泄漏，先看 private 和 managed。** 本轮就是靠 `private > WS` 的「倒挂」才挖出 worker。

### 5.3 2–4 GB 暴涨的真凶链（已定位的 11 条，全部有实测）

| # | 环节 | 量级（一张 2520×1680 截图） | 状态 |
|---|---|---|---|
| 1 | 截图 base64 滞留 wire | ≥ 670 KB / 张 | **不是 bug** —— 模型得看图。靠 T-046 单会话图片总量上限（保留最近 12 张）+ 压缩占位化兜底 |
| 2 | 每轮组包重拼 `data:` URL | 每张图每轮 +670 KB 瞬时 | ✅ T-042（renderer）/ T-045（worker） |
| 3 | 图片尺寸缓存 key = 完整 data URL | 每张图钉住数 MB 到进程退出 | ✅ T-041（key 转摘要 + 上限 200 条） |
| 4 | worker 组包放大 **5.13x** | 122.87 MB 分配 / 23.96 MB 载荷 | ✅ T-045 → **2.59x** |
| 5 | `request_debug` 全量 body 推 renderer | 每次请求一整份 | ✅ T-049 |
| 6 | `SessionConversationManager` 无淘汰 | 发过消息的会话跑完永远占着 | ✅ T-040（2h 闲置 + 上限 8 + 后台 Timer） |
| 7 | **React 19 dev 的 performance timeline** | **50 万条 measure 累计 418 MB** | ✅ T-089 —— **这是最容易漏掉的一条，PROGRESS 里没登记**，明细在 `t3-iter-2.md:1610`。React dev 构建每次渲染都调 `performance.measure()`（名字带 U+200B 零宽前缀）且从不清理，每切一次会话产生 765~1088 条。生产包无此代码 ⇒ **dev-only** |
| 8 | `SessionSummaryPanel` 全量 `SELECT *` | 最老会话单次 6.3 MB | ✅ T-036（改只取最新摘要卡） |
| 9 | LOH 不压缩 | `frag=767 MB` 空洞 | ✅ T-033 截图后 `CompactOnce` |
| 10 | 切走不释放消息窗口 | 逛一圈侧边栏 = N 份常驻数组 | ✅ T-103（MRU 保留 3 个） |
| 11 | `aggregatedChangeContentCache` 无界 | 持有完整文件内容 | ✅ T-092 |

**T-089 的决定性消融数据**（这条值得记住，因为它是唯一一次「一键释放 418 MB」的实测）：

```
基线（499,667 条 measure）        783.5 MB
clearMeasures() + GC + 静置 1.5s  365.4 MB   ← 一次释放 418.1 MB
清空后再切 20 次                  +0.471 MB/次（R²=0.23，纯噪声）
```

修好后：切 60 次 **+1.4 MB**，静置 60 秒回落到**低于基线 1.6 MB**。修之前同样口径是切 20 次 +34.4 MB、静置只回落 8%。

> ⚠️ 为什么前面所有 JS 计数器都没抓到：每条 `PerformanceMeasure` 的 V8 `self_size` 只有 ~128 B，真正的成本是 Blink 侧为每条 entry 分配的 native 结构；WebView2 上 `Memory.getSamplingProfile` 只回一个 `<V8 Heap>` 桶（712 MB 进程里只覆盖 56 MB）。**所以只能靠 `takeHeapSnapshot` 前后 diff 发现。**

**§2/§4 的口径教训**：`.NET string` 是 UTF-16 每字符 2 字节，拿 `Length` 当字节数会使倍数虚高一倍（10.26x 实为 5.13x）。

### 5.4 已证伪清单（**别再查这些**）

| 曾经的猜测 | 实测结论 |
|---|---|
| Server GC 开了 20 个堆 | 假。默认就是 Workstation GC（空闲 13.9 MB / 10 线程） |
| 设 `DOTNET_gcServer=0` 能降内存 | 纹丝不动（250.8 vs 252.0） |
| 换 AOT 能省那 212 MB | 假。AOT worker 的 `managed` 仍是 **212.7 MB**，一字不差；只省 23 MB 工作集。**那 212 MB 是真实数据，不是 JIT/GC 开销** |
| dev 模式所以内存高 | 假。dev 176.5 vs prod 176.2 MB，差 0.3 MB |
| renderer 是主因 | 假。能回落 |
| 「切过的会话数」驱动增长 | 假。是**发过消息**的会话数（纯切换 `sessionCount: 0`） |
| `SessionSummaryPanel` 撑起 2–4 GB | 假。全库仅 5 会话命中，合计 12.3 MB |
| 内置浏览器吃渲染层大头 | 假。webview guest 只 ~64 MB |
| `setup` chunk 3.72 MB 是首屏开销 | 假。Monaco 懒加载，首屏 0 次请求 |
| 3000 次 IPC 后 renderer +84 MB 是泄漏 | 假。强制 GC 回落到 198 MB（比基线 232 还低） |
| 反复截图/读图 → 图片解码位图是 2–4 GB 元凶 | 假。**T-093 专门否证过**：Blink 解出的位图 7.32 MB/张，按可见张数算本来就该占，是「用内存换体验」。主因是 T-089（截图密集 → 渲染次数暴涨 → measure 条数暴涨） |

### 5.5 剩下的「不是泄漏，是门槛」

- **worker 那 177–212 MB managed 是真实数据**（会话 wire + 解析后对象两份）。想降只能做数据面治理，不是构建方式。
- **gpu-process 120–145 MB 是 WebView2 默认**，壳层不可控。
- 反复截图/读图仍会顶 LOH 峰值 —— **峰值高不等于不还**，看静置后是否回落。

---

## 6. 数据目录三层防护（T-052，必须理解）

**根因**：从正式版派生的 shell 会继承 `WISHFULCLAW_DATA_DIR=C:\Users\<user>\.wishful-claw`，worker/测试/探针全写真库。这不是「注意一下」能解决的，必须固化成代码判据。

| 层 | 位置 | 做法 |
|---|---|---|
| ① C# 侧 | `WishfulClawDataDir` | 实例身份 `WISHFULCLAW_INSTANCE_KIND`（未声明 = prod）+ **源码树判据**（上溯找 `src/runtime/WishfulClaw.sln`，源码树构建强制非 prod）+ 解析到生产库自动改写同级 `-dev`（stderr 留痕） |
| ② 入口脚本 | `scripts/dev-tauri.mjs` / `run-tests.mjs` | `sanitizeChildEnv` 删继承的生产路径、声明 dev |
| ③ 宿主 | `native-worker.ts` / `main.rs` | 显式喂身份 |

**逃生舱**：`WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1`（与 Electron 侧 S-293 同名）。

**回归**：`WishfulClaw.DataDirGuardRegressionTests` 10 项全过。

**目录约定**：

| 用途 | 路径 |
|---|---|
| dev 数据目录（现役） | `~/.wishful-claw-tauri-dev/` → `index.db` **125.35 MB** |
| 正式库（**绝不碰**） | `~/.wishful-claw/` |
| 废弃 | `%APPDATA%\WishfulClaw`（805 MB，最后写入 2026-09-09） |

---

## 7. 质量体系

### 7.1 测试规模

| 类 | 数量 |
|---|---:|
| TS 测试套件目录 | **94** |
| `test:*` 脚本 | 95 |
| C# 回归项目 | **35** |
| Rust `#[test]` / `#[tokio::test]` | **265** |

### 7.2 门禁

`scripts/ci-checks.mjs` —— **提交门禁**，本地 pre-push 与 GitHub Actions 共用：

- typecheck 22.7 s
- TS 侧 15.2 s / 67 套件
- `--from-hook` / `CI_FORCE=1`

`scripts/run-tests.mjs` —— 一键全跑：`npm test` / `--ts-only` / `--csharp-only` / `--no-build` / `--filter`。

### 7.3 已入库的自动守卫

| 脚本 | 防什么 |
|---|---|
| `check-event-direction.mjs` | 事件方向对账（写错订阅名 = 点了没反应） |
| `check-msgpack-events.mjs` | MessagePack 事件编码 |
| `build-frontend-tauri.mjs` 内建断言 | 产物含 `.map` 直接 exit 1；`SettingsPage-*` chunk 不许出现在启动路径且**必须存在** |
| `memory-regression.mjs` | 内存回归（约 190 s） |

---

## 8. 迭代与编号规则

### 8.1 命名约定与当前状态

| 项 | 规则 |
|---|---|
| 迭代号 | `t3-iter-{M}`（本仓自有，不与主仓 `v3-iter-N` 混淆）<br>2026-11-09 起；此前叫 `w3-iter-{M}` |
| 需求号 | **`T-{NNN}`**，T = Tauri，**固定三位补零**（`T-001` 起步） |
| 分支 | `dev/t3-iter-{M}` |
| 迭代目录 | `docs/plans/t3-iter-{M}/`（与分支同名，只差 `dev/`） |
| 权威定义 | `docs/iteration-naming.md` |
| 进度总览 | `docs/PROGRESS.md`（迭代一行 + 需求一行） |
| 迭代明细 | `docs/progress/t3-iter-{M}.md`（当前主战场：`t3-iter-2.md`，159 KB） |
| 流程规范 | `docs/dev-workflow.md` |

> ⚠️ `PROGRESS.md` 里的 v1 / v2 / v3 三张表是**从主仓带来的历史记录，本仓不再续写**。v2-iter-29 那批 `T-1 ~ T-15` 是主仓的临时编号，**不补零、与本仓 `T-001` 不是一套**。

**当前状态分布**：PROGRESS.md 共 98 行登记、94 个唯一编号 —— 88 ✅ / 3 ⬜ / 2 ❌ / 1 ⚠️ / 1 🔄 / 1 🟡→✅。两个 ❌ 是 T-056 / T-060（方案作废，被 T-061 取代，保留作诊断史）。

（98 行 ≠ 94 编号，是因为 T-045 登记 2 行、T-056 登记 2 行、T-060 登记 3 行 —— 都是「历史诊断记录 + 最终实现」的成对写法，属于有意保留。）

### 8.2 文档登记断层（本次分析新发现，待修）

**`docs/progress/t3-iter-2.md` 里有完整章节、但 `PROGRESS.md` 总览表里查不到的编号，共 6 条**：

| 编号 | 明细位置 | 内容 | 重要性 |
|---|---|---|---|
| **T-089** | `t3-iter-2.md:1610` | 【P0 内存】切会话导致 renderer 线性增长，根因 = React 19 dev 的 `performance.measure` 无界累积（50 万条 / 418 MB） | **极高** —— 这是 2–4 GB 暴涨的主因之一 |
| **T-090** | `t3-iter-2.md:1464` | 【P0 功能】`db/messages-list-locator` 对所有会话恒返回 0 行 | 高 |
| **T-091** | `t3-iter-2.md:1551` | 【P0 工作流】`dev:tauri` 构建 Debug、壳却优先加载 Release ⇒ **开发期 C# 改动从未生效** | **极高** —— 不修会让人误判「改了没反应」 |
| **T-092** | `t3-iter-2.md:1687` | 【P1 内存】`aggregatedChangeContentCache` 无界持有完整文件内容 | 中 |
| **T-093** | `t3-iter-2.md:1723` | 【调查·否证】图片解码位图**不是** 2–4 GB 元凶 | 中（否证也算结论） |
| **T-094** | `t3-iter-2.md:1770` | 【工具链】内存回归闸门 `npm run mem:check` | 中 |

**影响**：只看 `PROGRESS.md` 会以为内存问题只有 T-031/T-040/T-041/T-042/T-045/T-046/T-049 那几条，**漏掉最关键的 T-089**，也漏掉 T-091 这个会让人误判的构建陷阱。

**另外 3 个编号断档**：T-064 / T-065 / T-066 在 `t3-iter-1.md` 有明细，PROGRESS.md 里同样没登记（`t3-iter-1` 是「清债 + 同步主仓」的小迭代，用了独立表格）。

**建议**：把这 9 条按现有格式补进 `PROGRESS.md` 对应表，优先级排在 T-072 之前 —— 文档断层比代码缺口更容易让人做重复功。

---

## 9. 未完成项（按优先级）

| 编号 | 优先级 | 内容 | 归属 |
|---|---|---|---|
| **文档断层** | **高** | 9 条需求（T-089～T-094、T-064～T-066）只在明细里有、总览漏登记，见 §8.2 | 本仓 |
| T-072 | **P2** | 多窗口面全缺（launcher / file-search / clipboard / plugin-view），35 条 invoke 无宿主 | 本仓 |
| T-068 | 🔄 | IPC 覆盖率口径重算（进行中，数字已出，结论待收口） | 本仓 |
| T-073 | P3 | 全局快捷键全缺（含 SetWindowsHookEx 桥接进程） | 本仓 |
| T-030 | — | Electron worker 托管堆 1060 MB 疑似泄漏 | **主仓应用层** |
| — | 低 | 三处版本号不一致（`package.json` 1.0.5 vs 其余 1.0.6） | 本仓 |
| — | 低 | `experiments/tauri-shell/` 历史样张 63 文件待清理 | 本仓 |
| — | 低 | `docs/PROGRESS.md` 尾部 mojibake 与 CRLF/LF 未统一 | 本仓 |

**主仓 → 本仓待同步 5 组**（详见 `docs/archive/main-repo/upstream-sync-2026-11-05.md`）：S-315+S-319、S-317、S-316、S-305、S-313/S-314。

---

## 10. 工具环境陷阱（实测踩过）

| 陷阱 | 正确做法 |
|---|---|
| `Get-Process msedgewebview2` 直接算内存 | **会混进 Edge 浏览器、微信、Electron 生产版**。必须从壳的 PID 沿进程树往下找 |
| PowerShell 里 `git commit -m` 多行 | 引号会被撕裂 → `Set-Content -Encoding ASCII` 写文件 + `git commit -F` |
| PowerShell 吃 `node -e` 里的反斜杠/正则 | 一次性统计**写成 `.mjs` 文件**跑 |
| `rg` 不存在 | 用 `Grep` 工具，搜 `*.cs` 时限定 `src\runtime`（否则撞进 `.wishful-claw/tmp` 二进制库烧 token） |
| 没有 `sqlite3` CLI / `better-sqlite3` | 用 `python` 的 `sqlite3` 模块 + `file:...?mode=ro`（只读打开） |
| 直接改在用库做实验 | 先复制到 `.wishful-claw/tmp/` 副本 |
| 批量 `Stop-Process` 匹配名 | **绝对禁止**。曾误杀用户正在跑的壳；正式 Electron 实例（root 15260 / worker 34136）更不能碰 |
| 构建时 exe 被锁 | `CARGO_TARGET_DIR=D:\claw\wishful-work\.wishful-claw\build-check` |
| 看 `%APPDATA%\<产品名>` 找数据 | 错。看进程命令行里的 `--user-data-dir` |
| 读 `docs/PROGRESS.md` 中文 | 文件是**合法 UTF-8 无 BOM**，但 PowerShell 默认按 GBK 输出会显示乱码。用 `Get-Content -Encoding UTF8` 或 Read 工具 |

---

## 11. 复现命令附录

```powershell
# 启动 dev（唯一正确入口，消毒层挂在这）
npm run dev:tauri
npm run dev:tauri -- --no-build          # worker 没改时省 20 秒

# 只重建前端产物（含 .map 断言）
npm run build:frontend:tauri

# 内存回归（约 190 s）
npm run mem:check
node scripts/memory-regression.mjs --port 9334

# CDP 求值（壳需带 --remote-debugging-port=9334 启动）
node scripts/probes/cdp-eval.mjs --port 9334 --expr "<js>"

# IPC 缺口扫描
node scripts/probes/ipc-gap-scan.mjs

# 全量测试
npm test
npm test -- --ts-only
npm test -- --csharp-only

# Rust 测试
cd src\tauri; cargo test          # 265 项
cd src\tauri; cargo test -- --ignored send_input    # 会真动鼠标，默认跳过

# C# 主回归（上一轮记录 372 项通过；本轮未复跑，属历史值）
dotnet run --project tests\WishfulClaw.GoalRegressionTests -c Release
```

> 上面 `cargo test` 的 265 项是**静态数出的 `#[test]` / `#[tokio::test]` 个数**，本轮未实跑。
> C# 的 372 是 `t3-iter-2` 里记录的上一次运行结果，本轮同样未复跑 —— **引用前先自己跑一遍**。

**内存采样脚本的口径**：只算「从壳的 PID 沿进程树往下」的进程，用 `private` + `managed` 判泄漏，不用工作集。

---

## 12. 下一步建议（按性价比排序）

1. **先补文档断层**：把 T-089～T-094、T-064～T-066 这 9 条补进 `PROGRESS.md`。理由：T-089 是 2–4 GB 的主因、T-091 会让人误判「改了没反应」，漏登记等于后续所有排查都可能重做。**这比写代码更该先做。**
2. **收口 T-068**：IPC 覆盖率的结论已经出来（153/376，真缺口 3 条），把「不再按通道数追、改按用户可感知度排序」这条裁断写进 `PROGRESS.md`，别再重复扫。
3. **做 T-072 的 `file-search` 一块**：它不依赖全局快捷键，渲染层调用已成型，是验证「Tauri 多窗口 + capabilities 扩展」这条路的**最小样本**。跑通再决定 launcher / clipboard。
4. **对齐三处版本号**（10 分钟的事，但拖着会让打包产物对不上）。
5. **清 `experiments/tauri-shell/`**：63 个被追踪的历史文件，读代码时容易走错门。
6. **T-073 暂时不碰**：跟「跑通壳」不在一个量级，且不做 launcher 就没有消费方。

---

*本文数据截至 2026-11-06 17:00。所有行数/文件数/覆盖率都是快照值，改代码即失效。*
