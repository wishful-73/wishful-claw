/**
 * T-499 刀 3b：扩展真进 Loader 树之后，谁把宿主服务戴到插件脸上。
 *
 * ## 为什么需要这一层
 *
 * 刀 3 的路线是甲（D-010）：扩展必须真的成为 `include` 子树里的条目，`configEditor`
 * 才看得见它们，plugin 的设置卡才能真读写。但「进树」和「按扩展分账」在 cordis 里是
 * 两件事，探针把两条看似可行的路都堵了：
 *
 * 1. 从外面（`loader/patch-context`）往条目 ctx 上 `provide('tools', …)` —— 与共享容器
 *    上那份**撞名**：`service "tools" has been registered at <ToolsService>`
 *    （`.wishful-work/notes/probe-t499-3b.mjs`）。
 * 2. 用官方 `isolate` 把服务隔开，再从外面 provide —— 隔离符号在两侧对不上，插件
 *    `apply` 读到 `undefined`（`.wishful-work/notes/probe-t499-3b-entry.mjs`，T-499 §刀 3）。
 *
 * ## 所以换成「从里面 provide」
 *
 * 条目的 `name` 不指向插件本体，而指向**这个薄桥模块**；桥在自己的 `apply` 里拿到
 * 条目自己的 ctx，先 `provide` 我们的桩（`tools` / `systemPrompt` / `loader` …），
 * 再把插件本体 `ctx.plugin()` 起来。
 *
 * 实测（`.wishful-work/notes/probe-t499-3b-bridge.mjs`）：
 *
 * ```
 * entry fiber.state = 2                                  // 真条目
 * 真插件看到的 = { tools: 'function', fromBridge: true }   // 桩戴到了脸上
 * 我们的账 = [{ entry: 'probe-ext', tool: 'demo_tool' }]  // 归属没丢
 * 官方 tools 里有没有 demo_tool = false                    // 没污染官方表
 * 条目在 configEditor 可见集 = [ 'probe-bridge-entry' ]    // 设置卡有座位
 * ```
 *
 * 隔离名单只放**必须由我们覆盖**的名字：共享容器上已经有官方实现的（`fs` /
 * `credentials` / `connection` / `subprocess` / `webServer` / `settings` / `configEditor`）
 * 故意不隔离 —— 让插件直接继承官方那份（D-011：服务全局一份，不追求每条目一份）。
 *
 * ## 桥模块为什么落盘
 *
 * Loader 只认 `file://` URL（裸绝对路径会被当包名解析，T-499 §刀 3 探针第 5 条）。
 * 我们的 sidecar 可能被打包（路径带 asar / 变版本目录），所以不把桥指向自己，
 * 而在 `<dshHost>/wishful/host-bridge.mjs` 落一份内容固定的薄模块 —— 它不做任何事，
 * 只把 ctx 转交给 sidecar 通过 `globalThis` 注册的工厂。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dshHostDir } from './dsh-platform'

/**
 * 桥模块源码。**故意没有逻辑**：真逻辑在 sidecar 里（`__wishfulHostBridge`），
 * 这样打包装路径变化、热更新都不会让落盘的那份变旧。
 */
const BRIDGE_SOURCE = `export const name = 'wishful-host-bridge'
export const inject = []
export function apply(ctx, config) {
  const factory = globalThis.__wishfulHostBridge
  if (typeof factory !== 'function') {
    throw new Error('[wishful] 宿主桥未注册：' + String(config && config.extensionId))
  }
  return factory(ctx, config)
}
`

/** 桥模块在数据目录里的位置。 */
function bridgeModulePath(): string {
  return join(dshHostDir(), 'wishful', 'host-bridge.mjs')
}

/**
 * 确保桥模块在盘上，返回它的 `file://` URL（Loader 的 `options.name` 只认这个形状）。
 *
 * 内容不变就不重写：每次启动都动一次盘没有必要，也会让备份/杀软白白忙一遍。
 */
export function ensureHostBridgeModule(): string {
  const path = bridgeModulePath()
  try {
    if (!existsSync(path) || readFileSync(path, 'utf8') !== BRIDGE_SOURCE) {
      mkdirSync(join(dshHostDir(), 'wishful'), { recursive: true })
      writeFileSync(path, BRIDGE_SOURCE, 'utf8')
    }
  } catch (error) {
    // 写不进去就没有条目可建 —— 让调用方拿到异常，别静默退化成「插件不见了」。
    throw new Error(`宿主桥模块写不进盘：${error instanceof Error ? error.message : String(error)}`)
  }
  return pathToFileURL(path).href
}

/**
 * 条目里**必须由我们覆盖**的服务名（`isolate` 名单）。
 *
 * 判据不是「我们提供了什么」，而是「共享容器上已经有同名官方实现、但插件必须看到我们的桩」：
 * - `tools`：插件注册的工具要归到发起注册的扩展名下（T-444），不能进官方全局表；
 * - `systemPrompt`：`section()` / `append()` 的片段要进我们的 `state.sections`（T-367）；
 * - `loader`：市场靠它遍历已装插件、并调 `entry.update` 启停（T-423 / T-461），
 *   官方那棵树里只有 `include` / `webServer` / 桥条目，给它等于让市场看见半副牌；
 * - `skills` / `llm` / `agentDefaultModel`：由我们桥到宿主自己的实现（T-413 / T-468）。
 *
 * `fs` / `credentials` / `connection` / `subprocess` / `webServer` / `settings` / `configEditor`
 * **不在**名单里 —— 官方已在共享容器上装好，插件直接继承（D-011）。
 *
 * ## 名单必须覆盖「我们自己 provide 的每一个名字」
 *
 * 2026-11-26 实机：名单只列了 6 个，`sessionProjections` / `commands` /
 * `desktopProfiles` / `desktopPnpm` 漏在外面，于是它们被写进**共享容器**；
 * 第二条扩展的桥再 `provide` 同名就是
 * `service "sessionProjections" has been registered at <wishful-host-bridge>` ——
 * 后加载的插件（含市场自己）整条失败。漏一个名字，就废一个插件。
 */
export const HOST_BRIDGE_ISOLATE: readonly string[] = [
  // T-510 刀二：只剩这两个真的需要「按扩展分账」—— 插件 `ctx.tools.register()` 的工具要归到
  // 发起注册的扩展名下（T-444），`systemPrompt` 片段要进我们的 `state.sections`（T-367）。
  // 其余名字（`loader` / `commands` / `desktopProfiles` / `desktopPnpm` / `sessionProjections` /
  // `skills` / `llm` / `agentDefaultModel`）已改成共享容器上的全局一份，隔离它们只会让
  // 插件看不到本该继承的服务。
  'tools',
  'systemPrompt'
]

/** 桥从 sidecar 拿到的工厂：与 cordis 插件 `apply(ctx, config)` 同签名。 */
export type HostBridgeFactory = (ctx: unknown, config: unknown) => unknown

/** 桥条目的 `config`：桥需要知道「把哪个插件、按什么配置、在哪个扩展名下」跑起来。 */
export interface HostBridgeConfig {
  /** 扩展 id（`runtimeStates` 的键，也是账本归属）。 */
  extensionId: string
  /** 扩展目录（相对模块的解析基址）。 */
  dir: string
  /**
   * 要启动的插件入口。一条扩展可能有多个（清单里多条 cordis 工具指向同一个包的不同配置）。
   *
   * 一条扩展**一个条目**：补丁行（`cordis.patch.yml`）是扩展级的事，挂在每个入口上会跑 N 遍。
   */
  entries: { spec: string; pluginConfig: unknown }[]
  /** 扩展清单（桥要用它跑补丁行 / 判浏览器半之外的收尾）。 */
  manifest: Record<string, unknown>
}

/**
 * 把工厂挂到 `globalThis`，桥模块被 Loader import 之后就能转交进来。
 *
 * 用 globalThis 而不是闭包传递：桥模块是**独立文件**、由 Loader 通过 `import()`
 * 重新求值，拿不到 sidecar 的模块作用域。
 */
export function registerHostBridgeFactory(factory: HostBridgeFactory): void {
  ;(globalThis as { __wishfulHostBridge?: HostBridgeFactory }).__wishfulHostBridge = factory
}

/** 测试与重置用。 */
export function clearHostBridgeFactory(): void {
  delete (globalThis as { __wishfulHostBridge?: HostBridgeFactory }).__wishfulHostBridge
}
