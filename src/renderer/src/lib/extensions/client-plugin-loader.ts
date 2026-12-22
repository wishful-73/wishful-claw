/**
 * T-390 刀 5：让「已启用插件清单」真正驱动装载与卸载。
 *
 * ## 为什么需要这一层
 *
 * `client-host` 只会「装一个」。但真实场景要的不是这个：插件列表会变（装新的、禁用的、
 * 卸掉的），每次变化都要算一次差集 —— 谁该装、谁该卸、谁上次装失败了不该反复重试。
 * 把这件事写在 React 组件里，就会变成渲染一次重装一次，插件自己的 `apply` 被反复调用，
 * 表现是「主题闪一下」或「座位重复注册」。
 *
 * ## 三条不变式
 *
 * 1. **同一个 id 只装一次**：已在册的直接跳过，不看源码有没有变。
 * 2. **失败只报一次**：装挂了的 id 记进 `failed`，同一份清单再同步不重试；
 *    只有它从清单里消失又回来（或者显式 `forget`）才重新试。
 *    否则一个坏插件会让每次同步都白跑一次求值。
 * 3. **没有浏览器半不算失败**：`no-client-half` 是绝大多数插件（tools / skill / mcp）的常态。
 *
 * ## 并发：`sync` 会被同时叫到，不排队就会把插件装两次
 *
 * 真实表现：市场插件在设置页里画出**三个一模一样的 section**、composer 里三个一模一样的按钮。
 * 因为 `installOne` 里有 `await`（先取源码再求值），两个 `sync` 都能在 `disposers.has()` 那一行
 * 看到空表，于是都去装 —— 座位注册不是幂等的，就叠了三份。
 * 两处一起堵：进来的 `sync` 排一条链（先到先跑），正在装的 id 进 `installing` 集合（同一清单里
 * 也不会有第二个循环能穿过它）。
 */

import type { PluginStyleRegistry } from '../plugins/style-registry'
import { primePlatformModules } from '../plugins/dsh-client-runtime'
import { scopedDshShortcuts } from '../plugins/dsh-shortcuts'
import type { DshShortcutsService } from '../plugins/dsh-shortcuts'
import type { SlotSeat, ThemeSeat } from './guard'
import type { ClientHostBridge } from './client-runner'
import { loadClientPlugin } from './client-host'
import {
  capabilityOf as recordedCapabilityOf,
  classifyClientHalf,
  describeCapability,
  readInjectFromSource,
  recordCapability,
  type PluginCapability
} from './plugin-capability'

/** 一条「该不该装」的输入，只留判断用得上的字段。 */
export interface ClientPluginCandidate {
  id: string
  enabled: boolean
  /**
   * T-401：插件清单里的名字，只用于界面文案（锚点导航）。
   * 不参与归属判断 —— 归属一律按 `id`，重名/改名都不能把两个插件弄成一家人。
   */
  name?: string
}

/**
 * 补丁行里带浏览器半的子包（T-484）。
 *
 * 宿主多给的 `entry` 这里用不上 —— 装载只需要包名与源码。
 */
export interface ClientBundleSibling {
  /** 子包真名（模块表里的 id）。 */
  packageName: string
  source: string
}

export type ClientBundleFetch =
  | {
      ok: true
      source: string
      /** 主包的 npm 包名 —— 子包半 `require(它)` 要的键（T-484）。 */
      packageName?: string
      /** 补丁行里带浏览器半的子包；没有就不给。 */
      siblings?: ClientBundleSibling[]
    }
  | { ok: false; code: string; reason: string }

export interface ClientPluginLoaderOptions {
  styles: PluginStyleRegistry
  theme?: ThemeSeat
  slots?: SlotSeat
  React?: unknown
  host?: ClientHostBridge
  /** `ctx` 上可解析的服务（T-391 刀 2）。不传就不提供，插件写入 inject 的服务会拿不到。 */
  services?: () => Record<string, unknown>
  /** 取某个扩展的浏览器半源码。默认走 `extension-js/client-bundle`。 */
  fetchBundle: (extensionId: string) => Promise<ClientBundleFetch>
  /** 装上了（面板据此打勾）。 */
  onLoaded?: (extensionId: string) => void
  /** 装了但坏了。`no-client-half` 不会走到这里。 */
  onFailure?: (failure: { extensionId: string; reason: string }) => void
  /** 卸掉了。 */
  onDisposed?: (extensionId: string) => void
}

export interface ClientPluginSyncResult {
  loaded: string[]
  disposed: string[]
  /** 纯宿主插件（无浏览器半）—— 正常，不是错误。 */
  skipped: string[]
  failed: Array<{ extensionId: string; reason: string }>
  /** T-393 刀 1：这一轮见到过的浏览器半各属哪类（含装成功与装失败的）。 */
  classified: Array<{ extensionId: string; capability: PluginCapability }>
}

export interface ClientPluginLoader {
  /** 按清单算差集并落地。可反复调用。 */
  sync(candidates: ClientPluginCandidate[]): Promise<ClientPluginSyncResult>
  /** T-694：产物重建后单条重载（先卸旧实例、清失败记忆，再装一次；不碰其它插件）。 */
  reload(extensionId: string, name?: string): Promise<void>
  /** 已装上的 id。 */
  loadedIds(): string[]
  /** 让某个 id 可以重新尝试（重装插件后用它，否则失败记忆会挡住）。 */
  forget(extensionId: string): void
  /** 全撤。 */
  disposeAll(): void
  /** T-393 刀 1：某个 id 的分类结论（判过才有）。 */
  capabilityOf(extensionId: string): PluginCapability | undefined
}

export function createClientPluginLoader(options: ClientPluginLoaderOptions): ClientPluginLoader {
  /** 装上的。 */
  const disposers = new Map<string, () => void>()
  /** 装挂了的：记原因，不重试。 */
  const failed = new Map<string, string>()
  /** 正在装的：挡住并发进来的第二份 `sync`。 */
  const installing = new Set<string>()
  /** `sync` 的串行链 —— 见文件头「并发」那段。 */
  let queue: Promise<unknown> = Promise.resolve()

  const disposeOne = (extensionId: string): boolean => {
    const dispose = disposers.get(extensionId)
    if (dispose === undefined) return false
    disposers.delete(extensionId)
    dispose()
    options.onDisposed?.(extensionId)
    return true
  }

  /** 这一轮判过的类别 —— `sync` 汇总进 `classified`。 */
  const classified = new Map<string, PluginCapability>()

  /**
   * T-483：把 `shortcuts` 换成「带归属」的那一面。
   *
   * 插件契约里 `register(spec)` 不带「我是谁」，而设置页必须说清「这条是哪个插件塞的」，
   * 所以归属只能在宿主把服务递出去的这一刻写进去。其余服务原样透传。
   * 包装对象按 owner 复用（见 `scopedDshShortcuts`），插件比身份也不会看到「服务换了」。
   */
  const scopeServicesFor = (owner: string, table: Record<string, unknown>): Record<string, unknown> => {
    const shortcuts = table['shortcuts']
    if (shortcuts === undefined || shortcuts === null) return table
    const service = shortcuts as DshShortcutsService
    if (typeof service.registerOwned !== 'function') return table
    return { ...table, shortcuts: scopedDshShortcuts(service, owner) }
  }

  const installOne = async (candidate: ClientPluginCandidate): Promise<'loaded' | 'skipped' | { reason: string }> => {
    const extensionId = candidate.id
    const bundle = await options.fetchBundle(extensionId)
    if (!bundle.ok) {
      // 纯宿主插件是多数，静默跳过 —— 报给面板会把列表刷成一片红。
      if (bundle.code === 'no-client-half') return 'skipped'
      return { reason: bundle.reason }
    }
    // T-393 刀 1：先分类再执行。判定是提示，不拦安装 —— 用户可能就想要它的另一半。
    const capability = classifyClientHalf({
      source: bundle.source,
      inject: readInjectFromSource(bundle.source),
      available: Object.keys(options.services?.() ?? {})
    })
    classified.set(extensionId, capability)
    recordCapability(extensionId, capability)
    if (capability.kind !== 'client-only') {
      console.info(`[dsh-client] ${extensionId}：${describeCapability(capability)}`)
    }
    const outcome = await loadClientPlugin({
      pluginId: extensionId,
      pluginName: candidate.name,
      source: bundle.source,
      styles: options.styles,
      theme: options.theme,
      slots: options.slots,
      React: options.React,
      host: options.host,
      services: scopeServicesFor(extensionId, options.services?.() ?? {}),
      // T-394 刀 A：成对插件要看得到自己刚 `$mount` 出来的 `remote.<ns>`。
      servicesProvider: options.services
        ? () => scopeServicesFor(extensionId, options.services?.() ?? {})
        : undefined,
      // 归属要用**外层** extensionId：failure.pluginId 是产物自报的注册 id，
      // 共享门面下一次求值期间串进来的别的插件也会走到这里，拿它记归属就会张冠李戴。
      onFailure: (failure) => options.onFailure?.({ extensionId, reason: failure.reason })
    })
    if (!outcome.ok) return { reason: outcome.reason }

    /**
     * T-484：主半的模块导出登记进平台表 —— 补丁行的子包靠 `require(主包名)` 取整份宿主键集
     * （壁纸引擎用 `defineProperty` 挂了 71 个 getter 在 `module.exports` 上）。
     *
     * 不登记的话子包一 `require` 就抛「拿不到模块」，而它的整块界面（「壁纸库」那一页）
     * 连注册都发生不了。撤回时一并撤，否则重装会拿到上一份的导出（getter 指向旧作用域）。
     */
    const packageName = bundle.packageName
    const sharedExports = packageName !== undefined && outcome.exports !== undefined
    if (sharedExports) primePlatformModules({ [packageName]: outcome.exports })

    const siblingDisposers: Array<() => void> = []
    const siblingFailures: string[] = []
    for (const sibling of bundle.siblings ?? []) {
      const siblingOutcome = await loadClientPlugin({
        pluginId: sibling.packageName,
        source: sibling.source,
        styles: options.styles,
        theme: options.theme,
        slots: options.slots,
        React: options.React,
        host: options.host,
        services: scopeServicesFor(sibling.packageName, options.services?.() ?? {}),
        servicesProvider: options.services
          ? () => scopeServicesFor(sibling.packageName, options.services?.() ?? {})
          : undefined,
        // 子包半自己坏掉**不进失败表**：失败表是按扩展 id 记的，记进去会把整个插件判死，
        // 而主半与其余兄弟明明还活着。只留日志。
        onFailure: (failure) => siblingFailures.push(`${sibling.packageName}：${failure.reason}`)
      })
      if (siblingOutcome.ok) {
        siblingDisposers.push(siblingOutcome.dispose)
      } else {
        siblingFailures.push(`${sibling.packageName}：${siblingOutcome.reason}`)
      }
    }
    if (siblingFailures.length > 0) {
      console.warn(
        `[dsh-client] ${extensionId} 的补丁行半有 ${siblingFailures.length} 个没装上：${siblingFailures.join('；')}`
      )
    }

    disposers.set(extensionId, () => {
      // 逆序：兄弟半依赖主半的注册表，先撤兄弟再撤主半。
      for (const dispose of siblingDisposers.reverse()) dispose()
      outcome.dispose()
      if (sharedExports) primePlatformModules({ [packageName]: undefined })
    })
    options.onLoaded?.(extensionId)
    return 'loaded'
  }

  /**
   * 一趟落地：先卸后装。
   *
   * 单独抽出来只为了给 `sync` 套串行链 —— 语义与之前完全一致。
   */
  const syncOnce = async (candidates: ClientPluginCandidate[]): Promise<ClientPluginSyncResult> => {
    const result: ClientPluginSyncResult = {
      loaded: [],
      disposed: [],
      skipped: [],
      failed: [],
      classified: []
    }
    classified.clear()
    const wanted = new Map<string, boolean>()
    /** T-401：清单名顺手带上 —— 锚点导航没名字时用得上。 */
    const names = new Map<string, string | undefined>()
    for (const candidate of candidates) {
      wanted.set(candidate.id, candidate.enabled)
      names.set(candidate.id, candidate.name)
    }

    // 先卸：清单里没了 / 被禁用的。先卸再装，避免两者争同一个座位。
    for (const extensionId of [...disposers.keys()]) {
      if (wanted.get(extensionId) !== true) {
        if (disposeOne(extensionId)) result.disposed.push(extensionId)
      }
    }
    // 被禁用的失败记忆也清掉：重新启用时应该再试一次。
    for (const extensionId of [...failed.keys()]) {
      if (wanted.get(extensionId) !== true) failed.delete(extensionId)
    }

    for (const [extensionId, enabled] of wanted) {
      if (!enabled) continue
      if (disposers.has(extensionId)) continue
      if (failed.has(extensionId)) continue
      if (installing.has(extensionId)) continue

      installing.add(extensionId)
      try {
        const outcome = await installOne({ id: extensionId, enabled, name: names.get(extensionId) })
        if (outcome === 'loaded') {
          result.loaded.push(extensionId)
        } else if (outcome === 'skipped') {
          result.skipped.push(extensionId)
        } else {
          failed.set(extensionId, outcome.reason)
          result.failed.push({ extensionId, reason: outcome.reason })
        }
      } catch (error) {
        // T-490：一条插件在装载途中抛错（取源码 / 求值 / 注册座位），只判它自己失败。
        // 让异常穿出去会跳出整个 for 循环 —— 排在它后面的插件明明没问题，也一起不装，
        // 而且失败表里什么都没记，界面上就是「插件莫名少了几个」，查无对证。
        const reason = error instanceof Error ? error.message : String(error)
        failed.set(extensionId, reason)
        result.failed.push({ extensionId, reason })
        options.onFailure?.({ extensionId, reason })
      } finally {
        installing.delete(extensionId)
      }
    }

    // 本轮的分类结论带出去：调用方靠它说「哪个装上了能跑、哪个只有在 dsh 里才完整」。
    for (const [extensionId, capability] of classified) {
      result.classified.push({ extensionId, capability })
    }
    return result
  }

  /** 统一排队入口：`sync` 与 `reload` 共用一条链，避免争同一个座位。 */
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task)
    queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  /**
   * T-694：单条重载（上游 `rebuilt` 帧的消费）。
   *
   * 不能指望 `sync` 处理：不变式 1「同 id 只装一次」会直接跳过 —— 那正是为反复同步写的。
   * 也不能全量重来：其它插件会闪。所以只卸这一条（含其兄弟半与共享导出登记）再装一次；
   * 失败记忆同时清掉，重装后的新产物应该有干净的一次机会。
   */
  const reloadOnce = async (extensionId: string, name?: string): Promise<void> => {
    disposeOne(extensionId)
    failed.delete(extensionId)
    installing.add(extensionId)
    try {
      const outcome = await installOne({ id: extensionId, enabled: true, name })
      if (outcome === 'loaded' || outcome === 'skipped') return
      failed.set(extensionId, outcome.reason)
      options.onFailure?.({ extensionId, reason: outcome.reason })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failed.set(extensionId, reason)
      options.onFailure?.({ extensionId, reason })
    } finally {
      installing.delete(extensionId)
    }
  }

  return {
    sync(candidates) {
      // 排队：前一趟没跑完就进来，看到的是半成品表，会把同一个插件再装一遍。
      return enqueue(() => syncOnce(candidates))
    },

    reload(extensionId, name) {
      return enqueue(() => reloadOnce(extensionId, name))
    },

    loadedIds() {
      return [...disposers.keys()]
    },

    forget(extensionId) {
      failed.delete(extensionId)
      disposeOne(extensionId)
    },

    disposeAll() {
      for (const extensionId of [...disposers.keys()]) disposeOne(extensionId)
      failed.clear()
    },

    capabilityOf(extensionId) {
      // 读账本（不清空）：下一轮 `sync` 会清本轮的 `classified`，但卡片还得看得见结论才是结论。
      return recordedCapabilityOf(extensionId) ?? classified.get(extensionId)
    }
  }
}
