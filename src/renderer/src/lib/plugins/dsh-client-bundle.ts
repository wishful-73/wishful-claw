/**
 * T-390 刀 2 的另一半：把 dsh 的 ui 插件产物**跑起来**，取出它的 `{ inject, apply }`。
 *
 * ## 真实产物长什么样（`client-resume-button@0.1.9` 的 `lib/client.js`，实测）
 *
 * ```js
 * window.__ModuleLoader__.load({
 *   id: 'client-resume-button',
 *   factory: (require) => {
 *     var react = require('react')
 *     var primitives = require('@deepseek-ai/dsh-client-ui-primitives')
 *     …
 *     exports.inject = ['remote']
 *     exports.apply = async (ctx) => { … return dispose }
 *     return module.exports
 *   }
 * })
 * ```
 *
 * 两个结论：
 * 1. 脚本本身**什么也不做**，只是注册一个工厂 —— 所以「执行源码」是安全的低风险动作；
 * 2. 导出的形状与我们已经有的 `client-host` 契约**逐字一致**（`inject` + `apply`），
 *    于是不需要第二套装载器：求值这一端换掉，后面 guard / 座位 / 主题 / 样式回收全复用。
 *
 * ## 为什么按「新增的 id」而不是按期望 id 取导出
 *
 * 产物里的 `id` 是**包自己的名字**（`client-resume-button`），我们的扩展 id 是安装时
 * 从 spec 推的。绝大多数情况两者相同，但对不上时如果按期望 id 取，得到的是 `undefined`，
 * 报出来就是「插件什么都没注册」—— 而实际上它注册得好好的，只是名字不同。
 * 所以：执行前后对比注册表，取新增项；期望 id 只在「一个都没新增」时用来组织报错信息。
 */

import type { ModuleLoaderHost } from './dsh-module-loader'
import type { PlatformModuleTable } from './dsh-platform-modules'
import { createDshHostFetch } from './dsh-host-routes'

/** 插件导出的形状 —— 与 `client-host` 认的契约一致。 */
export interface DshPluginExports {
  inject?: string[]
  apply: (ctx: unknown) => unknown
}

/**
 * 扩展 id 与模块注册 id 是不是同一个插件（T-394 刀 G）。
 *
 * npm 装来的插件，产物里的 `id` 是**包自己的名字**，常常带 scope：
 * `@linxin666/dsh-client-ui-session-id`；而我们的扩展 id 是安装时从包名推的
 * `linxin666-dsh-client-ui-session-id`（scope 的 `/` 变 `-`）。
 *
 * 按字面比会得到「两个不相干的字符串」，于是第二次求值时 `added` 为空、
 * `before.has(pluginId)` 也为假 —— 报「插件脚本跑完了但没有注册任何模块」，
 * 而实际上它注册得好好的。真机上这条会让插件一重载就进失败表、再也不激活。
 */
export function samePluginIdentity(registeredId: string, extensionId: string): boolean {
  if (registeredId === extensionId) return true
  const flatten = (value: string): string => value.replace(/^@/, '').replace(/\//g, '-')
  return flatten(registeredId) === flatten(extensionId)
}

export type BundleEvaluation =
  | { ok: true; pluginId: string; registeredId: string; exports: DshPluginExports; dispose: () => void }
  | { ok: false; pluginId: string; reason: string }

export interface EvaluateBundleInput {
  /** 我们这边的扩展 id（报错与账本用）。 */
  pluginId: string
  /** `exports['./client']` 指向的那份源码。 */
  source: string
  host: ModuleLoaderHost
  platform: PlatformModuleTable
  /** 脚本执行时的全局对象。默认 `globalThis`；单测传假 window。 */
  scope?: Record<string, unknown>
  /**
   * 插件脚本里的 `fetch`（默认宿主路由垫片）。
   *
   * dsh 的插件是跑在**宿主页面**里的，它 `fetch('/api/agent-plugins/…')` 直接打到宿主 web server。
   * 我们没这层服务器，相对路径会落到静态资源兜底——回一段 HTML 且 200，插件解析出 `{}` 后
   * 读 `data.state` 就抛。见 `dsh-host-routes.ts`。
   */
  fetchShim?: typeof fetch
  /** 单个插件坏掉时的旁路记录（不打断别的插件）。 */
  onError?: (failure: { pluginId: string; reason: string }) => void
}

/** 脚本可以通过 `window.__ModuleLoader__` 注册；scope 里没挂就当场说清，别让脚本自己炸。 */
function loaderOn(scope: Record<string, unknown>): unknown {
  return scope.__ModuleLoader__
}

function assertExports(value: unknown): DshPluginExports | string {
  if (!value || typeof value !== 'object') return '插件没有任何导出（factory 返回了空）'
  const candidate = value as Record<string, unknown>
  if (typeof candidate.apply !== 'function') {
    return '插件导出里没有 apply 函数（dsh 客户端插件必须是 { inject?, apply } 形状）'
  }
  if (candidate.inject !== undefined && !Array.isArray(candidate.inject)) {
    return '插件的 inject 必须是字符串数组'
  }
  return value as DshPluginExports
}

/**
 * 执行产物源码，返回离屏求值出来的插件导出。
 *
 * 不 `await` 插件自己的 `apply` —— 挂载由 `client-host` 负责，这里只做「求值」这一件事。
 */
export async function evaluateClientBundle(input: EvaluateBundleInput): Promise<BundleEvaluation> {
  const { pluginId, host, platform } = input
  const scope = input.scope ?? (globalThis as unknown as Record<string, unknown>)

  // 门面要先挂：脚本第一行就是 window.__ModuleLoader__.load，晚一行就是 TypeError，
  // 而栈顶会指向插件源码 —— 看起来像插件写错了。
  const existing = loaderOn(scope)
  if (existing === undefined) {
    scope.__ModuleLoader__ = host.target
  } else if (existing !== host.target && typeof (existing as { load?: unknown }).load !== 'function') {
    return { ok: false, pluginId, reason: '全局 __ModuleLoader__ 已被占用且不是模块门面' }
  }

  const errors: string[] = []
  host.activate({
    resolve: (specifier) => platform.resolve(specifier),
    availableKeys: () => platform.availableKeys(),
    onError: (failure) => {
      // 留着：factory 抛错会被门面接下（不打断别的插件），但「一个都没注册」时
      // 它就是唯一说得清的线索 —— 没它就只能报「产物可能不是 dsh 插件」。
      errors.push(`${failure.id}: ${failure.reason}`)
      input.onError?.({ pluginId, reason: `${failure.id}: ${failure.reason}` })
    }
  })

  const before = new Set(host.registeredIds())
  try {
    // 脚本是 IIFE 形式的普通代码，只需要 `window` 与 `fetch` 这两个名字。
    // `fetch` 走参数：插件产物里没有 `const fetch = …`，于是脚本内所有自由引用都落到这个垫片上，
    // 卸载/重装不影响别的插件，也不污染渲染层自己的请求。
    // eslint-disable-next-line no-new-func -- 插件产物只能这样执行；它是脚本不是模块。
    const run = new Function('window', 'fetch', input.source) as (
      window: unknown,
      fetch: unknown
    ) => unknown
    run(scope, input.fetchShim ?? createDshHostFetch())
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, pluginId, reason: `插件脚本执行失败：${reason}` }
  }

  const added = host.registeredIds().filter((id) => !before.has(id))
  /** 已经在表里、且和这个扩展是同一个插件的注册 id。 */
  const findRegistered = (): string | undefined =>
    host.registeredIds().find((id) => samePluginIdentity(id, pluginId))
  if (added.length === 0 && findRegistered() === undefined) {
    return {
      ok: false,
      pluginId,
      // 门面接下的 factory 报错优先：`require("x") 拿不到模块` 比「产物可能不是 dsh 插件」有用得多。
      reason:
        errors.length > 0
          ? errors.join('；')
          : `插件脚本跑完了但没有注册任何模块（期望 "${pluginId}"）——产物可能不是 dsh 客户端插件`
    }
  }
  if (added.length === 0) {
    // 重装 / 热更会走到这里（StrictMode 双跑也算），不是错 —— 只记账，不当失败上报。
    console.debug(`[dsh-client-bundle] "${pluginId}" 已注册过，这次是覆盖后重算导出`)
  }
  // 一个产物注册多份是允许的（分包），但主入口只能有一份说不清的情况：取第一个新增的，其余记账。
  const [firstAdded, ...extra] = added
  const registeredId = firstAdded ?? findRegistered() ?? pluginId
  if (extra.length > 0) {
    input.onError?.({ pluginId, reason: `同一产物注册了多个模块，只用 "${registeredId}"：${extra.join(', ')}` })
  }

  const system = host.system()
  const exported = system?.exportsOf(registeredId)
  // factory 抛错时门面会接住（不打扰别的插件），于是这里拿到 undefined。
  // 把那个错抬上来 —— 「插件没有任何导出」对作者没用，「require("x") 拿不到模块」才有用。
  if (exported === undefined && errors.length > 0) {
    host.dispose(registeredId)
    return { ok: false, pluginId, reason: errors.join('；') }
  }
  const checked = assertExports(exported)
  if (typeof checked === 'string') {
    host.dispose(registeredId)
    return { ok: false, pluginId, reason: checked }
  }

  return {
    ok: true,
    pluginId,
    registeredId,
    exports: checked,
    dispose: () => {
      host.dispose(registeredId)
    }
  }
}
