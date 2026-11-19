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
 * ## 为什么用 `createRequire` 而不是 `import.meta.resolve`
 *
 * hook 里要「从这里解析一个裸包名」，但 `import.meta.resolve` 在不同 Node 版本上
 * 对第二个参数的支持不一致（20 只收一个）。`createRequire().resolve()` 在所有
 * 版本上都按 node_modules 语义解析，且对这些包的 `exports.default` 条件同样生效。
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

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (!vendorDir || !(DSH_SPEC.test(specifier) || hasInVendor(specifier))) throw error
    let resolved
    try {
      const anchor = join(vendorDir, '..', '__wishful_dsh_resolve.cjs')
      resolved = createRequire(anchor).resolve(specifier)
    } catch {
      // 宿主也没有这个包：抛原始错误，别把「扩展没装」说成「宿主没装」
      throw error
    }
    if (!existsSync(resolved)) throw error
    return { url: pathToFileURL(resolved).href, shortCircuit: true }
  }
}
