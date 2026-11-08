# T-150 渠道 sidecar 实施方案（待拍板）

> 登记：2026-11-08。**方案文档，未动代码**。
> 前置：需求本体见 `T-150.md`（渠道运行时整条链路缺失）。
> 判据脚本：`scripts/probes/sidecar-feasibility.mjs`（exit 0 = 可行）。

## 一、先把可行性坐实了

之前只有「1 处 import electron」这一条证据，太薄。本轮做了可复跑的实测。

### 探针结论

```
node scripts/probes/sidecar-feasibility.mjs
→ factoriesExpected  : 8
  factoriesRegistered: 8
  allRegistered      : true
  verdict: PASS —— channels 可脱离 Electron 运行，sidecar 方案可行
```

八个内置渠道工厂**全部注册成功**：

| 工厂名 | 注册 |
|---|:--:|
| `feishu-bot` | ✅ |
| `dingtalk-bot` | ✅ |
| `telegram-bot` | ✅ |
| `discord-bot` | ✅ |
| `whatsapp-bot` | ✅ |
| `wecom-bot` | ✅ |
| `weixin-official` | ✅ |
| `qq-bot` | ✅ |

**踩过的坑**：我第一版探针把微信写成 `weixin-bot`，报「未注册」，差点误判成缺陷。
真实字面量是 `weixin-official`。**工厂名必须从 `register-providers.ts` 读，不能猜。**

### 真实依赖图谱

| 依赖 | 性质 | sidecar 怎么办 |
|---|---|---|
| `electron`（1 处） | `app.isPackaged` + `app.getAppPath()` | 两行适配层 |
| `../lib/native-worker`（5 处） | **真正的坑**，见下 | 需自己实现 worker 客户端 |
| `ws` / `dingtalk-stream` / `@larksuiteoapi/node-sdk` | 第三方包，已安装已声明 | 直接复用 |
| `https` / `http` / `crypto` / `fs` / `os` / `path` | Node 内置 | 无需处理 |

### `native-worker` 这条依赖比想象中深

我原先以为「1 处 import electron 就够干净了」。实测发现 5 个文件依赖 `getNativeWorker()`：

```
auto-reply.ts:2                 channel-config-store.ts:8
plugin-command-handlers.ts:10   plugin-command-stats.ts:6
providers/qq/session-store.ts:8
```

而 `native-worker.ts` 自己又链到 `electron` / `window-ipc` / `settings-store` / `data-dir`。

语义是「往 worker 命名管道写一帧 MessagePack、等 id 匹配的回包」：

```ts
await getNativeWorker().request('channel/config-list', {})
await getNativeWorker().request('channel/config-write', plugins)
await getNativeWorker().request('db/plugin-route-session', {...})
await getNativeWorker().request('db/messages-usage-stats', {...})
```

### ⚠️ 但是：sidecar **不能直接连 worker 管道**

我按计划写了 `src/sidecar/worker-client.ts`（协议层 80 行），端到端实测 **ETIMEDOUT**。
查 `LocalIpcWorkerServer.cs` 找到两条硬约束：

```csharp
// LocalIpcWorkerServer.cs:59-64
await using var pipe = new NamedPipeServerStream(
    pipeName,
    PipeDirection.InOut,
    maxNumberOfServerInstances: 1,     // ← 只允许一个连接
    PipeTransmissionMode.Byte,
    PipeOptions.Asynchronous);
```

```csharp
// LocalIpcWorkerServer.cs:89-93
if (sawTraffic)
{
    WorkerLog.Info("client disconnected transport=named-pipe; exiting so the supervisor owns respawn");
    return;                            // ← 客户端一断，worker 就退出
}
```

| 约束 | 后果 |
|---|---|
| `maxNumberOfServerInstances: 1` | 壳已经占着这一个连接，sidecar 连不进去 |
| 客户端断线 ⇒ worker 退出 | 就算抢到连接，sidecar 一重启会把 worker 带崩 |

**结论：sidecar 的 worker 调用必须经壳转发**，不能自建连接。

好消息是这条路本来就通 —— 已实测：

```
window.api.invoke('worker:request', { method:'worker/ping', params:{} })
  → { ok: true, pid: 6016 }

window.api.invoke('worker:request', { method:'channel/config-list', params:{} })
  → [ { builtin:true, id:"XxGKpbVcqr", enabled:false,
        config:{ baseUrl:"https://ilinkai.weixin.qq.com", ... } }, ... ]

window.api.invoke('worker:request', { method:'no/such-method', params:{} })
  → { error: "Unsupported method: no/such-method" }     ← 业务错误按数据回，不抛异常
```

`channel/config-list` 能拿到真实渠道配置（含微信那条），说明转发层与 worker
配置层都是通的 —— 缺的只有**运行时**（谁去维持长连接）。

sidecar 只需通过 Tauri 壳的 IPC 转一次。代价是多一跳，但每跳都是本机管道，
延迟可忽略。

`src/sidecar/worker-client.ts` 因此改定位为「**直连模式的协议验证件**」，
保留在仓库里证明协议理解正确，生产路径不用它。

## 二、三个待拍板项，给出推荐

### 决策 1：进程模型 —— **推荐「懒启动 + 空闲退出」**

| 方案 | 冷启内存 | 复杂度 | 推荐 |
|---|---:|---|---|
| 常驻 | +40–60 MB（Node 基线） | 低 | |
| **懒启动** | 0，配了渠道才起 | 中（约 30 行） | ✅ |
| 随壳启动 | +40–60 MB | 低 | |

**理由**：兄弟的痛点是内存。常驻 Node 进程 40–60 MB 是白给的开销，
而渠道是「配了才用」的功能。懒启动的触发点很明确：`channel/config-list`
返回非空、或用户点「启动渠道」时拉起。

空闲退出跟已有机制对齐：T-040 的会话淘汰就是「2 小时闲置 + 上限 8 条」，
同一套思路，不引入新概念。

### 决策 2：打包形态 —— **推荐「单文件 + 外置 node_modules」**

| 方案 | 体积 | 风险 | 推荐 |
|---|---:|---|---|
| 单文件（esbuild bundle） | ~2 MB | 三个 SDK 打包可能有动态 require | |
| **单文件 + 外置依赖** | ~2 MB + node_modules | 低 | ✅ |
| 带完整 Node runtime | +50 MB | 无 | |

**理由**：`@larksuiteoapi/node-sdk`、`ws`、`dingtalk-stream` 都在
`node_modules` 里，Electron 版打包时本来就要带。sidecar 复用同一份即可，
不必再塞一个 Node 运行时（Tauri 壳不依赖 Node，但 sidecar 是独立进程，
用系统 Node 或随包带一个精简 node.exe 都行）。

**待确认**：兄弟机器上有没有装 Node？如果没有，得随包带 `node.exe`（约 50 MB）。
这条影响打包体积但不影响方案。

### 决策 3：崩溃策略 —— **推荐「重启 + 消息不补发」**

| 方案 | 复杂度 | 推荐 |
|---|---|---|
| 不重启，报错给用户 | 低 | |
| **重启 + 不补发** | 中 | ✅ |
| 重启 + 离线消息队列 | 高 | |

**理由**：渠道消息本来就是「实时聊天」，断线期间的消息各平台自己会重投
（飞书/微信都是），本地再存一份队列等于重复实现平台能力，而且容易重复回复。
重启后接着收就行。

上限：**3 次/5 分钟**，超了停手并记日志，避免崩溃循环刷屏。

## 三、工作量拆解

> **2026-11-08 更新**：T-153 已把**配置层 7 条**通道在 Rust 壳里做完
> （`plugin:list` / `add` / `update` / `remove` / `settings-get` / `settings-set` /
> `list-providers`），实测读路径全通、写路径落库正常。
>
> 这对 sidecar 的影响是**范围收窄**：sidecar 只需要管运行时层
> （`start` / `stop` / 真实 `status` / `exec` / `sessions:*` / `stream:*` /
> `weixin:login-*` / `feishu:*`），**不再需要搬运配置 CRUD**。
> 步骤 3 的 "与 Tauri 壳的 IPC 桥" 因此少了约 1/3 的通道面。
>
> 反过来看，T-153 也验证了一条重要事实：**壳直连 worker 拿到的配置数据
> 与 Electron 侧逐字节等价**（`readChannelPlugins()` 内部本来就是
> `channel/config-list`）。sidecar 若也要读配置，同样可以直接走壳的
> `worker:request` 转发，不必自建存储。

| 步骤 | 内容 | 估 | 状态 |
|---|---|---|---:|---|
| 0 | ~~worker 客户端（直连）~~ **已证不可行**，见上 | ~~0.5 天~~ | ❌ 作废 |
| 1 | sidecar ↔ 壳 的 worker 转发桥（走 `worker:request`） | 1 天 | ✅ **已交付**（`T-150-step1-bridge.md`） |
| 2 | Electron 适配层（两行）+ 懒启动/退出 | 0.5 天 | 🟡 懒启动槽已就绪（`sidecar::Slot`），适配层随步骤 3 做 |
| 3 | sidecar 进程入口 + 与 Tauri 壳的 IPC 桥（`plugin:start/stop/exec` 等运行时通道） | 1 天（原 1.5，配置层已由 T-153 消化） | ⬜ 进行中：入口骨架已成，`ChannelManager` 未接 |
| 4 | 打包集成（`tauri.conf.json` resources + 构建脚本） | 1 天 | ⬜ |
| 5 | 真机验收（飞书扫码 → 收消息 → 回复；微信同） | 1 天 | ⬜ |
| | **合计** | **~4.5 天** | 剩余 ~3 天 |

比初版估算多 0.5 天：直连方案作废，多了一层转发桥。

> **2026-11-08 步骤 1 交付**：转发桥实机跑通，`scripts/probes/sidecar-bridge-probe.mjs`
> 10 项全过、反向验证红→绿无残留。当前 sidecar 只有骨架方法
> （`sidecar/ping` / `worker-echo` / `plugin:start|stop|status` 的登记实现），
> `plugin:start` 仍如实回失败 —— 渠道**还没通**。

## 四、验收判据（缺一不可）

1. 飞书：扫码安装 → 配置生效 → 手机发消息 → agent 回复到手机；
2. 微信：扫码登录 → 同上；
3. 壳重启后 sidecar 不需要手动拉起；
4. 杀掉 sidecar 进程 → 5 分钟内自动恢复；
5. 空闲 2 小时 → sidecar 退出，内存回落到基线；
6. 打包版（非 dev）全流程可用。

## 五、现在就能开工的部分

决策 1/2/3 都有明确推荐且风险可控。但要**先修掉转发桥**（步骤 1）——
直连被 `maxNumberOfServerInstances: 1` 堵死了，这是所有后续工作的前提。

步骤 1–2 不管最终选哪个进程模型/打包形态都用得上，不会白做。
步骤 3 之后才跟进程模型强耦合。
