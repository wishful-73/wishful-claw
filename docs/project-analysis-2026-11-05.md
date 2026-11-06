# Wishful Work 项目全面分析

> **本文档回答什么**：本仓现在是什么状态、Tauri 壳跑到哪一步、内存问题（2–4 GB 暴涨）的真实成因是什么、哪些结论有实测支撑、哪些仍是待验证的假设。
>
> **与既有文档的分工**：`project-analysis.md` 是架构通识版；`tauri-shell-and-memory-analysis.md` 是 11-04 的换壳与内存专项。**这一份是 11-05 的全面复核**，重点在「推翻此前的错误定性」和「可执行的下一步」。
>
> **数据口径**：2026-11-05 09:00–10:00 实测。行数、进程内存都是快照值，改代码或重启就变。
>
> **复现命令**见文末附录。

---

## 0. 结论先行

一句话：**壳跑通了、链路是通的；2–4 GB 暴涨的元凶是 .NET Worker，不是渲染层，而 Worker 暴涨的直接观测证据在 Tauri 壳自己的日志里。**

六条硬结论，按可信度排序：

| # | 结论 | 证据强度 |
|---|---|---|
| 1 | Tauri 壳端到端可用，加载的是 dev server（`127.0.0.1:5173`），数据目录隔离正确 | **实测确认** |
| 2 | **2–4 GB 暴涨发生在 Worker 进程**：5 分钟 158.9 MB → 2053.1 MB，且**不回落** | **日志实测** |
| 3 | 同期 renderer 峰值 1207 MB 但**回落到 252 MB** ⇒ renderer 是可回收的峰值，不是泄漏 | **日志实测** |
| 4 | Worker 跑的是 **Debug + JIT**（128 KB apphost），不是 AOT；`frag=767.4 MB` 是 LOH 碎片 | **构建产物确认** |
| 5 | 截图 base64 在 Worker 里有 **4–5 份并发副本**（response / data / ArrayBufferWriter / Clone / 新 buffer） | **代码确认** |
| 6 | `SessionSummaryPanel` 全量回退只有 5 个会话会命中，最大 6.3 MB ⇒ **不是主因** | **全库 SQL 实测** |

**此前定性里被推翻的两条**：

- ❌ 「renderer 是主因」→ renderer 峰值 1207 MB 但能回落，属于短暂峰值。
- ❌ 「`SessionSummaryPanel` 全量加载 `SELECT *` 撑起 2–4 GB」→ 全库只有 5 个会话触发，总量 12.3 MB。

---

## 1. 仓库现状

### 1.1 代码体量（2026-11-05 快照）

| 类型 | 文件 | 行数 |
|---|---:|---:|
| TypeScript | 877 | 133,399 |
| TSX | 386 | 72,264 |
| C# | 498 | 81,430 |
| **小计（主语言）** | **1,761** | **287,093** |
| Rust | 19 | 5,511 |
| MJS | 21 | 2,088 |

> 口径：排除 `node_modules`、`bin`、`obj`、`dist*`、`target`、`.wishful-claw`。

Rust 从 11-04 的 8 文件 / 1,626 行涨到 **19 文件 / 5,511 行** —— 这轮壳的实现在快速变厚。

### 1.2 模块职责

| 目录 | 文件数 | 职责 |
|---|---:|---|
| `src/renderer` | 894 | React 19 前端：`components` / `lib` / `stores` |
| `src/runtime` | 446 | .NET 11 Worker，七个子项目 |
| `src/main` | 193 | Electron 主进程：`ipc` / `channels` / `lib` |
| `src/shared` | 24 | 跨端契约 |
| **`src/tauri`** | **16 源文件** | **Rust 壳（本项目主线）** |
| `src/preload` | 2 | contextBridge |

### 1.3 Rust 壳模块地图

```
src/tauri/src/
├── main.rs        23 KB   入口：窗口、WebView2 参数、CDP、启动日志
├── bridge.rs      41 KB   channel 分发主体（最大文件）
├── worker.rs      13 KB   named pipe 连接与转发
├── reverse.rs     14 KB   Worker → Main 反向请求
├── memory.rs      29 KB   进程树采样 + 角色分类 + 5s/5min 监控
├── fs.rs          34 KB   fs:* 21 个接口
├── git.rs         21 KB   git:* 32 → 5 个 worker 方法
├── cron.rs        18 KB   cron:* 数据库半边
├── log.rs         18 KB   log:* 四个接口
├── draft.rs       14 KB   input-draft:*
├── http.rs        10 KB   api:request（reqwest + native-tls）
├── events.rs       5 KB   MessagePack 事件编码
├── brand.rs        5 KB   品牌唯一真源
├── dialog.rs       4 KB   三个对话框
└── updater.rs      6 KB   update:* 状态机外壳
```

`shim/api-shim.js`（13 KB）经 `main.rs` 的 `include_str!` **编译期嵌入**，改完必须重新 build。

---

## 2. Tauri 壳：已跑通

### 2.1 端到端链路（实测）

```
$ node scripts/dev-tauri.mjs
  ├─ vite dev server        → http://127.0.0.1:5173  (HTTP 200)
  ├─ C# Worker              → \\.\pipe\wishful-claw-18e501a4c3646aec6470
  └─ wishful-claw-shell.exe → target\debug\wishful-claw-shell.exe
```

进程树实测（PID 25712，09:23 启动）：

| PID | 进程 | 说明 |
|---|---|---|
| 25712 | `wishful-claw-shell.exe` | Rust 主进程，56 MB |
| 10768 | `WishfulClaw.Worker.exe` | `bin\Debug\net11.0`，pipe 已连 |
| 27128 | `msedgewebview2.exe` | WebView2 browser |
| 2752 | `msedgewebview2.exe` | renderer |

CDP 验证（`http://127.0.0.1:9445/json/list`）：

```json
{ "type": "page", "title": "Wishful Claw", "url": "http://127.0.0.1:5173/" }
```

**关键**：URL 是 `127.0.0.1:5173`，即 **dev server**；生产内嵌模式会是 `tauri.localhost`。数据目录落在 `~/.wishful-claw-tauri-dev`，与 Electron 的 `~/.wishful-claw` 完全隔离。

### 2.2 三个曾经的坑（已修，别踩回去）

| 坑 | 根因 | 修法 | 编号 |
|---|---|---|---|
| release 壳偷偷连 devUrl | `custom-protocol` feature 从未启用 → `tauri::is_dev()` 恒真 | `Cargo.toml` 补 feature + 编译期闸门 | T-024 |
| 双壳共写同一个 `index.db` | 数据目录默认值相同 | 改 `.wishful-claw-tauri` + `shell.lock` 单实例锁 | T-011 |
| exe 里塞了 10 MB sourcemap | `dist-renderer` 无脚本生成，靠手工敲 | `scripts/build-frontend-tauri.mjs` + 构建期断言 | T-027 / T-028 |

### 2.3 仍未补齐的能力

- **`desktop:*` 全部未实现** ⇒ 截图、点按在 Tauri 壳上不工作。这直接导致「反复截图暴涨」场景**只能在 Electron 侧复现**。
- **4 个 msgpack 通道未映射**：`db:messages:{list-locator,list-page,request-context,window-around}:msgpack`。`bridge.rs` 只映射了不带 `:msgpack` 后缀的版本，实测 invoke 返回 `byteLength: 1`（空载荷）。
- **`plugin:*`(43) / `ssh:*`(40)** 静态扫描零调用方，暂不碰。

---

## 3. 内存问题：真凶是 Worker

### 3.1 日志里的决定性证据

`~/.wishful-claw-tauri-dev/logs/2026-11-05.log` 原文（`ws` = 工作集，单位 MB）：

```
01:39:17  worker  ws= 158.9   managed= 211.9   heap= 165.8   frag= 17.0
01:44:34  worker  ws=2053.1   managed=1313.4   heap=1561.3   frag=767.4   [memory high]
01:49:37  worker  ws=2050.4   managed=1313.5   heap=1561.3   frag=767.4   [memory high]
```

**5 分钟涨 1.9 GB，之后 5 分钟纹丝不动。** 这不是缓慢泄漏，是**一次性的大对象堆积加上堆无法压缩**。

同期其他进程：

```
01:44:34  shell    ws= 356.0   peak=1489.7
01:44:34  browser  ws= 141.8   peak=1217.3
01:44:34  renderer ws= 252.8   peak=1207.7
01:49:37  renderer ws= 252.3   peak=1277.8      ← 峰值高，但工作集回到 252
```

**判据**：`peak` 记录历史最高，`ws` 是当前。renderer 的 peak 1207 而 ws 252 —— 说明它**涨上去又还回来了**，是峰值不是泄漏。Worker 的 ws 2050 ≈ peak，**还不回来**。

### 3.2 为什么 Worker 是 Debug + JIT

```
src\runtime\WishfulClaw.Worker\bin\Debug\net11.0\WishfulClaw.Worker.exe   128 KB
```

128 KB = apphost 壳，.NET 运行时从 `C:\Program Files\dotnet` 加载（`runtimeconfig.json` 里 `"framework": "Microsoft.NETCore.App"`）。

`WishfulClaw.Worker.csproj` 有 `<PublishAot>true</PublishAot>`，但**那是 `dotnet publish` 才生效**，`dotnet build` 的 Debug 产物跟 AOT 无关。

后果三条：

1. **没有优化**：临时对象分配量比 Release 高；
2. **LOH 门槛 85 KB**：截图 base64（670 KB ~ 7 MB）全部直接进 LOH；
3. **LOH 不压缩**：`frag=767.4 MB` 就是 LOH 空洞。除非触发 `GCSettings.LargeObjectHeapCompactionMode`，否则这些空洞**永远还给操作系统不了**。

> **这条推翻 T-029 的一半结论**。T-029 用 `managed` 三次独立启动都是 212.7 MB 就断定「别在构建方式上花时间」—— 那个结论针对的是**空闲基线**，没错。但 2–4 GB 是**运行期峰值**，跟 LOH 压缩策略强相关，构建方式在这里有影响。

### 3.3 截图 base64 的 4–5 份副本

链路（`DesktopScreenshot` 工具）：

```
① main  desktop-screenshot.ts:198
     pngBuffer.toString('base64')        → 一份 base64 字符串（PNG × 1.33）

② IPC  报文里这份字符串被序列化进 JSON   → 传输层又一份

③ worker AgentRuntimeReverseRequests.cs:97
     pending.TrySetResult(result.Clone())
     → JsonElement.Clone() **深拷贝整棵树**，脱离原 JsonDocument 的池

④ worker AgentRuntimeDesktopExecutor.cs:205
     var data = JsonHelpers.GetString(response, "data")
     → GetString 产生**新的 string**

⑤ worker Encoding.cs:54
     writer.WriteString("data", data)     → 写进 ArrayBufferWriter（又一份字节）

⑥ worker Encoding.cs:68
     document.RootElement.Clone()          → 再深拷贝一次（这一次是最终返回值，长期持有）
```

一张 1680×1120 的 PNG 约 7.2 MB RGBA 原始、压完 PNG 约 670 KB、base64 约 893 KB。**五份就是 ~4.5 MB / 次**。反复截图 100 次 → 450 MB 且全是 LOH 对象。

**这不是「泄漏」**：对象最终会被回收。但 LOH 回收后**不压缩**，洞留在那儿，于是 WS 只涨不降 —— 和日志里的 `frag=767 MB` 完全吻合。

### 3.4 已被证伪的假设（别再查一遍）

| 假设 | 证伪方式 | 结论 |
|---|---|---|
| renderer 是主因 | 日志 ws 回落 252 MB | ❌ peak 不等于泄漏 |
| `SessionSummaryPanel` 全量 `SELECT *` | 全库 SQL：仅 5 会话命中，合计 12.3 MB | ❌ 量级不够 |
| `messageLocatorRows` 带 meta | `ListLocator` 的 SQL 只查 7 个字段 | ❌ 不承载 meta |
| “没压缩的会话才没摘要” | 18 个有摘要会话里 13 个摘要就在最近 5 轮内 | ⚠️ 触发条件是「压缩后又聊了 5 轮以上」 |
| 截图导致 renderer 暴涨 | renderer 可回落 | ❌ 主因在 worker |

> 「压缩后有摘要」这一点兄弟说得对：**有压缩就一定有摘要**，这点没错。我此前错在把「摘要存在」当成「摘要必在窗口内」。真实触发条件是 **`max_turn - last_summary_turn > 5`**，即压缩完成后又继续聊了 5 轮以上。全库 18 个带摘要会话里，只有 5 个满足。

### 3.5 当前 Worker 内部状态（实测）

`SystemModule.cs:36-44` 的采样实现：

```csharp
var gcInfo = GC.GetGCMemoryInfo();
return new SystemMemorySnapshot(
    true,
    Environment.ProcessId,
    GC.GetTotalMemory(forceFullCollection: false),  // managed
    gcInfo.HeapSizeBytes,                            // heap
    gcInfo.FragmentedBytes,                          // frag
    process.WorkingSet64,                            // ws
    null);
```

`forceFullCollection: false` ⇒ **不强制 GC**，所以 `managed=1313 MB` 是「还没回收的活对象」。加上 `frag=767 MB`，正好对上 `heap=1561 MB`。

### 3.6 第二个真凶：`SessionConversationManager` 无上限驻留

这是**比截图更结构性**的一块。`SessionConversationManager.cs:10-12`：

```csharp
public static class SessionConversationManager
{
    private static readonly ConcurrentDictionary<string, SessionConversation> _sessions = new(StringComparer.Ordinal);
```

注释自己写着：「**Lives for the process lifetime; entries are removed on session switch or explicit clear**」。

**但「session switch」这个说法是假的。** 全仓调用方实测：

| 调用点 | 时机 |
|---|---|
| `AgentRuntimeTools.cs:408` | **会话被删除**时 |
| `SubAgentExecutor.cs:172` / `Background.cs:206` | subagent 结束 |
| `GoalOrchestratorModels.cs:120` | goal 结束 |
| `AgentLoop.cs:83` | `GetOrCreate`（只增不减） |
| `SessionRestoreTools.cs:95` | `GetOrCreate` |
| `AgentRuntimeContextCompressionTools.cs:310` | `GetOrCreate` |

**普通切换会话根本不调 `Remove`。** 于是：

- **只有发送过消息的会话**才会在这个字典里有条目 —— 会话是前后端分离的，纯切换不写后端、不建 `SessionConversation`（**这一点兄弟本人指正过，我最初的「切 N 个会话就有 N 条」是错的**）
- 但**发过消息就永远留着**：一个会话跑完，字典里那一条不会自己消失，直到会话被删除
- 每个条目同时持有 **`List<AgentRuntimeChatMessage> _conversation`（解析后对象）** 和 **`List<JsonElement> _wireConversation`（wire JSON）** —— **一份对话两份表示**
- 所以增长的真实驱动是「**发过消息的会话数**」，不是「切换过的会话数」。124 个会话里如果几十个都发过消息，且其中几个是 110 MB meta 量级，GB 级就是必然
- **永远不会自己掉** —— 这就是 `ws` 只涨不降、`frag` 只增不减的结构性来源

**为什么之前没被重视**：原设计假设「压缩时会重置单个会话，所以总量不会太大」。这个假设在**单会话**上成立，在**多会话累加**上不成立 —— 压缩只让一个会话变小，从来不让别的会话退出。空闲 2 小时后仍在占用，正是这个缺口。

**本轮已加观测**（T-039）：`worker/session-cache` 通道 + `SessionConversationManager.SnapshotSizes()`，能把「驻留会话数 / 总 wire 消息数 / 最大的 5 个会话」直接读出来。**先能看见，再定淘汰策略** —— 没有这组数，任何上限都是在猜。

---

## 4. 数据库现状

`~/.wishful-claw-tauri-dev/index.db` 实测：

| 指标 | 值 |
|---|---|
| 文件大小 | 862.2 MB |
| 消息总数 | 7,760 ~ 7,762 |
| 会话数 | 124 |
| `meta_bytes` | **472.4 MB（450.6 MB）** |
| `content_bytes` | 9.2 MB |
| **meta / content 比** | **51 倍** |
| 最大单条 meta | 5,524,875 字符 |

**meta 构成**（parsed=4434 / failed=2）：

| 字段 | 字节 | 占比 |
|---|---:|---:|
| `segments` | 224.8 MB | 49.9% |
| `toolCalls` | 175.3 MB | 38.9% |
| `thinking` | 42.1 MB | 9.3% |
| `content` | 7.1 MB | 1.6% |

**同一批工具调用存了两遍** —— 最大单条 meta 里 `toolCalls` 239 条 / 2,582,628 字符，`segments` 505 条 / 2,781,927 字符。

**最大会话**：`4n_xBR24HcNwwkcAcl4u1`（标题「继续推进」），1,763 条消息 / 882 轮 / meta 110.7 MB。

**仍带 base64 的消息**：17 条，共 3.5 MB（S-284 的剥离器生效了，但历史遗留少量）。

---

## 5. 待办优先级

按「对 2–4 GB 的实际影响」排序，不按代码量。

### P0 —— 直接影响 2–4 GB

| 编号 | 事项 | 依据 |
|---|---|---|
| ~~T-031~~ | ✅ **已落地：Worker 改 Release 构建**，`resolve_worker_path` 改为 Release 优先、Debug 回退。实测基线 `managed` **212.7 → 177.1 MB**、`frag` 17.5 → 15.5 MB | 见 §7 |
| T-032 | **截图链路砍副本**：`CreateScreenshotContent` 别 `Clone`，直接流式写；`data` 别二次 `GetString` | 五份副本 |
| ~~T-033~~ | ✅ **已落地：截图后 `GCSettings.LargeObjectHeapCompactionMode = CompactOnce`**（不主动 `GC.Collect`，只交出压缩许可） | 见 §7 |
| ~~T-034~~ | ✅ **已落地：`System.GC.ConserveMemory=5`** 写进 csproj，已确认落进 `runtimeconfig.json` | 见 §7 |
| ~~T-039~~ | ✅ **已加观测：`worker/session-cache`** 暴露 static 字典驻留规模（会话数 / wire 消息总数 / 最大 5 个） | 见 §3.6 |
| **T-040** | ✅ **已落地：`SessionConversationManager` 闲置淘汰**。两级：闲置 30 min 丢弃 + 常驻上限 8 条。**不保护 `__subagent__` / `__goal__` / `__default__`**（它们由各自执行器显式 `Remove`）。丢弃安全 —— `AgentLoop.cs:89` 的 `MessageCount == 0` 会从 DB 懒恢复 | §3.6 |

### P1 —— 结构性收益

| 编号 | 事项 | 依据 |
|---|---|---|
| T-035 | meta 里 `toolCalls` 与 `segments` 存两遍 ⇒ 落库只留一份 | 450 MB 里约 175 MB 是重复 |
| T-036 | `SessionSummaryPanel` 全量回退改成带 `LIMIT` 的窗口查询 | 5 个会话会命中 |
| T-037 | `desktop:*` 在 Tauri 壳侧实现（否则截图场景无法在壳上验证） | 功能缺口 |
| T-038 | 4 个 msgpack 通道补映射 | `byteLength: 1` |

### P2 —— 打包与体量

| 编号 | 事项 | 依据 |
|---|---|---|
| T-026 | 首屏 chunk 治理：`index` 5.15 MB 单文件 | `gpt-tokenizer` 9.4% / `katex` 10.7% / `lucide-react` 10.5% |
| — | `package.json` 1.0.5 vs `tauri.conf.json` 1.0.6 版本不一致 | 早前遗留 |

---

## 6. 验证方法

改完之后怎么确认「确实变好了」，看三个数，缺一个都不算数：

| 数 | 从哪拿 | 判据 |
|---|---|---|
| `ws`（工作集） | `memory role=worker ... ws=` | **必须能回落**。只涨不降 = 没还回去 |
| `frag`（LOH 碎片） | `... frag=` | 持续单调上升 = LOH 没压缩。稳定在十几 MB 是正常 |
| `managed` | `... managed=` | 空闲基线。**和 GC 策略无关，和构建方式有关** |

**最容易搞错的一点**：`peak` 是历史最高，**不是当前**。renderer `peak=1207MB` 但 `ws=252MB`，说明它涨上去又还回来了 —— 拿 peak 当泄漏证据会得出完全相反的结论。

**GC 后回得去就不是泄漏** —— 这句话只在 `ws` 上成立，在 `managed` 上不成立（`forceFullCollection: false`，那个数本来就没强制回收）。

---

## 7. 本轮已落地的修改（2026-11-05）

### 7.1 T-031：Worker 改用 Release 构建

**问题**：`resolve_worker_path` 硬编码只找 `bin\Debug`，所以壳永远拉起 JIT + 无优化的 Debug 进程。

**改动**（`src/tauri/src/worker.rs:288-310`）：

```rust
for config in ["Release", "Debug"] {
    for tfm in ["net11.0", "net10.0", "net9.0", "net8.0"] {
        let candidate = repo_root.join("src").join("runtime")
            .join("WishfulClaw.Worker").join("bin")
            .join(config).join(tfm).join(exe_name);
        if candidate.exists() { return Some(candidate); }
    }
}
```

保留 Debug 回退，**原有开发流程不受影响**（没跑过 Release 构建时照常回退）。

**实测**：

| 指标 | Debug worker | Release worker | 变化 |
|---|---:|---:|---|
| `ws` | 168.9 MB | 152.5 MB | −16.4 |
| `managed` | 212.7 MB | 177.1 MB | **−35.6** |
| `heap` | 176.9 MB | 169.0 MB | −7.9 |
| `frag` | 17.5 MB | 15.5 MB | −2.0 |

进程确认：`"D:\...\WishfulClaw.Worker\bin\Release\net11.0\WishfulClaw.Worker.exe"`。

> 这是**基线**改善，不是峰值。2–4 GB 的峰值要靠 T-032/T-033 压，本轮只把地基换了。

### 7.2 T-033：截图后允许压缩 LOH

**改动**（`AgentRuntimeDesktopExecutor.Encoding.cs` 新增 `RequestLohCompaction()`，两处截图返回点调用）：

```csharp
private static void RequestLohCompaction()
{
    try
    {
        System.Runtime.GCSettings.LargeObjectHeapCompactionMode =
            System.Runtime.GCLargeObjectHeapCompactionMode.CompactOnce;
    }
    catch (Exception) { /* 受限环境会抛，不影响功能 */ }
}
```

**设计取舍**：只设 `CompactOnce`（只对下一次 GC 生效、跑完自动复位），**不主动 `GC.Collect`** —— 让运行时自己决定时机，避免每次截图都付压缩代价。

### 7.3 T-034：GC 更积极地归还内存

**改动**（`WishfulClaw.Worker.csproj`）：

```xml
<ItemGroup>
  <RuntimeHostConfigurationOption Include="System.GC.ConserveMemory" Value="5" />
</ItemGroup>
```

已确认落进 `bin\Release\net11.0\WishfulClaw.Worker.runtimeconfig.json`：

```json
"System.GC.ConserveMemory": 5
```

**为什么是 5 不是 9**：9 会明显吃 CPU，Worker 是常驻进程，不值得。**为什么不设 `HeapHardLimit`**：Worker 与 Electron/WebView2 抢同一台机器的内存，硬上限设死会让大任务直接 OOM 崩溃 —— 先解决「会不会回落」，再谈「上限设多少」。

> ⚠️ 踩坑记录：`RuntimeHostConfigurationOption` 是 **ItemGroup 元素**，放在 `<PropertyGroup>` 里会报 `MSB4066: 无法识别元素中的特性 "Include"`。

### 7.4 T-039 / T-040：会话缓存驻留与淘汰

这一条是本轮**唯一一个直接对准「只涨不降」的修复**，其余都是压峰值。

**先说清事实边界**（作者 2026-11-05 指正，我最初判断错了一半）：

| 说法 | 对不对 |
|---|---|
| 「切 124 个会话就攒 124 条」 | ❌ **错**。会话前后端分离，纯切换不写后端、不建条目 |
| 「发过消息的会话会一直留着」 | ✅ **对**。这才是真实驱动 |
| 「压缩时会重置单个会话，总量不会太大」 | ⚠️ 单会话成立，**多会话累加不成立** —— 压缩让 A 变小，从不让 B 退出 |
| 「空闲 2 小时后仍在占用」 | ✅ **对**，且这是最该补的缺口 |

**观测**（`SystemModule.cs` 新增 `worker/session-cache`；`bridge.rs` 加显式映射）：

```csharp
context.Register("worker/session-cache", _ =>
    WorkerResponse.Json(SessionCacheSnapshot.Capture(), WishfulClawJsonContext.Default.SessionCacheSnapshot));
```

返回 `sessionCount` / `totalWireMessages` / `topSessions`（最大的 5 个）。**先能看见，再谈策略。**

**淘汰**（`SessionConversationManager.cs`）：

| 参数 | 值 | 理由 |
|---|---:|---|
| `IdleEvictionMs` | **2 小时** | 对齐「空闲 2 小时还占着」这个真实痛点。30 分钟太短，会把「切回去继续聊」变成一次全量 DB restore |
| `MaxRetainedSessions` | **8** | 时间闸压不住「一天发十几个会话」，容量闸兜住。超额按最久未访问砍 |

两档分开跑：

- **`Sweep(keepKey)`**：挂在 `GetOrCreate` 里，时间 + 容量都查（有新会话进来才需要腾地方）
- **`SweepIdle()`**：**后台 `Timer` 每 10 分钟独立调用，只查时间、不查容量** —— 后台不该在没有新请求时无声清掉用户正在读的老会话

`Program.cs` 里的定时器：

```csharp
using var sessionCacheSweeper = new Timer(_ => { SessionConversationManager.SweepIdle(); },
    null, TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(10));
```

**为什么必须是后台定时器**：`Sweep` 原本只挂在 `GetOrCreate` —— 没有新消息进来就永远不触发，用户空闲 2 小时，那条会话照样占着几百 MB。「挂着不动时把内存还回去」只能由时钟驱动，不能指望下一次请求。

**丢弃为什么安全**：`AgentLoop.cs:89` 的逻辑是「`MessageCount == 0` 就从 DB 懒恢复」，下次进这个会话自动重建。唯一会丢的是 status bar 的 cache hit/miss 累积计数（`_sessCacheHit`），那是展示指标，不影响功能。

**保护项**：`__subagent__` / `__goal__` / `__default__` 前缀不淘汰 —— 前两者由各自执行器在结束时显式 `Remove`，提前丢了正在跑的子任务会拿不到自己的对话。

---

## 8. 附录：复现命令

### 8.1 启动壳

```powershell
cd D:\claw\wishful-work
$env:CARGO_TARGET_DIR = "D:\claw\wishful-work\.wishful-claw\build-check"
npm run dev:tauri
```

`--no-build` 可跳过 worker 构建。**壳在运行时构建会报 `os error 5`，必须先停壳。**

### 8.2 验证链路

```powershell
# dev server 在听
(Invoke-WebRequest 'http://127.0.0.1:5173/' -UseBasicParsing).StatusCode    # 200

# CDP 确认加载的是 dev 还是内嵌
(Invoke-WebRequest 'http://127.0.0.1:9445/json/list' -UseBasicParsing).Content
# dev   → "http://127.0.0.1:5173/"
# 内嵌  → "tauri.localhost"
```

CDP 需环境变量 `WISHFUL_CLAW_CDP_PORT`（`main.rs:447`）。

### 8.3 看内存曲线

```powershell
Get-Content "$env:USERPROFILE\.wishful-claw-tauri-dev\logs\2026-11-05.log" -Encoding UTF8 |
  Select-String 'memory' | Select-Object -Last 20
```

### 8.4 摸数据库

```powershell
cd scripts/probes/dbprobe
& 'C:\Program Files\dotnet\dotnet.exe' run --project dbprobe.csproj -- `
  "$env:USERPROFILE\.wishful-claw-tauri-dev\index.db"
```

> 只读探针。**不能加 `--nologo`**（会被当程序参数）；同一项目只能有一个 top-level 文件。

### 8.5 铁律

- **绝不批量 `Stop-Process -Name wishful-claw-shell`** —— 曾误杀用户正在跑的壳。只按 PID。
- **绝不碰 Electron 实例**（用户正在用）。
- 可复跑的诊断脚本放 `scripts/probes/`（进仓库）；一次性探针放 `.wishful-claw\notes\`，用完即删。**必须是纯 ASCII**（PowerShell 5.1 按 ANSI 读 `.ps1`）。
- 读日志/配置一律 `-Encoding UTF8`。
