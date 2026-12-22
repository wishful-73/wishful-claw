/**
 * `getNativeWorker()` 的 sidecar 版替身（T-150 步骤 3）。
 *
 * ## 它替换什么
 *
 * `src/host/lib/native-worker.ts` 在 Electron 主进程里负责「拉起 worker 子进程 +
 * 命名管道握手 + 请求路由」。渠道运行时（`src/host/channels/`）有 **10 处**
 * 调用它，全部是同一个形态：
 *
 * ```ts
 * await getNativeWorker().request('<method>', params, timeoutMs?)
 * //                                     ^ 第二个参可选，多数调用点不传
 * ```
 *
 * 9 个 import 点：`channels/auto-reply.ts`、`channels/channel-config-store.ts`、
 * `channels/plugin-command-handlers.ts`、`channels/plugin-command-stats.ts`、
 * `channels/providers/qq/session-store.ts`、`db/ssh-dao.ts`、`extensions/host-llm-service.ts`、
 * `ipc/channel-handlers/channel-handler-utils.ts`、`extensions/desktop-pnpm.ts`（动态 import）。
 * T-635 起原版 `native-worker.ts` 已从仓库删除，别名规则仍在 `build-sidecar.mjs` 里
 * （它同时硬校验本文件必须被命中）。
 *
 * ## 为什么不能直接用原版
 *
 * 原版自己 `spawn` worker 并连它的命名管道 —— 那条路被
 * `LocalIpcWorkerServer.cs:62` 的 `maxNumberOfServerInstances: 1` 堵死
 * （壳已经占着唯一连接），而且 `:89` 客户端一断 worker 就退出，
 * sidecar 重启会把 worker 带崩。**所以必须经壳转发。**
 *
 * ## 怎么接
 *
 * 本文件在打包时**别名掉** `src/host/lib/native-worker`（见
 * `scripts/build-sidecar.mjs`）。`channels/` 那 10 个调用点一个字都不用改。
 *
 * `request()` 的实现就是往壳发一帧 `kind:"call"`，壳用
 * `Worker::request` 代转，结果原路回来 —— 协议见 `src/tauri/src/sidecar.rs`。
 *
 * ## 与壳的连接从哪来
 *
 * `main.mjs` 启动后调 `bindBridge(callWorker)` 把发送函数注入进来。
 * 用注入而不是直接 import：`main.mjs` 是本文件的宿主，
 * 反过来 import 会形成环，而且测试时不好替换。
 */

/** 与 worker 请求同名的超时。原版 `DEFAULT_TIMEOUT_MS = 60_000`，这里对齐。 */
const DEFAULT_TIMEOUT_MS = 60_000

/** `main.mjs` 注入的桥函数：发一帧 `call` 并等 `call-result`。 */
let bridgeRequest = null

/**
 * 绑定桥函数。**必须在任何 `request()` 之前调用**，否则所有调用都会失败。
 *
 * 不做「未绑定就排队」：那会让启动期的调试信息变成「卡住了」，
 * 实际只是没人接线。直接抛错更容易定位。
 */
export function bindBridge(request) {
  bridgeRequest = request
}

/**
 * 与 Electron 版 `getNativeWorker()` 同名同形。
 *
 * 返回一个只有 `request` 的对象就够 —— 那 10 个调用点没有用别的成员。
 */
export function getNativeWorker() {
  return {
    async request(method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
      if (!bridgeRequest) {
        throw new Error(
          `sidecar 的 worker 桥未绑定，无法调用 ${method}（main.mjs 应在启动时 bindBridge）`
        )
      }
      return bridgeRequest(method, params, timeoutMs)
    }
  }
}

export default { getNativeWorker, bindBridge }
