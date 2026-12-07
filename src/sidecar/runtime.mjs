/**
 * sidecar 运行时入口（T-150 步骤 3）。
 *
 * 与步骤 1 的 `main.mjs` 的区别：
 *
 * - `main.mjs` —— 只有协议骨架，`plugin:start` 只做「登记」不做真连接。
 *   用来验证「壳 ⇄ sidecar ⇄ worker」这条桥是好的。
 * - `runtime.mjs`（本文件）—— 真的把 `ChannelManager` 拉起来：八个渠道工厂、
 *   WebSocket 长连接、消息回流，全都在这条路径上。
 *
 * 两个入口共用同一套帧协议（本文件直接 import `main.mjs` 的编解码与桥），
 * 所以「哪一套在跑」不影响壳侧 —— 壳不知道也无需知道。
 *
 * ## 怎么把 Electron 主进程代码搬进纯 Node
 *
 * 靠 esbuild 的两个 alias（`scripts/build-sidecar.mjs`）：
 *
 * | 原名 | 别名到 | 原因 |
 * |---|---|---|
 * | `electron` | `electron-shim.mjs` | 全树只 1 处 import，只用 `isPackaged` + `getAppPath()` |
 * | `../lib/native-worker` | `native-worker-shim.mjs` | 10 处调用，全部是 `getNativeWorker().request(...)` |
 *
 * **好处是从旧实现同步 `channels/` 时零冲突** —— 那些文件里没有任何 sidecar 专属代码。
 *
 * ## 一条硬约束
 *
 * `channels/` 里的日志走 `console.log`（比如 `channel-manager.ts` 的
 * `[ChannelManager] Stopped channel`）。本文件在启动时把 `console.log`
 * **重定向到 stderr** —— 否则一条业务日志写进 stdout 就会让帧头错位，
 * 之后所有回包都解不出来，且报错发生在很远的地方。
 */

import { startBridge } from './main.mjs'
import { bindBridge } from './native-worker-shim.mjs'

// 顺序有意义：`./runtime/context.mjs` 在导入期把 `console.log` 改道 stderr，
// 必须早于任何会打日志的模块被求值。
import './runtime/context.mjs'
import { autoStartChannels } from './runtime/context.mjs'
import { runtimeHandlers } from './runtime/registrations.mjs'

// ── 启动 ───────────────────────────────────────────────────

try {
  startBridge({
    handlers: runtimeHandlers,
    /**
     * sidecar 要 worker 数据时的出口。
     *
     * 这条链路（sidecar → 壳 → worker）由步骤 1 的探针守着了，
     * 这里只是把它交给 `channels/` 那 10 个调用点用。
     */
    bindWorkerBridge: (request) => bindBridge(request)
  })
} catch (error) {
  // `startBridge` 是同步的 —— 它只挂监听、不发请求，没有 await 点。
  // 别写成 `startBridge({...}).catch(...)`：那会在启动成功后立刻抛
  // 「.catch is not a function」，表现是进程起了又退。
  process.stderr.write(`sidecar 启动失败: ${error?.stack ?? error}\n`)
  process.exit(1)
}

// ── 启动时自动连接已启用的渠道（T-601）────────────────
//
// 必须在 `startBridge()` **之后**：自启要发 `channel/settings-read` 反向请求，
// 桥没挂上时只能报「未绑定」。不 await：自启失败再常见不过（凭据过期、网络不通），
// 它不该拖住 sidecar 启动，更不该把进程带下去 —— 单条失败在 `autoStartChannels`
// 里各自落 stderr。
void autoStartChannels()
