# T-150 步骤 1：sidecar 转发桥（已交付）

> 交付：2026-11-08
> 前置方案：`T-150-sidecar-plan.md`
> 需求本体：`T-150.md`
> 验收探针：`scripts/probes/sidecar-bridge-probe.mjs`

## 一、这一刀解决了什么

**问题**：sidecar（承载飞书/微信渠道运行时的 Node 子进程）需要读写 worker 的
数据（`channel/config-list`、`db/plugin-route-session` 等），但它**不能自己连**
worker 的命名管道。

**为什么不能**（实测，不是推测）——`src/runtime/.../LocalIpcWorkerServer.cs`：

| 位置 | 代码 | 后果 |
|---|---|---|
| `:62` | `maxNumberOfServerInstances: 1` | 壳已经占着唯一的连接，sidecar 连不进去 |
| `:89` | `if (sawTraffic) { return; }` | 就算抢到连接，sidecar 一重启就把 worker 带崩 |

**解决**：sidecar 的 worker 请求**经壳转发**。侧车要数据 → 发给壳 → 壳转给 worker
→ 结果原路返回。

## 二、协议（stdio 帧）

```
帧 = [4 字节大端 u32 长度][MessagePack payload]
```

四条报文，**两个方向的请求各有独立的 kind**：

| 方向 | kind | 用途 |
|---|---|---|
| 壳 → sidecar | `hello` | 握手 |
| sidecar → 壳 | `ready` | 就绪确认 |
| 壳 → sidecar | `invoke` / `invoke-result` | 请侧车干活（`plugin/start` 等） |
| sidecar → 壳 | `call` / `call-result` | **请壳转给 worker** ← 本步骤的核心 |
| sidecar → 壳 | `event` | 主动推事件（收到消息） |

**为什么两个方向不共用 kind**：共用会让「sidecar 问 worker 要数据」的回包被
误认成「壳调 sidecar 的结果」，表现为回包串台、`await` 永不返回。
`sidecar.rs` 里有一条回归测试 `call_and_invoke_kinds_are_distinct` 专门守这个。

**为什么用 stdio 而不是命名管道**：子进程的 stdin/stdout 天生独占、不需要命名协商、
也不会和 worker 那条管道撞名。代价是**sidecar 的日志必须走 stderr** ——
一次 `console.log` 就能让帧头错位，之后所有回包都解不出来，而报错会发生在很远的地方。

## 三、改了什么

| 文件 | 内容 |
|---|---|
| `src/tauri/src/sidecar.rs` | 新增。进程宿主 + 帧编解码 + 双向转发 + 懒启动槽 `Slot` + 8 条单测 |
| `src/sidecar/main.mjs` | 新增。Node 侧进程入口：帧读写、handshake、`invoke` 分发、`call` 回壳 |
| `src/tauri/src/bridge.rs` | `AppState` 加 `sidecar: sidecar::Slot`；三条诊断通道；`diagnostics:memory` 挂 sidecar 状态 |
| `src/tauri/src/channel.rs` | `plugin:status` / `plugin:stop` 改问 sidecar；`plugin:start` 仍如实回失败 |
| `src/tauri/src/main.rs` | `mod sidecar`；退出时 `block_on(shutdown)` 干净断开长连接 |
| `src/tauri/Cargo.toml` | tokio 加 `process` feature |

### 三条诊断通道，职责严格分开

| 通道 | 行为 |
|---|---|
| `sidecar:status` | **只看不动**，绝不因为被看一眼就 fork 进程 |
| `sidecar:start` | 显式拉起 |
| `sidecar:ping` | 拉起后走一遍「壳 → sidecar → 壳 → worker」全链 |

分成三条的原因：合并成「status 顺手启动」会让懒启动名存实亡 ——
界面一刷新状态就常驻一个 Node 进程，白给 40–60 MB。

## 四、验收（探针 10/10 全过）

```
$ node scripts/probes/sidecar-bridge-probe.mjs 9334

PASS  sidecar/status 可读
PASS  diagnostics 之前不常驻 sidecar（懒启动）      running=false pid=0
PASS  已解析到 sidecar 入口
PASS  sidecar:ping 整体成功
PASS  壳 → sidecar 通                              sidecar pid=18388
PASS  sidecar → 壳 → worker 通                     forwarded=worker/ping
PASS  worker 真的应答了（拿到 pid）                 worker pid=22424
PASS  杀掉后状态变 running=false
PASS  崩溃后自动拉起                                旧=18388 新=7608
PASS  重启后 worker 连接仍在（未连带 worker）        worker pid=22424
ALL PASS
```

**最后一项是这条设计的核心守卫**：重启换掉的是 sidecar（18388 → 7608），
worker pid 22424 纹丝不动。如果哪天有人「优化」成让 sidecar 自己连 worker，
这一项会立刻变红。

### 反向验证（红 → 绿，无残留）

把 `dispatch_incoming` 里的 `call` 分支强行改成 `Err("反向验证：桥故意断开")`：

```
FAIL  sidecar:ping 整体成功                4 项失败
FAIL  sidecar → 壳 → worker 通             forwarded=undefined
FAIL  worker 真的应答了（拿到 pid）         worker pid=undefined
FAIL  崩溃后自动拉起                        旧=2268 新=30104
```

注意 **`壳 → sidecar 通` 仍是 PASS** —— 这证明探针能区分
「桥断了」和「sidecar 整个死了」，不是笼统地一起变红。

恢复后刷 mtime 重编译，10/10 重新全绿，`grep 反向验证` 只剩原有注释。

### 回归

| 检查 | 结果 |
|---|---|
| `cargo test` | 280 passed / 0 failed |
| `npm test` | 141/141 |
| `npm run typecheck` | 三配置 0 错 |

## 五、现在还不能干什么

**渠道依然不通。** 这是必须说清楚的：

- `plugin:start` → 如实回 `{ success: false, error: "渠道运行时尚未接入 sidecar（T-150 步骤 3）…" }`
- `plugin:status` → `"stopped"`（sidecar 活着时会去问它，骨架回的就是 stopped）

假装成功会让人在飞书上干等一条永远不来的消息，比报错糟得多。

## 六、下一步（步骤 3）

把真正的 `ChannelManager` 接进 `src/sidecar/main.mjs`：

1. sidecar 里 `import` 渠道工厂（`register-providers.ts` 那条链，8 个工厂已实测全部注册成功）；
2. 给 `src/main/channels/` 那 1 处 `electron` import 加两行适配层
   （只用 `app.isPackaged` + `app.getAppPath()`）；
3. 把 5 处 `getNativeWorker()` 换成 `callWorker()`（就是本文件里那个，已验证可用）；
4. `plugin:start` 从「如实失败」改成 `sidecar.invoke("plugin/start", ...)`。

配套的运行时通道（`exec` / `sessions:*` / `stream:*` / `weixin:login-*` / `feishu:*`）
同样在这个阶段接。

**打包（步骤 4）有一个待确认项**：兄弟机器上装了 Node v24.14.1，
所以 dev 走系统 node 没问题；但打包版要不要随包带 `node.exe`（约 50 MB）
还没定 —— 影响体积，不影响方案。
