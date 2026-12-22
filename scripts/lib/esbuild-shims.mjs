/*
 * 两个「替身模块」的 esbuild 解析规则（T-635 抽出来共用）。
 *
 * 为什么必须共用一处：sidecar 产物（`scripts/build-sidecar.mjs`）与 `tests/` 里那批
 * 裸 esbuild 用例打包的是同一份 `src/host/**`。规则只在一处，删掉 `native-worker.ts`
 * 这种整文件时两条路才会同时知道「它现在由 shim 顶替」。
 *
 * 2026-12-14 的反面教材：`native-worker.ts` 删了之后 `build:sidecar` 照旧绿
 * （alias 在），可 ci:checks 里 6 个用例当场挂 —— 它们自己调 `esbuild`，没有这条规则，
 * 直接在「Could not resolve "../lib/native-worker"」上失败。
 *
 * 三种相对路径（`../lib/`、`../../lib/`、`../../../lib/`）都要拦：esbuild 的 `alias`
 * 只匹配裸模块名，所以按解析结果过滤。
 */

import path from 'node:path'

/** `native-worker` → `src/sidecar/native-worker-shim.mjs`（in-process 版）。 */
export function nativeWorkerAlias(root) {
  return {
    name: 'native-worker-alias',
    setup(build) {
      build.onResolve({ filter: /(^|\/)lib\/native-worker$/ }, () => ({
        path: path.join(root, 'src', 'sidecar', 'native-worker-shim.mjs')
      }))
    }
  }
}

/** `window-ipc` → `src/sidecar/window-ipc-shim.mjs`（事件推给壳，不走 BrowserWindow）。 */
export function windowIpcAlias(root) {
  return {
    name: 'window-ipc-alias',
    setup(build) {
      build.onResolve({ filter: /(^|\/)window-ipc$/ }, () => ({
        path: path.join(root, 'src', 'sidecar', 'window-ipc-shim.mjs')
      }))
    }
  }
}
