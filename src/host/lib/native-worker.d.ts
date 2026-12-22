// T-635 · 2026-12-14
//
// 原 `native-worker.ts`（600 行 Electron 主进程 worker 管理器）已删。理由：
// 打包时该路径被 `scripts/build-sidecar.mjs:65-70` 的 esbuild alias **整段替换**成
// `src/sidecar/native-worker-shim.mjs`；`package.json` 里没有 electron 依赖，仓内也没有
// `src/main`；`src/tauri/src/worker.rs:298-299` 的注释同样记着这件事。它活着只是因为躺在仓库里。
//
// 但 TS 的 typecheck 不走 esbuild 的 alias：9 个 import 点（`channels/auto-reply.ts`、
// `channels/channel-config-store.ts`、`channels/plugin-command-handlers.ts`、
// `channels/plugin-command-stats.ts`、`channels/providers/qq/session-store.ts`、
// `db/ssh-dao.ts`、`extensions/host-llm-service.ts`、`extensions/desktop-pnpm.ts`、
// `ipc/channel-handlers/channel-handler-utils.ts`）仍按 `../lib/native-worker` 解析。
//
// 所以这里只留**替身的形状**，不是旧代码：与 `src/sidecar/native-worker-shim.mjs:62`
// 的 `getNativeWorker()` 逐字对齐（那 9 个调用点只用到 `request`，没有别的成员）。

export interface NativeWorkerHandle {
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
}

export function getNativeWorker(): NativeWorkerHandle
