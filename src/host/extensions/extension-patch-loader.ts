/**
 * T-475 刀 2：把 `cordis.patch.yml` 的行表**真装起来**。
 *
 * ## 为什么单独一处
 *
 * `extension-js-runtime.ts` 已到 500 行门禁边上，而「读行表 → 逐行 resolve → 装载 → 记账」
 * 是一整块无状态逻辑（依赖全部从参数来），搬出来既能看全，也不会和主循环的
 * `waitingFor` / `loadedModules` 搅在一起。
 *
 * ## 三条硬规矩
 *
 * 1. **第一行就是主包自己**（壁纸引擎的 patch 首行 `id: wallpaper-engine`）—— 已经由
 *    `pluginEntries` 装过，再装一遍就是同一插件两个 fiber，路由会重复注册。跳过并标 `bundled`。
 * 2. **行级失败不牵连主行**：一行炸了只记 `failed:<原因>`，主行的工具与路由照旧可用。
 *    但**必须可见** —— 上游 §4.1 I5 的原话是「宿主对行级失败是静默的」，那是我们要修的病。
 * 3. **主行还没就绪就不装附加行**：子包普遍 `inject` 主行 provide 的服务（壁纸引擎的
 *    `media-bridge` 要 `wallpaperEngineHost`），主行停在 pending 时装了也是假绿。
 */

import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

import { pickPluginModule, type ContextLike, type FiberLike } from './extension-cordis-loader'
import { resolveModule } from './extension-manifest-loader'
import { readPatchRows, type PatchRowLoadState } from './extension-patch-rows'
import { pendingServices } from './extension-runtime-status'

export interface LoadPatchRowsOptions {
  /** 扩展目录（`<dataDir>/extensions/<id>`）。 */
  extDir: string
  manifest: Record<string, unknown>
  extensionId: string
  ctx: ContextLike
  /** 宿主这次提供了哪些服务（与主循环同一份数组）。 */
  provided: string[]
  /** 主循环已经 import 过的包名 —— 同一包不装第二次。 */
  loadedModules: Set<string>
  /** 行 fiber 往这里 push，由 `releaseRuntime` 统一逆序放掉。 */
  fibers: FiberLike[]
  /** 主行是否有 pending 服务（`waitingFor` 非空）。 */
  mainWaiting: boolean
}

/**
 * 装载全部附加行，返回逐行状态。
 *
 * 不抛错：任何一行失败都进返回值。调用方写进 `RuntimeState.rows` 并打日志。
 */
export async function loadPatchRows(options: LoadPatchRowsOptions): Promise<PatchRowLoadState[]> {
  const { extDir, manifest, extensionId, ctx, provided, loadedModules, fibers, mainWaiting } = options

  const patch = readPatchRows(extDir, manifest)
  // 读到了但没应用的语句：逐条出声。尤其 `!!js` 的 update —— 静默吞掉等于假装它生效了。
  for (const skip of patch.skipped) {
    process.stderr.write(
      `[extension] ${extensionId} patch 第 ${skip.line} 行未应用：${skip.reason}（${skip.text}）\n`
    )
  }
  if (patch.file === null || patch.rows.length === 0) return []

  const mainId = typeof manifest.id === 'string' && manifest.id ? manifest.id : extensionId
  const states: PatchRowLoadState[] = []

  /**
   * 主行实际落到的文件。
   *
   * 壁纸引擎的首行是 `id: wallpaper-engine` / `name: 'dsh-plugin-wallpaper-engine'` ——
   * 行 id 与清单 id（`dsh-plugin-wallpaper-engine`）**不同名**，而 `loadedModules` 里存的是
   * 清单里的 entry 路径（`./node_modules/…/lib/index.js`）而不是包名。两边都比不上时
   * 会把它当成新行再装一遍，于是同一插件 provide 两次 `wallpaperEngineHost`，cordis 报
   * `service "…" has been registered at <root>`（首次真机跑出来的）。
   *
   * 所以判据落到「resolve 后的真路径」：同一文件 = 同一行，与写法无关。
   */
  const canonical = (path: string): string => {
    try {
      return realpathSync.native(path)
    } catch {
      return path
    }
  }
  let mainEntryPath: string | null = null
  try {
    if (typeof manifest.entry === 'string' && manifest.entry) {
      mainEntryPath = canonical(resolveModule(extDir, manifest.entry))
    }
  } catch {
    // 主行 entry 解不出来 —— 上面主循环已经会报错，这里不入账。
  }

  for (const row of patch.rows) {
    // 规矩 1：首行是主包自己 —— 行 id、包名、resolve 后的真路径三种写法任一对上都算。
    let rowPath: string | null = null
    try {
      rowPath = canonical(resolveModule(extDir, row.name))
    } catch {
      // 解不出来时留着 null，下面真装的时候会给出准确报错。
    }
    if (row.id === mainId || loadedModules.has(row.name) || (rowPath !== null && rowPath === mainEntryPath)) {
      states.push({ id: row.id, name: row.name, status: 'bundled' })
      continue
    }
    // 上游语义：行自带开关，disabled 的行默认不起（用户在插件页自己开）。
    if (row.disabled) {
      states.push({ id: row.id, name: row.name, status: 'disabled' })
      continue
    }
    // 规矩 3：主行还没就绪，装了也是假绿 —— 记账为 waiting，把原因写清楚。
    if (mainWaiting) {
      states.push({ id: row.id, name: row.name, status: 'waiting', waitingFor: ['主行未就绪'] })
      process.stderr.write(`[extension] ${extensionId} 行 ${row.id} 暂不启动：主行还在等依赖\n`)
      continue
    }

    loadedModules.add(row.name)
    try {
      const modulePath = rowPath ?? resolveModule(extDir, row.name)
      const mod: unknown = await import(pathToFileURL(modulePath).href)
      const fiber = await ctx.plugin(pickPluginModule(mod), {})
      if (fiber && typeof fiber.dispose === 'function') fibers.push(fiber)

      const missing = pendingServices(fiber, provided)
      if (missing.length > 0) {
        states.push({ id: row.id, name: row.name, status: 'waiting', waitingFor: missing })
        process.stderr.write(
          `[extension] ${extensionId} 行 ${row.id} 等待服务：${missing.join(', ')}（${row.name}）\n`
        )
      } else {
        states.push({ id: row.id, name: row.name, status: 'started' })
        process.stderr.write(`[extension] ${extensionId} 行 ${row.id} 已启动（${row.name}）\n`)
      }
    } catch (error) {
      // 规矩 2：行级失败只记账，不把整个扩展判死。
      const message = error instanceof Error ? error.message : String(error)
      states.push({ id: row.id, name: row.name, status: 'failed', error: message })
      process.stderr.write(`[extension] ${extensionId} 行 ${row.id} 启动失败：${message}\n`)
    }
  }

  return states
}
