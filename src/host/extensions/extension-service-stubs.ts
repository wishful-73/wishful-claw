/**
 * T-407 刀 1：宿主向 Cordis 插件提供的服务面。
 *
 * 从 `extension-js-runtime.ts` 拆出来的两个理由：
 * 1. 那个文件已经 463 行，接近 500 行门禁 —— 每加一个服务都要拆，不如现在就分界；
 * 2. 服务名单是**契约**（插件 `inject` 里写的名字），值得有独立一处可以一眼看全。
 *
 * ## 桩的边界（与 runtime 文件头同一句话，重复一次因为它最重要）
 *
 * `tools` / `sessionProjections` / `systemPrompt` 是**空实现**：工具能跑、能返回、
 * 片段能进 prompt，但 dsh 的会话事件模型本仓不认。
 * `webServer` 是**真实现**：路由表在 `extension-http.ts`，插件注册的 handler 会被真正调用。
 */

import { registerPluginHttpRoute, type PluginHttpRoute } from './extension-http'

/** 宿主实际提供的服务名。`inject` 缺服务时 cordis 只停在 pending，靠这张表算差集。 */
export const HOST_PROVIDED_SERVICES: string[] = [
  'tools',
  'sessionProjections',
  'systemPrompt',
  'webServer'
]

/** 我们只用到 Context 的 `provide`，其余一概不碰（与 runtime 的 ContextLike 同口径）。 */
interface ContextProvideLike {
  provide: (name: string, value: unknown) => void
}

export interface HostServiceHooks {
  extensionId: string
  /** 插件通过 `ctx.tools.register()` 收割到的工具定义，原样交给调用方入表。 */
  onTool: (definition: unknown) => void
  /** `ctx.systemPrompt.append(text)` 的片段。 */
  onSection: (text: string) => void
}

/**
 * 挂上全部服务，返回**这次真的提供了哪些**。
 *
 * 返回值不是常量：将来某天要按插件白名单收窄面，这里就是唯一改动点，
 * 而 `provided` 与报错文案自动跟上（T-368 的差集算法读的正是它）。
 */
export function provideHostServices(ctx: ContextProvideLike, hooks: HostServiceHooks): string[] {
  ctx.provide('tools', {
    register: (definition: unknown): (() => void) => {
      hooks.onTool(definition)
      return (): void => undefined
    }
  })

  ctx.provide('sessionProjections', {
    register: (): (() => void) => () => undefined
  })

  ctx.provide('systemPrompt', {
    append: (section: unknown): void => {
      if (typeof section === 'string' && section.trim()) hooks.onSection(section)
    }
  })

  // dsh 的 webServer 语义：`register({ kind, path, handler })` 返回一个 disposer。
  // 插件普遍把它 push 进自己的 disposers 数组（composer-ease 的 `apply` 就是这样）。
  ctx.provide('webServer', {
    register: (route: unknown): (() => void) => {
      const candidate = route as PluginHttpRoute | null
      if (!candidate || typeof candidate.path !== 'string' || typeof candidate.handler !== 'function') {
        throw new Error('webServer.register 需要 { path, handler }')
      }
      return registerPluginHttpRoute(hooks.extensionId, candidate)
    }
  })

  return [...HOST_PROVIDED_SERVICES]
}
