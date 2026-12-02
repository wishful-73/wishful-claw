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

1. **`terminal:list` 的返回是平铺数组，且带 `buffer`**（`listTerminalSessionRecords(true)`）；`terminal:get`
   回的是**带 buffer 的快照**。2b 的 `{sessions}` 包装与不带 buffer 的记录是为了先能单测；
   接线前得改成与 TS 同形，否则渲染层「重开 tab 回放」会拿到空的历史。
2. **记录里的字段比 TS 少**：`command` / `commandRunning` / `interrupted` / `exitSignal`，
   而且 TS 是「有值才写」（无值不出现 key）。其中 `commandRunning` / 哨兵退出码需要**哨兵解析** ——
   2a 已明确不做（仓库里已经有两份，再写一份必漂）。2c 得先定：是复用 `src/shared/terminal-sentinel.ts`
   的同一套正则，还是让 agent 那条路继续留在 sidecar。
3. **`terminal/read` 是 2b 多加的**。TS 壳侧没有这个通道（`readTerminalOutput` 只给 agent 的
   read 动作内部用）。接线时要确定：它是变成 worker 独有的方法，还是端上也加一个通道 ——
   后者要同步三份白名单。

