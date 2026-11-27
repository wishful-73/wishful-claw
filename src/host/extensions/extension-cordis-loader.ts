/**
 * T-413 刀 1：Cordis 容器「取哪一份」的裁决处。
 *
 * 从 `extension-js-runtime.ts` 拆出来，两个理由：
 * 1. 那个文件已 526 行，过了 500 行门禁 —— 这是能干净搬走的一块（无状态、无闭包）；
 * 2. 「用谁的 cordis」是一条**契约**，不是装配细节，值得独立一处看全（同
 *    `extension-service-stubs.ts` 收服务名单的理由）。
 *
 * ## 为什么必须单实例
 *
 * dsh 的服务注入走 `ctx.tools` 这种属性查找 + `Service.tracker` 协议。宿主 bundle 内联
 * 一份 cordis、插件 `import '@deepseek-ai/cordis'` 又被 T-412 的 hook 回落到 vendor 那份时，
 * **同版本号、两个模块实例、两套 `Service` 基类与符号** —— 服务明明注册了，插件 `inject`
 * 却永远等不到，且只在运行时才暴露（T-413 §二）。
 *
 * 所以顺序是：扩展自带 → **宿主 vendor** → bundle 内联。vendor 排在 bundle 前面不是
 * 偏好问题：只要 vendor 在，插件 import 到的就是它，ctx 必须用同一份才谈得上「同一个类」。
 */

import { pathToFileURL } from 'node:url'
import * as hostCordis from '@deepseek-ai/cordis'
import { resolveVendorModule } from './dsh-platform'

const CORDIS_PACKAGE = '@deepseek-ai/cordis'

/** Cordis 的 fiber 只需要「能关」；state / inject 用于 T-368 的 pending 识别。 */
export interface FiberLike {
  dispose: () => Promise<void> | void
  /** 0 = pending（inject 缺服务，等不到就不动），2 = 已生效（实测值）。 */
  state?: number
  inject?: unknown
}

/** 我们只用到 Context 的这两个面，其余一概不碰。 */
export interface ContextLike {
  provide: (name: string, value: unknown) => void
  plugin: (mod: unknown, config?: unknown) => Promise<FiberLike>
}

/** 扩展目录里解析模块（`resolveModule` 的同签名子集，便于单测注入）。 */
export type ResolveFromDir = (dir: string, specifier: string) => string

/**
 * 取 Cordis 的 `Context` 类：扩展自己的 → 宿主 vendor 的 → bundle 内那份。
 *
 * T-297 的裁定是「谁的插件谁装 cordis」—— 那对手写扩展成立，对**从市场装的 dsh 插件
 * 不成立**：它根本不认识我们，凭什么替它装宿主运行时？实测 `dsh-composer-ease` 就这样，
 * 目录里没有 `@deepseek-ai/cordis`，于是所有路由一条都起不来（T-407 §一）。
 */
export async function loadContextClass(
  dir: string,
  resolveFromDir: ResolveFromDir
): Promise<new () => ContextLike> {
  const candidates: string[] = []
  try {
    candidates.push(resolveFromDir(dir, CORDIS_PACKAGE))
  } catch {
    // 扩展没装：正常路径，看下一档。
  }
  const vendorEntry = resolveVendorModule(CORDIS_PACKAGE)
  if (vendorEntry) candidates.push(vendorEntry)

  for (const entry of candidates) {
    try {
      const mod = await import(pathToFileURL(entry).href)
      const Context = (mod as { Context?: unknown }).Context
      if (typeof Context === 'function') {
        // 判据可读：vendor = 与插件 `import '@deepseek-ai/cordis'` 同一模块实例。
        process.stderr.write(
          `[extension] cordis 来源：${entry === vendorEntry ? '宿主 vendor' : '扩展自带'}（${entry}）\n`
        )
        return Context as new () => ContextLike
      }
    } catch {
      // 这份坏了就换下一份
    }
  }

  process.stderr.write('[extension] cordis 来源：bundle 内联（vendor 不可用）\n')
  const Context = (hostCordis as { Context?: unknown }).Context
  if (typeof Context !== 'function') {
    throw new Error(`${CORDIS_PACKAGE} 没有导出 Context`)
  }
  return Context as new () => ContextLike
}

/**
 * ESM namespace → cordis 真能吃的插件。
 *
 * `import()` 回来的是 **namespace 对象**（`{ default, Config, ClientXxxService, …命名导出 }`），
 * 而 `ctx.plugin()` 只认「函数」或「带 apply 的对象」。dsh 插件的写法是
 * `export default class Xxx extends Service`（`client-resume-button` 就是这样），
 * 真正要的插件在 `default` 上；直接塞 namespace 就是
 * `invalid plugin, expect function or object with an "apply" method, received object` ——
 * 看着像插件有错，其实是我们的调用面错。
 *
 * 只搬 `default`，不搬 `Config`：`Config` 是给 cordis 从插件对象自己取的，
 * 包在函数上的 Config 由 `default` 自己带着（Service 类的 static）。
 */
export function pickPluginModule(mod: unknown): unknown {
  if (typeof mod === 'function') return mod
  if (!mod || typeof mod !== 'object') return mod

  const record = mod as Record<string, unknown>
  if (typeof record.apply === 'function') return mod

  const fallback = record.default
  if (typeof fallback === 'function') return fallback
  if (
    fallback &&
    typeof fallback === 'object' &&
    typeof (fallback as { apply?: unknown }).apply === 'function'
  ) {
    return fallback
  }

  // 非的东西回去，让 cordis 报它自己的错 —— 我们不替它掩盖。
  return mod
}
