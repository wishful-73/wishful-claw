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
 *    （`.wishful-claw/notes/probe-t499-3b.mjs`）。
 * 2. 用官方 `isolate` 把服务隔开，再从外面 provide —— 隔离符号在两侧对不上，插件
 *    `apply` 读到 `undefined`（`.wishful-claw/notes/probe-t499-3b-entry.mjs`，T-499 §刀 3）。
 *
 * ## 所以换成「从里面 provide」
 *
 * 条目的 `name` 不指向插件本体，而指向**这个薄桥模块**；桥在自己的 `apply` 里拿到
 * 条目自己的 ctx，先 `provide` 我们的桩（`tools` / `systemPrompt` / `loader` …），
 * 再把插件本体 `ctx.plugin()` 起来。
 *
 * 实测（`.wishful-claw/notes/probe-t499-3b-bridge.mjs`）：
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
