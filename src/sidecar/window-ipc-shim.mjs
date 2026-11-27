/**
 * `src/host/window-ipc.ts` 的替身（T-155）。
 *
 * ## 为什么需要它
 *
 * 渠道收到消息后，`auto-reply.ts` 的 `handleChannelAutoReply` 要把事件推给渲染层：
 *
 * ```ts
 * safeSendMessagePackToAllWindows('plugin:incoming-message', event)
 * safeSendMessagePackToAllWindows('plugin:session-task', taskPayload)
 * ```
 *
 * 原实现遍历 `BrowserWindow.getAllWindows()` 调 `webContents.postMessage`。
 * sidecar 里没有窗口，也没有 `webContents` —— 但**这不代表事件该被丢掉**：
 * 事件要变成 `kind:"event"` 帧推给壳，壳再 `emit` 给渲染层。
 *
 * ## 为什么用 alias 而不是改 auto-reply.ts
 *
 * 和 `electron-shim` / `native-worker-shim` 同一个理由：`auto-reply.ts` 属于
 * 旧实现的 `channels/`，改了它以后每次同步都是冲突点。alias 让原文件一行不动。
 *
 * ## 后缀由壳加，这里不加
 *
 * 原实现内部会 `toMessagePackChannel(channel)` 加 `:msgpack` 后缀再编码成字节。
 * 本 shim **只推裸名**，因为壳侧 `channel::emit_channel_event` 已经负责
 * 「查 `MESSAGEPACK_EVENTS` → 加 `:msgpack` → MessagePack 编码 → base64 包成
 * `{__mpBin}`」。两边都加就是 `plugin:incoming-message:msgpack:msgpack`，
 * 渲染层一个都收不到 —— 而且不报错，只是安静地不更新。
 */

import { emitEvent } from './main.mjs'

/**
 * 等价于「推给所有窗口」。
 *
 * 返回值语义与原生一致（原生是 `void`，`safeSendMessagePackToWindow` 才是 boolean）。
 * 这里不吞异常以外的任何东西：编码失败必须留痕，否则表现是
 * 「渠道连着、日志正常、界面永远不更新」。
 */
export function safeSendMessagePackToAllWindows(channel, payload) {
  try {
    emitEvent(channel, payload)
  } catch (error) {
    // 走 stderr：stdout 是帧流，写进去会让帧头错位，之后所有回包都解不出来。
    process.stderr.write(
      `[window-ipc-shim] 推事件失败 ${channel}: ${error?.message ?? error}\n`
    )
  }
}

/**
 * 单窗口版本。
 *
 * sidecar 里只有一个「窗口」概念 —— 就是壳。所以它和「推给所有窗口」等价。
 * 保留这个导出是因为将来旧实现可能有人用它推单窗口事件，缺了会在打包时才炸。
 */
export function safeSendMessagePackToWindow(_win, channel, payload) {
  safeSendMessagePackToAllWindows(channel, payload)
  return true
}

export default { safeSendMessagePackToAllWindows, safeSendMessagePackToWindow }
