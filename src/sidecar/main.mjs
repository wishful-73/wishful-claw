/**
 * sidecar 进程入口（T-150 步骤 1 + 步骤 3 骨架）。
 *
 * ## 它是什么
 *
 * 壳 fork 出来的 Node 子进程，承载**渠道运行时**（飞书/微信/钉钉的长连接）。
 * 现在这一步只落地协议层 + 最小 dispatch 骨架；真正的 `ChannelManager`
 * 接线属于步骤 3，但桥必须先跑通，否则后面都是在猜。
 *
 * ## 通信协议（与 `src/tauri/src/sidecar.rs` 严格对应）
 *
 * ```
 * 帧 = [4 字节大端 u32 长度][MessagePack payload]
 *
 * 握手   壳 → 我    { kind: "hello", token }
 *        我 → 壳    { kind: "ready", pid }
 *
 * 壳请我干活
 *        壳 → 我    { kind: "invoke", id, method, params }
 *        我 → 壳    { kind: "invoke-result", id, ok, result | error }
 *
 * 我请壳转给 worker
 *        我 → 壳    { kind: "call", id, method, params }
 *        壳 → 我    { kind: "call-result", id, ok, result | error }
 *
 * 我主动推事件
 *        我 → 壳    { kind: "event", name, payload }
 * ```
 *
 * ## 三条硬约束（搞错任何一条都会让桥看起来「卡住」）
 *
 * 1. **stdout 只能写帧**。任何日志都必须走 stderr —— 一次 `console.log`
 *    就能让帧头错位，之后所有回包都解不出来，且报错发生在很远的地方。
 *    本文件里所有诊断都用 `log()`，它写 stderr。
 * 2. **两个方向的请求 id 空间独立**。我发给壳的 `call` 用 `callSeq`，
 *    壳发给我的 `invoke` 用它自己的 id —— 各存各的 pending 表。
 * 3. **读循环不能 await 长任务**。收到 invoke 立刻 spawn 处理并 continue，
 *    否则一个慢请求（扫码登录要等人）会把后面所有帧堵死。
 *
 * ## 退出语义
 *
 * stdin 关闭（壳退出）⇒ 自己退出。不试图重连 —— 重连由壳负责，
 * 双头重连必然打架（壳重启一个新进程，旧的还在抢同一个渠道账号）。
 */

// 实现已拆到 `codec.mjs`（纯编解码）与 `bridge.mjs`（帧读循环 + startBridge），
// 本文件只做转出 —— `skeleton.mjs` / `runtime.mjs` / `window-ipc-shim.mjs`
// 的 import 路径保持不变。

export {
  encode,
  decode,
  emitEvent,
  callWorker,
  startBridge,
  FRAME_HEADER_BYTES,
  MAX_FRAME_BYTES
} from './bridge.mjs'
