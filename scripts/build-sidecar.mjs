/**
 * 把 sidecar 运行时打包成自包含 bundle（T-150 步骤 3）。
 *
 * ## 为什么需要打包，而不是直接跑源码
 *
 * `runtime.mjs` 要 `import` 渠道运行时（`src/host/channels/`，TS 源码）。
 * Node 不能直接跑 TS，也不能解析 `.ts` 里的扩展名省略（`from './channel-types'`）。
 * 所以必须有一步编译。
 *
 * ## 三个 alias 是整件事的关键
 *
 * | 原模块名 | 别名到 | 理由 |
 * |---|---|---|
 * | `electron` | `src/sidecar/electron-shim.mjs` | 全树只 1 处 import，只用两个 API |
 * | `@/main/lib/native-worker` 等 | `src/sidecar/native-worker-shim.mjs` | 10 处调用，形态统一 |
 * | `../window-ipc` | `src/sidecar/window-ipc-shim.mjs` | 原实现要 `BrowserWindow`，sidecar 没有窗口 |
 *
 * **这样做的好处是 `channels/` 目录零改动**，将来从旧实现同步那些文件不会冲突。
 * 如果改成在每个文件里加 `if (isSidecar)` 分支，46 个文件全是冲突点。
 *
 * ## 什么打进 bundle，什么留在外面
 *
 * - **打进**：我们自己的 TS 源码（`channels/`、`lib/`、`shared/`）**和所有纯 JS 第三方包**
 * - **留在外面**：只有真带原生二进制的（`node-pty`）和上游用 `try/catch` 兜住的
 *   可选加速包（`cpu-features` / `bufferutil` / `utf-8-validate`）
 *
 * ## 2026-11-10 修正（T-221）：原来是「第三方全部外置」
 *
 * 旧策略是 `node_modules/` 下的一律标 `external`，产物必须和 `node_modules` 摆一起。
 * 但装机包只带 `runtime.mjs` + `node.exe` —— 装到真机上第一行 import 就
 * `ERR_MODULE_NOT_FOUND`，**渠道 / 终端 / MCP 全废**。开发机测不出来，因为探针 cwd
 * 在仓库根能解析到 `node_modules/`。
 *
 * 现在产品是**真正的单文件**（7.8 MB / 609 模块）+ `node.exe` + `node-pty` 原生载荷。
 * `scripts/build-tauri.mjs` 里有白名单反证兜底：除 `node-pty` 外不许有悬空裸模块。
 *
 * ## 用法
 *
 * ```powershell
 * node scripts/build-sidecar.mjs            # 构建
 * node scripts/build-sidecar.mjs --check    # 只验证能构建，不落盘
 * ```
 */

import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { builtinModules } from 'node:module'

/** Node 内置模块全集（`node:` 前缀的裸名部分也在这里）。 */
const BUILTINS = new Set(builtinModules)

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = path.join(ROOT, 'src', 'sidecar', 'dist')
const OUT_FILE = path.join(OUT_DIR, 'runtime.mjs')

const checkOnly = process.argv.includes('--check')

/**
 * `native-worker` 在源码里被三种相对路径引用（`../lib/`、`../../lib/`、`../../../lib/`），
 * esbuild 的 `alias` 只匹配裸模块名，所以要用插件按「解析结果」拦截。
 */
const nativeWorkerAlias = {
  name: 'native-worker-alias',
  setup(build) {
    build.onResolve({ filter: /(^|\/)lib\/native-worker$/ }, (args) => ({
      path: path.join(ROOT, 'src', 'sidecar', 'native-worker-shim.mjs')
    }))
  }
}

/**
 * `window-ipc` 同样是相对路径引用（`auto-reply.ts` 的 `../window-ipc`），
 * 原始实现要 `BrowserWindow.getAllWindows()` —— sidecar 里没有窗口。
 *
 * 换成本地替身：事件不再 `postMessage` 给窗口，而是 `emitEvent` 推给壳。
 * 与 native-worker 同理，`channels/` 目录零改动。
 *
 * 它的**输入虚线**：只要 `auto-reply.ts` 进了依赖图，这个文件就必须命中。
 * 所以下面有硬检查 —— 没命中说明自动回复链没接上，那是缺陷不是预期状态。
 */
const windowIpcAlias = {
  name: 'window-ipc-alias',
  setup(build) {
    build.onResolve({ filter: /(^|\/)window-ipc$/ }, (args) => ({
      path: path.join(ROOT, 'src', 'sidecar', 'window-ipc-shim.mjs')
    }))
  }
}

/**
 * 哪些裸模块留在 bundle 外面。
 *
 * **2026-11-10 修正（T-221）**：原来是「`node_modules/` 下的全部 external」，
 * 也就是产物必须和 `node_modules` 摆在一起。但装机包 `bundle.resources` 只带
 * `runtime.mjs` + `node.exe` —— 结果装到真机上 sidecar **一行都跑不起来**：
 *
 *   Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@larksuiteoapi/node-sdk'
 *
 * 开发机测不出来，因为探针的 cwd 在仓库根，能解析到 `node_modules/`。
 *
 * 现在的判据只有一条：**能不能被打进单文件**。
 *   - 含原生 `.node` 的（`node-pty`）必须外置，且二进制要单独拷
 *   - 可选原生加速包（`cpu-features` / `bufferutil` / `utf-8-validate`）
 *     由上游 `try { require(...) } catch {}` 兜住，外置即可，缺失只是降速
 *   - 其余纯 JS 全部打包进来
 */
const NATIVE_EXTERNAL = new Set(['node-pty'])
const OPTIONAL_NATIVE_EXTERNAL = new Set([
  'cpu-features',
  'bufferutil',
  'utf-8-validate',
  'pseudoterminal'
])

/**
 * 原生 `.node` 绑定：一律 stub 掉，而不是报“no loader”。
 *
 * **2026-11-19（T-407）**：`npm i @deepseek-ai/cordis` 重装了一遍 `node_modules`，
 * ssh2 的可选原生加速 `lib/protocol/crypto/build/Release/sshcrypto.node` 被重编出来，
 * esbuild 当场拒绝：`No loader is configured for ".node" files`，sidecar 一行也建不出来。
 *
 * 这个绑定本来就可选 —— `crypto.js:22` 是 `let binding;` + `try { binding = require(...) } catch {}`，
 * 丢了只是不解 AES-GCM 硬件加速。因为 `format: 'esm'`，external 会被提成顶层 import，
 * 整个 bundle 加载就挂了；所以改成 stub 一个**模块顶层抛错**的模块，把异常留在
 * 上游自己那个 try/catch 里，与文件不存在的效果一致。
 */
const nativeBindingStub = {
  name: 'native-binding-stub',
  setup(build) {
    build.onResolve({ filter: /\.node$/ }, (args) => ({
      path: args.path,
      namespace: 'native-binding-stub'
    }))
    build.onLoad({ filter: /.*/, namespace: 'native-binding-stub' }, () => ({
      contents: "throw new Error('native .node binding not bundled')",
      loader: 'js'
    }))
  }
}

const externalPlugin = {
  name: 'external-node-modules',
  setup(build) {
    build.onResolve({ filter: /^[^./]/ }, (args) => {
      // 入口本身绝不能被标 external（esbuild 会直接报错）
      if (args.kind === 'entry-point') return null
      if (isExternalBare(args.path)) return { external: true }
      // 其余裸模块（纯 JS 第三方包）打进 bundle —— 装机版没有 node_modules
      return null
    })
  }
}

/** 判断一个裸模块说明符是否必须外置。Node 内置模块用 `builtinModules`，别手写表。 */
export function isExternalBare(spec) {
  if (spec.startsWith('node:')) return true
  if (BUILTINS.has(spec)) return true
  if (NATIVE_EXTERNAL.has(spec)) return true
  if ([...NATIVE_EXTERNAL].some((n) => spec.startsWith(`${n}/`))) return true
  if (OPTIONAL_NATIVE_EXTERNAL.has(spec)) return true
  return false
}

async function main() {
  if (!fs.existsSync(path.join(ROOT, 'src', 'sidecar', 'runtime.mjs'))) {
    console.error('找不到 src/sidecar/runtime.mjs')
    process.exit(2)
  }

  const result = await build({
    entryPoints: [path.join(ROOT, 'src', 'sidecar', 'runtime.mjs')],
    outfile: checkOnly ? undefined : OUT_FILE,
    write: !checkOnly,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    // bundle 成 esm 时，CJS 依赖的 require 需要这个 banner 才能工作
    //
    // `__dirname` / `__filename` 同理：CJS 包（`ssh2` 的 `util/pagent.exe` 路径拼接）
    // 里到处用它们，ESM 作用域下是 ReferenceError。2026-11-10 实测：
    // 打进 `ssh2` 后 sidecar 启动直接崩在
    // `const EXEPATH = resolve2(__dirname, "..", "util/pagent.exe")`。
    banner: {
      js: [
        "import { createRequire as __cr } from 'node:module'",
        "import { fileURLToPath as __fu } from 'node:url'",
        "import { dirname as __dn } from 'node:path'",
        'const require = __cr(import.meta.url)',
        'const __filename = __fu(import.meta.url)',
        'const __dirname = __dn(__filename)'
      ].join('\n')
    },
    plugins: [nativeWorkerAlias, windowIpcAlias, nativeBindingStub, externalPlugin],
    logLevel: 'info',
    metafile: true
  })

  if (checkOnly) {
    console.log('构建可行（--check 模式，未落盘）')
    const outputs = Object.values(result.metafile.outputs)[0]
    console.log(`预估模块数：${Object.keys(result.metafile.inputs).length}`)
    if (outputs) console.log(`预估体积：${(outputs.bytes / 1024).toFixed(1)} KB`)
    return
  }

  const size = fs.statSync(OUT_FILE).size
  const modules = Object.keys(result.metafile.inputs).length
  console.log(`已生成 ${path.relative(ROOT, OUT_FILE)}`)
  console.log(`  ${modules} 个模块，${(size / 1024).toFixed(1)} KB`)

  // T-412：dsh 平台包的解析回落 hook 必须是**独立文件** —— 它跑在 Node 的 loader
  // 线程里，不能是 bundle 的一部分。`dsh-platform.ts` 用 `import.meta.url` 找它，
  // 所以必须和产物同目录同名。
  const loaderSrc = path.join(ROOT, 'src', 'sidecar', 'dsh-loader.mjs')
  const loaderOut = path.join(OUT_DIR, 'dsh-loader.mjs')
  if (fs.existsSync(loaderSrc)) {
    fs.copyFileSync(loaderSrc, loaderOut)
    console.log(`  已拷 dsh-loader.mjs → ${path.relative(ROOT, loaderOut)}`)
  } else {
    console.error('ERROR 找不到 src/sidecar/dsh-loader.mjs —— dsh 插件的平台包将解析不到')
    process.exit(1)
  }

  // T-545 刀 4：`resources/sidecar/` 是 tauri 打包取材的唯一快照，必须和 dist 同一时刻。
  //
  // 此前靠 `build-tauri.mjs` 里一句手工拷贝维持，顺序错位就会静默漏文件：
  // `installer.nsi` 按 conf 里的映射逐条生成 `File` 指令，**文件不存在时默默跳过**，
  // 构建链路全绿、装机后满屏 404。2.0.11 就这么发出去过一版。
  //
  // 单一来源收在这里：build-sidecar 产出什么，resources 就是什么，
  // 不依赖调用者是谁、也不依赖谁先谁后。
  const resDir = path.join(ROOT, 'resources', 'sidecar')
  fs.mkdirSync(resDir, { recursive: true })
  for (const f of ['runtime.mjs', 'dsh-loader.mjs']) {
    const from = path.join(OUT_DIR, f)
    if (!fs.existsSync(from)) {
      console.error(`ERROR ${path.relative(ROOT, from)} 不存在 —— 拒绝产出半套 sidecar`)
      process.exit(1)
    }
    fs.copyFileSync(from, path.join(resDir, f))
  }
  console.log(`  已同步 → ${path.relative(ROOT, resDir)}（runtime.mjs + dsh-loader.mjs）`)

  // 两条显式检查。
  //
  // `native-worker-shim` **必须**命中：它是 10 个调用点的替身，没有它说明
  // `channel-config-store` / `qq/session-store` 这类没被打进来。
  //
  // `window-ipc-shim` **必须**命中：`auto-reply.ts` 是「收到消息 → 交给 agent」
  // 的唯一入口，它 import 的就是 `../window-ipc`。没命中说明自动回复链没接上，
  // 表现是「渠道连着、消息进来了、界面毫无反应」——必须让构建直接报错。
  const inputs = Object.keys(result.metafile.inputs)
  const touched = (needle) => inputs.some((p) => p.includes(needle))

  if (!touched('native-worker-shim')) {
    console.warn('WARN  native-worker-shim 未命中 —— 渠道配置层可能没被打进来')
  }
  if (!touched('window-ipc-shim')) {
    console.error(
      'ERROR window-ipc-shim 未命中 —— 自动回复链没进依赖图。\n' +
        '      检查 runtime.mjs 是否 import 了 channels/auto-reply。'
    )
    process.exit(1)
  }
  // T-170：`host-api.ts` 取代了原来的 `electron-shim.mjs`。它是真实模块（不是 alias），
  // 只要 `plugin-command-handlers` 进图就会被一起打进来。
  if (!touched('host-api')) {
    console.warn(
      'WARN  host-api 未命中（异常）：自动回复链已接入，plugin-command-handlers\n' +
        '      本应随之进入依赖图。命令拦截（/help、/new）会在运行期才报错。'
    )
  }
}

main().catch((error) => {
  console.error('构建失败：', error.message)
  process.exit(1)
})
