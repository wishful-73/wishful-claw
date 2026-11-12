# wishful-work 项目全面分析（2026-11-11）

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> **一次性结论**：本仓已从「Electron 壳」整体切换到「Tauri 壳」，功能面（主仓对账）已清零。
> 当前唯一 P0 是**壳进程静默消失**，本轮把它的取证链修通了 —— 崩溃本身还没定位，
> 但**从这一轮开始，崩了会有现场**。
>
> 本文分四块：项目是什么 → 架构怎么走 → 现在什么状态 → 崩溃这条线查到哪了。

---

## 一、项目是什么

### 1.1 定位

`wishful-work` 是 `wishful-claw`（主仓）的**壳层分叉**。同一个产品，换掉外层宿主：

| | 主仓 `wishful-claw` | 本仓 `wishful-work` |
|---|---|---|
| 壳 | Electron 主进程 | **Tauri（Rust）+ WebView2** |
| 进程模型 | Electron main + renderer | 单个 Rust 主进程 + WebView2 多进程组 |
| 数据目录 | `~/.wishful-claw` | `.wishful-work` / dev 用 `.wishful-work-dev` |
| 需求前缀 | `S-xxx`（Story） | **`T-xxx`**（Tauri），三位补零 |
| 迭代分支 | `S3-iter-x` | **`T3-iter-x`** |

**为什么要分叉**：Electron 的 V8 堆 + LOH 是 2026-11-05 那轮内存暴涨（2~4 GB）的主因之一。
换 Tauri 的直接动机是**把 2053 MB 的 worker 峰值和 767 MB 的碎片压下去**，顺带瘦身安装包。

**两仓关系**：主仓仍在推进，本仓从主仓**单向同步**。命名隔离（`T-` vs `S-`）就是为了
同步时不撞号 —— 详见 `docs/iteration-naming.md`。

### 1.2 规模（本轮实测）

| 层 | 目录 | 文件 | 行数 | 主要构成 |
|---|---|---:|---:|---|
| 渲染层 | `src/renderer/src` | 791 | 162,968 | `.ts` 457 / `.tsx` 319 |
| 宿主 IPC | `src/host` | 83 | 15,928 | 全 `.ts` |
| 共享协议 | `src/shared` | 22 | 3,601 | 全 `.ts` |
| **Rust 壳** | `src/tauri/src` | **149** | **33,560** | 全 `.rs`（49 个模块） |
| **C# worker** | `src/runtime` | 466 | 79,954 | `.cs` 426 |
| 脚本 | `scripts` | 228 | 29,770 | `.mjs` 188 |
| 测试 | `tests` | 308 | 235,625 | 77 套 `.ts` + 92 套 `.cs` |

合计约 **56 万行**。`package.json` 有 **102 个 script**，其中 77 个是测试套件单入口。

### 1.3 三进程模型（这是理解一切的前提）

```
┌─────────────────────────────────────────────────┐
│ Rust 壳主进程  wishful-work.exe                  │  ← 托盘、窗口、托盘菜单、快捷键
│  ├─ 49 个 Rust 模块（见 §2.2）                   │
│  └─ WebView2 多进程组（browser/renderer/gpu/uitl）│
└───────────┬─────────────────────────────────────┘
            │ named-pipe（NDJSON）
┌───────────▼─────────────────────────────────────┐
│ C# worker  WishfulClaw.Worker（可选 AOT）        │  ← agent 循环、DB、工具
│  466 个 .cs，含 SQLite / LLM 调用 / 工具执行     │
└─────────────────────────────────────────────────┘
```

**关键事实**：渲染层（React）**不直接**碰文件系统、DB、网络。所有能力都经 `src/host`
的 IPC 路由，或经 shim 转成 Rust command / worker 反向请求。

---

## 二、架构怎么走

### 2.1 数据流

```
React (renderer)
   │  window.api.xxx()
   ▼
api-shim.js            ← T-102 的 <webview> polyfill 也在这层
   │
   ▼
src/host/ipc/**        ← 83 个 .ts，路由分发
   │
   ├─► Rust command          （窗口/托盘/剪贴板/截图/浏览器面板…）
   └─► worker 反向请求        （DB/agent/工具/skill/mcp…）
```

**注意**：`src/main`（Electron 主进程）**已整目录删除**。任何还引用 `src/main` 的
主仓功能，本仓都同步不了 —— 这是 §4.3 那条判据的来源。

### 2.2 Rust 壳的 49 个模块（按职责分组）

| 组 | 模块 | 说明 |
|---|---|---|
| **启动** | `main` `boot_window` `boot_worker` `boot_services` `startup` `startup_trace` `single_instance` `data_dir` | 单实例锁、数据目录解析、worker 拉起 |
| **窗口** | `nav` `tray` `minimize_freeze` `main_window_config` `panel`（`pane`） | T-054/060 那批「点托盘隐藏/显示不重载」的坑都在这里 |
| **WebView** | `webview_env` `webview_watch` `plugin_view` `browser_device` | **`webview_watch` 就是本次崩溃监听** |
| **桥接** | `bridge` `shim` `reverse` `events` `worker` `channel` `sidecar` | NDJSON 双向、反向请求、sidecar 生命周期 |
| **系统能力** | `clipboard` `clipboard_history` `clipboard_window` `image` `image_fetch` `image_generate` `media` `dialog` `drag_drop` `fs` `log` | 截图 / 剪贴板 / 图片 |
| **集成** | `cron` `mcp` `skills` `extension` `plugin_view` `git` `ssh` `terminal` `http` `memory` `memory_organization` `agent_changes` `follow_up` `notify` `sysinfo_channel` `draft` `shortcuts` `login_item` `brand` | |

### 2.3 一次消息的完整路径

```
用户按发送
 → renderer 组装上下文（含 T-238 那个「默认加载轮数」的设置项）
 → host/ipc → worker
 → agent loop（LLM 流式）
 → 工具调用：部分在 worker 内（shell/db），部分**反向请求**回壳（浏览器/截图）
 → 流式回传 renderer
 → 落库（仅发消息时建后端会话条目，纯切换会话不建）
```

**「前后端分离」的实际含义**：切换会话不建后端条目、不涨内存；
只有**发消息**才会在 worker 里建会话状态。而**空闲不回收**是已知缺口（T-040：2 小时 + 上限 8 条）。

---

## 三、现在什么状态

### 3.1 三大主线轴

| 轴 | 状态 | 判据 |
|---|---|---|
| **壳功能迁移** | ✅ 清零 | `scripts/probes/main-repo-parity.mjs`，93 条缺口 → 主仓真注册 9 条 → **真有调用方 0 条** |
| **内存** | 🟡 基本达标，长挂机未验 | `recycled = totalAllocated − managed` 平 ⇒ 无泄漏 |
| **稳定性** | 🟡 **取证已通，根因待抓** | T-262 已实施：panic / SEH 都能落盘 |

### 3.2 内存：现在到底怎么样（11-11 实测）

壳连续跑 6 小时，每 5 分钟采样：

| 时刻 | total WS | renderer | worker managed | LOH |
|---|---:|---:|---:|---:|
| 10:00 附近 | ~700 MB | 212 MB | ~8 MB | 16.6 MB |
| 13:34（最后一次） | **799.3 MB** | 380.5 MB | 10.5 MB | 16.6 MB |

**读数要点**（这几条是踩过坑才定下来的）：

- **`recycled` 才是泄漏判据**。`managed` 只涨不跌是常态，会误判。
- **LOH 全程 16.6 MB 不动** ⇒ 「反复截图推 2~4 GB」这条**复现不出来**。
  对比 11-05 那天的 `frag=406.7 MB`，一个量级都不在一个层面。
- renderer 从 212 → 380 MB 是**使用量**（消息变多），不是泄漏。判断方法是看 GC 后能否回落。
- **仍然未验**：真挂满 8 小时 LOH 是否重新堆积；T-040 闲置淘汰是否真触发过。

### 3.3 主线清零后剩下的都是「需要外部条件」的

| 项 | 卡在哪 |
|---|---|
| **T-247 壳退出** | 取证已具备（T-262），等下一次真实崩溃抓现场 |
| T-040 会话淘汰 | 要真挂 2 小时以上 |
| 长挂机 LOH | 要真挂 8 小时 |
| T-214 codegraph | **决策不做**，不是搁置 |
| S-352 语音出站 | 缺飞书 opus / 微信 silk 凭据，盲改 = 假功能 |

---

## 四、本轮核心：崩溃取证链（这条最重要）

### 4.1 现场

13:34 前后 dev 壳**静默消失**，只留一个对话框：

```
wishful-work has stopped working
Error launching CrashSender.exe
```

**点了「确定」之后进程才消失。**

### 4.2 查证过程与结果

| 取证途径 | 结果 | 含义 |
|---|---|---|
| `logs/2026-11-11.log` | 停在 **13:34:26**，最后一条 `memory total ws=799.3MB` | 崩在 13:34:26 ~ 13:39:26 之间，**日志无任何异常** |
| `[crash]` 行 | 全天**只有 1 条**：`11:47:01 kind=UNKNOWN_PROCESS_EXITED(0) exitCode=0xFFFFFFFF` | 那是**上午 11:47 那次**，与本次无关 |
| Application 日志（近 5h，Error/Critical） | **0 条** | 不走 WER 常规路径 |
| System 日志（近 4h） | 只有 DCOM 10016 权限警告 | 系统噪声 |
| `LocalDumps\wishful-work.exe` | 已配置：`DumpFolder=D:\claw\wishful-work\.wishful-claw\crashdumps`、`DumpType=2`（完整）、`DumpCount=3` | **配置是对的** |
| 该目录实际内容 | **空** | **配置了却没写出 dump** |
| WebView2 `Crashpad\reports` | 空（只有 `settings.dat` 在 13:37:11 被改） | webview 层没崩 |
| `WerSvc` | **Stopped / Manual** | ← **这是关键** |
| `CrashSender.exe` | 全盘**不存在** | ← **这是第二个关键** |

### 4.3 结论：为什么每次都在瞎猜

**两个独立故障叠在一起，把取证链彻底掐断了。**

```
① 进程崩了（原因待定，可能是 0xC0000374 堆损坏，见 T-247）
        ↓
② Windows 尝试走 WER：启动 CrashSender.exe 收 dump
        ↓
③ CrashSender.exe 不存在  →  弹 "Error launching CrashSender.exe"
   WerSvc 又是 Stopped   →  就算存在也不会写 dump
        ↓
④ 进程挂在对话框上不退出（所以「点确定才消失」）
        ↓
⑤ 结果：Application 日志没有、dump 没有、crashpad 没有
        ⇒ 只剩壳日志"突然停止"，无法定位
```

### 4.4 顺带确认：`webview_watch` 是好的，崩的不是它管的那层

`src/tauri/src/webview_watch.rs` 完整实现了 `ICoreWebView2::add_ProcessFailed`，
在 `main.rs:205` 装上。证据：

- 11:47:01 那条 `[crash]` 行**就是它写出来的** ⇒ 监听器工作正常。
- 13:34 这次**没有** `[crash]` 行 ⇒ **挂掉的是壳主进程整个，不是 WebView2 子进程**。

这条区分很重要：上午那次「黑屏只剩浏览器亮」是 webview browser 进程死（有日志）；
这次是壳自己死（无日志）。**两个不同的 bug，别混为一谈。**

### 4.5 该修的是什么

**不是修崩溃，是先修「崩溃能被看见」。** 没有 dump，后面所有尝试都是猜。

> **2026-11-11 13:50 更新：已实施，实测通过。** 见 `requirements/T-262.md`。

| 优先级 | 动作 | 状态 |
|---|---|---|
| **P0** | 壳内装自己的 panic / crash hook，直接落盘（不依赖 WER/CrashSender） | ✅ **已完成** |
| ~~P0~~ | ~~`WerSvc` 拉起并确认 `LocalDumps` 真的生效~~ | ❌ **实测无收益，放弃** |
| P1 | 确认 `0xC0000374` 是否同一根因（T-247） | ⏸ 等现场 |
| P2 | 给壳加 watchdog：异常退出时写「最后一条正常日志 + 退出码」 | ⏸ 未做 |

**一个被实测推翻的假设**：原本以为「`WerSvc` 没启动」是 dump 缺失的原因。实测把
`WerSvc` 弄到 Running、`LocalDumps` 配置逐项确认、目录可写、无 Disabled 策略，
然后跑一次已知会崩的程序 —— **dump 依然一个都没有**。

所以 WER 这条路在本机**不可依赖**，自带落盘是唯一可靠路径。

### 4.6 实施结果

新建 `src/tauri/src/crash_guard.rs`，两条路径都验证过：

| 崩溃类型 | 接住它 | 实测 |
|---|---|---|
| Rust `panic!` | `std::panic::set_hook` | ✅ 3570 字节，17 层栈 |
| SEH（`0xC0000005` 等） | `SetUnhandledExceptionFilter` | ✅ 4228 字节，异常码 + 地址 + 栈 |
| `0xC0000374` 堆损坏 | **都接不住** | 走 `RaiseFailFastException`，机制上无解 |

现场写到 `~/.wishful-work-dev/crash/crash-live.txt`，每次启动自动归档上一次的
—— **非空即代表上次异常退出**，启动日志会主动打一行提醒。

---

## 五、给下一步的结论

1. **功能面没有新债**。主仓对账那条轴已经清零，剩下不同步的都是有据可查的（`src/main` 依赖 / 缺真实凭据 / 决策不做）。
2. **内存不是当前瓶颈**。LOH 16.6 MB 稳定，`recycled` 平。别再往这条线上加人。
3. **崩溃取证已修通**（T-262）：panic 和 SEH 两类都能落盘，`0xC0000374` 机制上抓不到。下一步是等真实崩溃抓现场，而不是继续猜。
4. **本仓与主仓的差异口径要守住**：主仓不是「正确参照」——`db/messages-list-locator`
   那条就是本仓修对了、主仓还坏着（恒返回 `[]`，rail「看起来正常」是坏死的正常）。
5. **一条方法论**：本轮最有价值的产出不是修复，而是**推翻了「启 WerSvc 就有 dump」这个假设**。
   配置看着对 ≠ 生效，必须实测。

---

## 附：相关文档

| 文档 | 内容 |
|---|---|
| `docs/tauri-memory-report.md` | 内存主线完整报告（86 KB） |
| `docs/tauri-parity-audit.md` | 主仓对账（45 KB） |
| `docs/browser-tool-investigation-2026-11-11.md` | 浏览器工具 30 秒卡顿（T-256 已修） |
| `docs/iteration-naming.md` | `T-` 前缀与迭代命名规则 |
| `docs/plans/t3-iter-3/requirements/T-247.md` | 壳堆损坏退出（P0，根因未定） |
| `docs/plans/t3-iter-3/requirements/` | 当前迭代 92 条需求 |
