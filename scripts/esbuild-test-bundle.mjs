/*
 * 把 `tests/<用例>/program.ts` 打成 `tests/<用例>/out/program.cjs`（T-635）。
 *
 * 存在的理由：`package.json` 里那批 `test:*` 直接调 `esbuild`，没有 sidecar 产物那条
 * 路上的两个替身规则（`native-worker` / `window-ipc`）。一旦源码里某个整文件被删、
 * 改由 shim 顶替，`build:sidecar` 照旧绿，这批用例却在「Could not resolve」上集体挂掉
 * —— 2026-12-14 删 `src/host/lib/native-worker.ts` 就一次性挂了 6 个。
 *
 * 用法（与原来那条 esbuild 命令参数一一对应，输出路径由入口推导）：
 *
 * ```powershell
 * node scripts/esbuild-test-bundle.mjs tests/host-service-contract/program.ts
 * ```
 */

import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'
import { nativeWorkerAlias, windowIpcAlias } from './lib/esbuild-shims.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const entry = process.argv[2]
if (!entry) {
  console.error('用法：node scripts/esbuild-test-bundle.mjs <tests/xxx/program.ts>')
  process.exit(2)
}

const entryPath = path.resolve(ROOT, entry)
const outfile = path.join(path.dirname(entryPath), 'out', 'program.cjs')

await build({
  entryPoints: [entryPath],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile,
  // 与 package.json 里那批脚本同口径：只报错，不刷进度条。
  logLevel: 'error',
  plugins: [nativeWorkerAlias(ROOT), windowIpcAlias(ROOT)]
})
