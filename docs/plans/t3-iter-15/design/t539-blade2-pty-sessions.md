# T-539 刀 2 施工前提与拆解（2026-12-02）

> 刀 2 的原话是「MiniPty 后端实例化」，听起来是一件事。摸完链路之后它至少是三件，
> 而且**有一件是不能搞错的**：终端命令不能变成「渲染层 → 壳 → sidecar → worker」四跳。
> 这份文档先把这件事钉死，再谈分段。

## 一、摸清的链路（都是读代码得来，不是推的）

| 事实 | 位置 |
|---|---|
| worker 是 MessagePack 的 IPC **服务端**，named pipe，`maxNumberOfServerInstances: 1` | `LocalIpcWorkerServer.cs:59-64` |
| 那个唯一客户端是 **Rust 壳**，不是 sidecar | `src/tauri/src/worker/*`；日志「worker pipe 已连接」出自壳 |
| 壳与 sidecar 之间是另一条通路，`terminal:*` 事件从 sidecar 经壳到渲染层 | `terminal.rs:1-27`（整域转发的理由写在文件头） |
| agent 的 Terminal 工具**已经**是反向请求：worker → 壳 → `terminal:start/read/stop` | `AgentRuntimeTerminalExecutor.cs:12-20` |
| 会话表、seq、环形缓冲、哨兵全在 TS 里，890 行 | `src/host/terminal/terminal-handlers.ts` |

## 二、为什么不能顺手让 sidecar 去连 worker

最省事的写法是「worker 再开一个 pipe，sidecar 直接连」。**否掉**，理由是它会造出四跳：

```
渲染层 → 壳 → sidecar → (pipe) → worker
```

而现在的两跳是 `渲染层 → 壳 → sidecar`。终端搬进 worker 之后正确形状是 `渲染层 → 壳 → worker`，
**sidecar 在整个终端域里不该出现在路径上**，否则：多一次序列化、多一个会崩的中点、
sidecar 空闲回收还得继续盯着终端域（T-380 那套判活白盯）。

单据 §四 收益 2 写的是「session 与 runtime 同生命周期」——那是**换一个宿主**，
不是**多加一段管道**。这两件事在代码里长得像，在故障面上完全不同。

## 三、拆解

| 段 | 内容 | 验收（能在本机证明） |
|---|---|---|
| **2a** | C# 侧 `PtySessionRegistry`：会话表 / seq / 输出环形缓冲（64 KB，与 TS 同口径）/ 退订 | 自制断言测试工程，不 spawn 真 shell 也能测表与缓冲；spawn 的部分用 in-box ConPTY 跑一次真命令 |
| **2b** | worker 的 `terminal.*` 命令（start / write / resize / stop / list），注册进 dispatcher；`terminal:output` / `terminal:exit` 反向帧 | 用 worker 的 IPC 客户端手工敲一遍，壳不动 |
| **2c** | 壳侧 `terminal:*` 按后端分流（刀 3 的正身），渲染层订阅对齐 | 开关切到 C# 后 tab 能用；切回来旧行为一字不差 |

**2a 不接线**：命令表里没有它，壳也调不到，跑起来对现有终端零影响。
这是刻意的 —— 它是唯一能在这台机器上**单测**的一段，先把它做扎实。

## 四、2a 的实现边界

- 只做**会话与缓冲**，不做哨兵解析：哨兵（`__WC_DONE_<token>__:<code>`）是 T-304 的语义，
  现在 host 与渲染层共用 `src/shared/terminal-sentinel.ts` 一份实现。C# 侧再写一份就成三份，
  必然漂移 —— 2a 只负责**原样保留字节**，解析留给消费方。
- 缓冲口径对齐 TS：`MAX_OUTPUT_BUFFER_BYTES = 64 * 1024`，超出从头部丢；`seq` 单调递增，
  `read(afterSeq)` 只回增量。
- 环形缓冲必须**按 UTF-8 字节**截断，不能按 `string.Length` —— 中文一个字三字节，
  按字符截会把多字节序列劈开，回放时出乱码。
- 会话上限对齐 `MAX_ACTIVE_SESSIONS = 32`。

## 五、2a 之前必须先确认的一件事

MiniPty 要引到 `WishfulClaw.Worker.csproj` 里。探针证明了「加 MiniPty 后 AOT 产物不增重
（−35 KB 噪声内）且无原生文件」，但那是**独立程序**。worker 是 21 MB 的 AOT 大件，
引用后要重跑一次 `publish-aot-worker.mjs` 对比体积 —— 数字变了得先解释清楚再往下走。

## 六、风险
1. **PSReadLine 在 ConPTY 下的重绘**：探针已验行为一致，但那是单会话。多 tab 并发未测。
2. **`MESSAGEPACK_EVENTS` 白名单**：新增 worker 侧事件名要同步 `check-msgpack-events.mjs`，
   漏了就是「事件发了但前端收不到」这种最难查的静默故障。
3. **反向请求的目标切换**：`terminal.start/read/stop` 现在指向 sidecar 域。切到 worker 后，
   agent 的 Terminal 工具必须落在**同一批会话**上（用户看得见、摸得着），否则工具与 dock 分家。
4. **双轨期两套缓冲口径**：如果 TS 与 C# 的缓冲/seq 语义有一处不一致，
   切开关后会出现「同一条命令，两个后端读到的尾部不同」。2a 的断言先把口径写死。

## 七、刀 2b 已对齐 / 2c 还欠的契约差异（2026-12-02 实读 `terminal-handlers.ts` 得来）

刀 2b 已经把能对上的对上了（都是一次性的形状问题，越早改越便宜）：

| 项 | TS 口径 | 2b 现状 |
|---|---|---|
| `terminal:resize` | clamp 到 `MIN_COLS/MIN_ROWS`；**同尺寸不碰 pty**（T-274 §5.5）；不在的会话回 `{error}` | ✅ 已对齐 —— `TerminalResizeResult(Success, Unchanged, Error)` |
| `terminal:input` | 不在 → `{error:'Terminal not found'}`；已退出 → `'Terminal already exited'`；Ctrl+C 置 `interrupted` | ✅ 已对齐（`WriteAsync` 返 bool，Ctrl+C 改标记） |
| `terminal:kill` | 不在 → `{error:'Terminal not found'}` | ✅ 已对齐 |
| `terminal:created` 事件 | 建会话时推一帧（渲染层先建 tab，T-360 处理了先到后到） | ✅ 已补 |

**2c 必须补、现在刻意不做**（都不是形状问题，是真功能，该单独一刀）：

1. ~~**`terminal:list` 的返回是平铺数组，且带 `buffer`**~~ → ✅ **2c 已补（12-03）**：
   壳侧 `adapt()` 把 worker 的 `{sessions}` 抽成数组，`TerminalModule` 的 list/get 都走
   `WithBuffer`（`SnapshotText` 有状态解码）—— 重开 tab 能回放历史。
2. **记录里的字段比 TS 少**：`command` / `commandRunning` / `interrupted` / `exitSignal`。
   **2c 结论（plan §四 #6）**：
   - `commandRunning` / 哨兵退出码 —— **双轨期不报**。不写第三份正则，代价是 C# 的
     `terminal/start` 一律新开终端（`reused:false`），不复用 shell。判据：宁可多一个 tab，
     不能把第二条命令打进还在跑第一条的 shell。
   - `command` / `interrupted` —— 账本里有（`PtySession.Interrupted`），但记录里没导出。
     不影响渲染层（它不读这四个），agent 侧也不读（executor 只读 `status` / `tail` /
     `exitCode` / `commandRunning`），所以**不为了齐形而加字段**。
   - `exitSignal` —— C# 的 ConPTY 只有退出码，没有「被哪个信号杀」这个概念，形状上就补不了。
3. **`terminal/read` 是 2b 多加的** → ✅ **保留为 worker 独有**（12-03 定）：壳侧只在
   **反向**（agent 那条 `terminal:read`）分流时把 `read` 变成目标方法，渲染层不知道它的存在。
   这是本仓独有的内通道，不往 TS 侧补——补了就要同步三份白名单，换不到任何行为。
4. **`terminal/read` 的回执形状（12-03 09:4x 修）** → ❌ 曾经回 `{id, chunks}`，但读它的只有
   `AgentRuntimeTerminalExecutor.ReadAsync`，它要 `{success, text, status}`；而且参数名是 `terminalId`
   不是 `id`。两个错叠起来**一个错误都不报**，只恒回「Failed to read terminal.」。
   已改成 TS `handleTerminalRead` 的逐字段口径 + `AssertReadResultMatchesExecutorContract` 断言锁住。

## 八、刀 2c 的取证边界（12-03）

**已证**（不需要机器）：dock 里 xterm 画出 `PowerShell 7.7.0` 提示符（`.wishful-work/notes/t539-dock.png`）；
日志 `[shell] 终端后端：worker(ConPTY)` + `terminal:created/output/exit` 三条事件到达壳；
`terminal-roundtrip` 探针（create/get/回显/kill）0 失败；`ci:checks` 132/132。

**未证**：agent 的 `Terminal` 工具在 **dev 壳**里那一趟（反向 `terminal:start` 真的落到 worker）。
原因不是没实现，是 agent 自己跑在正式版实例里 —— 那个实例的 worker 是 12-02 的旧二进制，
反向怎么走都验不到 dev 里的新 worker。所以这条列进 `manual-verification/windows.md` D 节，
由老大在 dev 里点一下（起一条命令，看它是不是出现在同一个 dock 列表）。

