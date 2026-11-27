/**
 * T-412 刀 2：dsh 平台包的解析回落（ESM resolve hook）。
 *
 * 由 `src/host/extensions/dsh-platform.ts` 的 `ensureDshResolverRegistered()` 用
 * `module.register()` 挂上。**必须是独立文件**：hook 跑在 Node 的 loader 线程里，
 * 不能是 sidecar bundle 的一部分（`build-sidecar.mjs` 会把它原样拷到 `dist/`）。
 *
 * ## 规则
 *
 * 1. 先走默认解析 —— 扩展目录里自己装的永远优先，宿主不抢；
 * 2. 默认失败且宿主 vendor 里**有**这个包 → 到 vendor 解析；
 * 3. 还失败 → 把**原始错误**抛出去（不是我们这条），并附一句 vendor 目录在哪。
 *
 * 第 2 条不限 `@deepseek-ai/*`：dsh 插件把树里的包（`zod`、`schemastery`）当普通依赖用，
 * 宿主有就不该拦 —— 实测 `client-resume-button` 就卡在 `Cannot find package 'zod'`。
 * 只看「vendor 顶层有没有这个目录」，不看名字，免得维护一份永远在漂移的白名单。
 *
 * ## 为什么回落要「换 parentURL 再 nextResolve」
 *
 * T-503：`createRequire().resolve()` 走的是 **CJS 条件**（`require` / `node` / `default`）。
 * 新一代 dsh 插件的依赖普遍是纯 ESM 包，`exports` 里**只写 `import` 条件** ——
 * `@earendil-works/pi-ai@1.5.2` 的 `exports["."]` 只有 `types` + `import`，没有 `require`，
 * 于是 `createRequire().resolve('@earendil-works/pi-ai')` 抛
 * `ERR_PACKAGE_PATH_NOT_EXPORTED: No "exports" main defined`，插件 host 半直接装不上
 * （qoder 就是这么炸的）。而 `import.meta.resolve` 的第二参数在 eval / 部分版本上会被
 * 忽略，也不能拿来当回落。
 *
 * 唯一与 Node 自身判定完全一致的写法：**把 `parentURL` 换成 vendor 里的锚点，再调一次
 * `nextResolve`** —— 解析起点变成 `<dsh-host>/`，条件表、`exports` 子路径全走 Node 原生那套，
 * 我们不做任何猜测。纯 CJS 包仍留 `createRequire` 兜一层（老插件有）。
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let vendorDir = ''

/** `module.register(url, { data })` 的 data 从这里进来（Node 20.6+）。 */
export function initialize(data) {
  if (data && typeof data.vendor === 'string') vendorDir = data.vendor
}

const DSH_SPEC = /^(@deepseek-ai\/|dsh-)/

/** vendor 顶层是否有这个包（`@scope/name` 也算一层目录）。 */
function hasInVendor(specifier) {
  if (!vendorDir) return false
  if (specifier.includes(':')) return false
  const bare = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
  return existsSync(join(vendorDir, ...bare.split('/'), 'package.json'))
}

/** vendor 根（`<dsh-host>/`）里的解析锚点：ESM 用 `.mjs`，CJS 兜底用 `.cjs`。 */
function vendorAnchor(ext) {
  return pathToFileURL(join(vendorDir, '..', `__wishful_dsh_resolve${ext}`)).href
}

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (!vendorDir || !(DSH_SPEC.test(specifier) || hasInVendor(specifier))) throw error

    // 1. 标准 ESM 解析：`exports` 的 `import` 条件只有这条路能命中。
    try {
      return await nextResolve(specifier, { ...context, parentURL: vendorAnchor('.mjs') })
    } catch {
      // 落到下面那档：纯 CJS 的老包
    }

    let resolved
    try {
      resolved = createRequire(vendorAnchor('.cjs')).resolve(specifier)
    } catch {
      // 宿主也没有这个包：抛原始错误，别把「扩展没装」说成「宿主没装」
      throw error
    }
    if (!existsSync(resolved)) throw error
    return { url: pathToFileURL(resolved).href, shortCircuit: true }
  }
}
