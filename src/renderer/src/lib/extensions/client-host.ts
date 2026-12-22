/**
 * T-385 刀 4：客户端插件宿主 —— 把「求值 → 门面 → 座位」串成一次装载。
 *
 * 前三刀各管一段：`client-runner` 只会求值，`guard` 只会拦，`style-registry` 只会注 CSS。
 * 单独任何一件都不能让插件真正「用起来」：求值出来没人 apply，apply 了没人给它座位，
 * 座位给了又没人负责在卸载时收干净。这一层就是那条流水线，也是 T-386 接线时的唯一入口。
 *
 * ## 装载失败必须收干净
 *
 * 求值失败、apply 抛错、契约不符 —— 三条路都要把**已经发生过的副作用**撤掉：
 * 注进去的 CSS、盖上的主题层。不然下一个插件面对的是一张被前一个污染过的表，
 * 表现是「明明装对了却不生效」，而没有任何地方说得出是谁留下的。
 *
 * ## 不替插件保存句柄
 *
 * 插件文档写的是「卸载即还原」，但真实插件的 `apply` 经常忘记返回 dispose。
 * 所以主题层与样式的回收由这里**自己记账**，不指望插件守约 —— 它自己提前撤也行，
 * 我们的 dispose 是幂等的。
 */

import type { PluginStyleRegistry } from '../plugins/style-registry'
import { createSlotSeat, disposePluginSlots } from '../slots/slot-seat'
import { crashedSeats, isDeliberatelyUnprovided, unimplementedSlots } from '../slots/dsh-slot-names'

/**
 * T-497 §六（甲案）：有意不提供的座位每个名字只打一次 debug。
 * 列表本身在 `dsh-slot-names`，这里只管「已提示过」——插件每次重载都会重注一遍，不拦就是刷屏。
 */
const notedDeliberateSlots = new Set<string>()
import { inputTriggerLedger } from '../plugins/dsh-input-trigger-ledger'
import { slotRegistry, type SlotRegistry } from '../slots/registry'
import {
  evaluateDshClientHalf,
  usesDshModuleLoader,
  type DshClientEvaluation
} from '../plugins/dsh-client-runtime'
import { createStyleSeat, evaluateClientHalf, type ClientHostBridge, type ClientPluginLike } from './client-runner'
import {
  guardContext,
  type GuardEnvironment,
  type SlotSeat,
  type ThemeSeat
} from './guard'
import { createDshLifecycleSeat, type DshLifecycleSeat } from '../plugins/dsh-client-services'
import {
  disposeDshProvidedServices,
  provideDshService,
  resolveProvidedDshService,
  subscribeDshProvided
} from '../plugins/dsh-service-provide'
import type { DshInputTriggersService } from '../plugins/dsh-input-triggers'

export interface ClientPluginLoadInput {  /** 归属插件 id。求值、样式、主题层、日志全用它。 */
  pluginId: string
  /** 浏览器半源码：返回插件的 async 函数体。 */
  source: string
  /** T-401：插件清单名（座位记账时带上，锚点导航兜底用）。 */
  pluginName?: string
  /** 样式回收账本（T-384）。 */
  styles: PluginStyleRegistry
  /** 主题座位（T-383 runtime 的 overrideTokens）。 */
  theme?: ThemeSeat
  /** 插槽座位（T-386）。不传就用全局注册表自建 —— 卸载时同样按 pluginId 收。 */
  slots?: SlotSeat
  /** 自定义注册表（测试用），与 `slots` 二选一。 */
  slotRegistry?: SlotRegistry
  React?: unknown
  host?: ClientHostBridge
  timeoutMs?: number
  /** 浏览器半源码的来源（判据 / 报错用：`dsh` 走模块门面，`legacy` 走函数体）。 */
  sourceKind?: 'dsh' | 'legacy'
  /** 装载失败/越权上报。市场与面板靠它说「这个为什么没生效」。 */
  onFailure?: (failure: { pluginId: string; reason: string }) => void
  /**
   * `ctx` 上可解析的服务（T-391 刀 2）。
   *
   * dsh 插件声明 `inject: ['locale', 'remote']` 后就会去 `ctx.locale`；表里没有就拒，
   * 表里有才给 —— 所以这里不做任何默认兜底，缺就是缺。
   */
  services?: Record<string, unknown>
  /**
   * 同一张服务表的**活查版**（T-394 刀 A）。
   *
   * 为什么不能只用上面的快照：成对插件在 `apply` 里先 `$mount` 再 `ctx.inject(['remote.<ns>'])`，
   * 而 `<ns>` 这个服务名是它自己刚挂出来的 —— 拿装载前那份快照永远等不到。
   * cordis 的服务图本来就是活的，这里只是把它还原成活查。
   */
  servicesProvider?: () => Record<string, unknown>
}

export type ClientPluginLoadOutcome =
  | {
      ok: true
      pluginId: string
      /**
       * T-484：这个产物的模块导出（`factory(require)` 的返回值）。
       *
       * 主包的浏览器半会把自己的宿主键集挂在它上面（壁纸引擎用 `defineProperty` 挂了 71 个
       * getter），补丁行的子包靠 `require(主包名)` 取到同一份 —— 所以装载面必须把它交出去，
       * 由调用方登记进平台表。legacy（非 `__ModuleLoader__`）产物没有这一项。
       */
      exports?: unknown
      /** 这个插件占过的座（`slot` + 影子优先级）。 */
      ledger: Array<{ slot: string; priority: number | undefined }>
      /** 撤干净：样式、主题层、定时器。幂等，可重复调用。 */
      dispose: () => void
    }
  | { ok: false; pluginId: string; reason: string }

/**
 * 插件 `apply` 的返回值可能是：函数、带 `dispose()` 的对象、或者什么都没有。
 *
 * 两种形状都收：cordis 风格的插件返回 `{ dispose }`，我们自己那份返回函数。
 * 不认识的返回值（比如 undefined）当「没返回」处理 —— 这也是绝大多数插件的真实情况。
 */
function asCleanup(value: unknown): (() => void) | null {
  if (typeof value === 'function') return value as () => void
  if (value !== null && typeof value === 'object') {
    const dispose = (value as { dispose?: unknown }).dispose
    if (typeof dispose === 'function') return () => (dispose as () => void).call(value)
  }
  return null
}

/**
 * 装载一个插件的浏览器半。
 *
 * 返回失败而不是抛 —— 一个插件写坏了，调用方要能继续装下一个。
 */
export async function loadClientPlugin(input: ClientPluginLoadInput): Promise<ClientPluginLoadOutcome> {
  const { pluginId } = input
  const ledger: Array<{ slot: string; priority: number | undefined }> = []
  const themeDisposers: Array<() => void> = []
  const timerDisposers: Array<() => void> = []
  const slots = input.slotRegistry ?? slotRegistry
  /** 每次现取：插件自己 mount 出来的服务名要能被自己的 `ctx.inject` 看见（T-394 刀 A）。 */
  const liveServices = (): Record<string, unknown> => input.servicesProvider?.() ?? input.services ?? {}
  /** dsh 门面的回收：模块注册是它自己的一份账，和样式/座位分开记。 */
  const bundleDisposers: Array<() => void> = []
  /** 插件 apply 自己返回的清理。它经常忘返回，但返回了就一定得调 —— 否则插件自己的监听/定时器留着。 */
  const ownDisposers: Array<() => void> = []
  /**
   * T-395：这个插件注册过的补全源注销函数。
   *
   * 插件不保证保存 `registerSource` 的返回值，所以由这里记账 —— 卸载时一定撤，
   * 否则它会一直留在全局源表里，下一个插件注册同名源就会被「已存在」挡住。
   */
  const inputTriggerDisposers: Array<() => void> = []
  /** T-626-72：uiConversation.events 注册回收账（插件不包 effect，卸载时由宿主替它撤）。 */
  const uiConversationDisposers: Array<() => void> = []

  const fail = (reason: string): ClientPluginLoadOutcome => {
    // 失败路径也收：求值阶段可能已经通过 styles 座位注过 CSS、盖过主题层，也可能已经占过座。
    for (const dispose of [...ownDisposers, ...themeDisposers, ...timerDisposers]) dispose()
    for (const dispose of inputTriggerDisposers.splice(0)) dispose()
    for (const dispose of uiConversationDisposers.splice(0)) dispose()
    for (const dispose of bundleDisposers.splice(0)) dispose()
    input.styles.disposeAll(pluginId)
    disposePluginSlots(pluginId, slots)
    unimplementedSlots.forget(pluginId)
    // T-456：座位崩溃账跟着插件走 —— 不清的话重装后它会被自己上一次的崩溃记录挡住，永远不再挂载。
    crashedSeats.forget(pluginId)
    inputTriggerLedger.forget(pluginId)
    input.onFailure?.({ pluginId, reason })
    return { ok: false, pluginId, reason }
  }

  let priority = 0

  /** 求值结果归一：两条来源最后都要落到同一个插件对象上。 */
  let plugin: ClientPluginLike
  /**
   * T-484：dsh 产物的模块导出 —— 与 `plugin` 是同一个对象，但语义不同。
   * 补丁行的子包靠 `require(主包名)` 取到它（壁纸引擎 71 个宿主键挂在这上面），
   * 所以装载面必须把它交出去，由调用方登记进平台表。legacy 产物没有注册表，留 undefined。
   */
  let moduleExports: unknown

  const kind = input.sourceKind ?? (usesDshModuleLoader(input.source) ? 'dsh' : 'legacy')
  if (kind === 'dsh') {
    const dsh: DshClientEvaluation = await evaluateDshClientHalf({
      pluginId,
      source: input.source,
      onError: (failure) => input.onFailure?.({ pluginId: failure.pluginId, reason: failure.reason })
    })
    if (!dsh.ok) return fail(dsh.reason)
    bundleDisposers.push(dsh.dispose)
    plugin = dsh.plugin as ClientPluginLike
    moduleExports = dsh.plugin
  } else {
    const legacy = await evaluateClientHalf({
      pluginId,
      source: input.source,
      timeoutMs: input.timeoutMs,
      seat: {
        React: input.React,
        host: input.host,
        styles: createStyleSeat(input.styles, pluginId)
      },
      onError: (message) => input.onFailure?.({ pluginId, reason: message })
    })
    if (!legacy.ok) return fail(legacy.reason)
    plugin = legacy.plugin
  }

  // 主题面再包一层：不管插件保不保存返回的 dispose，我们按插件 id 记账，卸载时统一撤。
  //
  // T-430：服务面（getTheme / setTheme / exportInspectTokens）与座位面（overrideTokens）
  // 合成**同一个对象**递给插件 —— 插件改完主题后 `getTheme()` 必须能读到新快照，
  // 两份状态各活一份就会变成「设了不生效」。服务从实时服务表现取，它不在时回落座位（隔离测试）。
  const themeService = liveServices()['theme']
  const themeBase: ThemeSeat | undefined =
    themeService !== null && typeof themeService === 'object'
      ? (themeService as ThemeSeat)
      : input.theme
  const theme: ThemeSeat | undefined = themeBase
    ? {
        overrideTokens: (source, tokens) => {
          const dispose = themeBase.overrideTokens(source, tokens)
          if (typeof dispose === 'function') themeDisposers.push(dispose as () => void)
          return dispose
        },
        ...(themeBase.getTheme === undefined ? {} : { getTheme: () => themeBase.getTheme?.() }),
        ...(themeBase.setTheme === undefined
          ? {}
          : { setTheme: (id: string) => themeBase.setTheme?.(id) }),
        ...(themeBase.exportInspectTokens === undefined
          ? {}
          : { exportInspectTokens: () => themeBase.exportInspectTokens?.() ?? [] })
      }
    : undefined

  const injected =
    typeof plugin === 'function'
      ? [] // 函数式插件没有声明位 —— 这正是门面要求「对象式」才说得清依赖的原因
      : Array.isArray(plugin.inject)
        ? plugin.inject
        : []

  const slotSeat: SlotSeat =
    input.slots ??
    createSlotSeat({
      registry: slots,
      pluginId,
      pluginName: input.pluginName,
      trackDisposable: (dispose) => timerDisposers.push(dispose),
      /**
       * T-396：`slots.inject` 撞到我们没实现的座位时，以前是**完全静默** ——
       * 没人传这个回调，账本一笔都没记，插件自己 `mark('ok')`，用户那边什么都没有。
       * 现在至少进全局账本 + 日志说一次，面板能查到「哪个插件要哪个座位」。
       */
      onUnimplementedSlot: (dshSlotName) => {
        /*
         * T-497 §六（甲案）：有意不提供的座位（`plugins.*` 一族等，见 §七）不该报 warn，
         * 也不该进账本 —— 否则面板里永远挂着一条我们根本没打算做的「缺座位」。
         * 但也不能全静音：装了个只依赖这些座位的插件会表现为「装了什么都没发生」，
         * 所以留一条 debug，开发期开控制台就能看见。
         */
        if (isDeliberatelyUnprovided(dshSlotName)) {
          if (!notedDeliberateSlots.has(dshSlotName)) {
            notedDeliberateSlots.add(dshSlotName)
            console.debug(`[dsh-slots] 座位有意不提供：${dshSlotName}（${pluginId} 要它）`)
          }
          return
        }
        const isNew = unimplementedSlots.note(dshSlotName, pluginId)
        if (isNew) console.warn(`[dsh-slots] 座位未实现：${dshSlotName}（${pluginId} 要它）`)
      },
      /**
       * T-429：那个座位后来被声明出来了（插件自己的 `children` 或另一个插件），
       * 等着的 `inject` 补跑了 —— 把账销掉，否则面板里永远挂着一条假的「缺座位」。
       */
      onSlotResolved: (dshSlotName) => {
        unimplementedSlots.resolve(dshSlotName)
      }
    })

  /**
   * 服务名解析：先按整名查，再按点拆层（T-394 刀 F）。
   *
   * dsh 插件在 `inject` 里写的是 `'remote.resumeButton'` 这种**带点的服务名**，
   * 直接拿整名去 service 表里找永远找不到；要拆成「先拿 `remote`，再取它的
   * `resumeButton` 属性」。不拆的话就是「服务没声明」的错报，甚至插件自己拿到
   * undefined 后在 `ctx.remote.resumeButton.resume(...)` 上当场 TypeError。
   */
  /**
   * T-395：`inputTriggers` 按插件包一层，只把 `registerSource` 加一道记账。
   *
   * 缓存包装对象：插件有时会把服务存起来比较引用（`svc === ctx.inputTriggers`），
   * 每次现包一个新对象会让这种判断失效，也会让 `resolveService('inputTriggers.x')` 拆层拿到杂东西。
   */
  let wrappedInputTriggers: DshInputTriggersService | undefined
  const inputTriggersFace = (): DshInputTriggersService | undefined => {
    if (wrappedInputTriggers !== undefined) return wrappedInputTriggers
    const raw = liveServices()['inputTriggers']
    if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
    const service = raw as DshInputTriggersService
    if (typeof service.registerSource !== 'function') return undefined
    wrappedInputTriggers = {
      registerSource: (source) => {
        const dispose = service.registerSource(source)
        if (typeof dispose === 'function') {
          // T-395 判据 3：源是全局面，服务自己不知道「这条是谁的」，归属只能在这里记。
          if (typeof source === 'object' && source !== null) {
            inputTriggerLedger.note(pluginId, { trigger: String(source.trigger ?? ''), name: String(source.name ?? '') })
          }
          if (inputTriggerDisposers.length === 0) {
            // 首条时说一次是哪个插件 -> 面板与日志能把源归到人头上。
            console.info(`[dsh-input] ${pluginId} 开始注册补全源`)
          }
          inputTriggerDisposers.push(dispose)
        }
        return dispose
      },
      sessionOf: (actx?: unknown) => service.sessionOf(actx),
      listSources: () => service.listSources(),
      subscribe: (listener) => service.subscribe(listener)
    }
    return wrappedInputTriggers
  }

  /**
   * T-626-72：`uiConversation` 按插件包一层，只包 `events.register`。
   *
   * 插件（dsh-cheso-design）直接调 `ctx.uiConversation.events.register(definition)`，
   * 没有 `ctx.effect`。注册进的是全局单例，所以卸载时只能由这里记账代撤。
   * 其余成员继续走原桩的「调用就抛人话」；包成 Proxy 保证 `DSH_STUB_MARK` 与
   * 其他探针原样透传，也不被门面误判成 Cordis Context。
   */
  let wrappedUiConversation: Record<string, unknown> | undefined
  const uiConversationFace = (): Record<string, unknown> | undefined => {
    if (wrappedUiConversation !== undefined) return wrappedUiConversation
    const raw = liveServices()['uiConversation']
    if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
    const rawEvents = (raw as Record<string, unknown>).events
    if (rawEvents === null || rawEvents === undefined || typeof rawEvents !== 'object') {
      wrappedUiConversation = raw as Record<string, unknown>
      return wrappedUiConversation
    }
    const eventsTarget = rawEvents as Record<string, unknown>
    const eventsFace = new Proxy(eventsTarget, {
      get(target, property) {
        if (property === 'register') {
          return (definition: unknown): (() => void) => {
            const register = Reflect.get(target, 'register', target)
            if (typeof register !== 'function') {
              throw new Error('uiConversation.events.register 不可用')
            }
            const dispose = (register as (d: unknown) => unknown).call(target, definition)
            if (typeof dispose === 'function') uiConversationDisposers.push(dispose as () => void)
            return typeof dispose === 'function' ? (dispose as () => void) : (): void => undefined
          }
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    wrappedUiConversation = new Proxy(raw as Record<string, unknown>, {
      get(target, property) {
        if (property === 'events') return eventsFace
        return Reflect.get(target, property, target)
      }
    })
    return wrappedUiConversation
  }

  const resolveHostService = (name: string): unknown => {
    // `slots` 只走座位（不带服务面）；`theme` 两者都有，T-430 起照服务表查。
    if (name === 'slots') return undefined
    if (name === 'uiConversation' || name.startsWith('uiConversation.')) {
      const face = uiConversationFace()
      if (face === undefined) return undefined
      if (name === 'uiConversation') return face
      let current: unknown = face
      for (const part of name.slice('uiConversation.'.length).split('.')) {
        if (current === null || current === undefined) return undefined
        if (typeof current !== 'object' && typeof current !== 'function') return undefined
        current = (current as Record<string, unknown>)[part]
      }
      return current
    }
    if (name === 'inputTriggers' || name.startsWith('inputTriggers.')) {
      const face = inputTriggersFace()
      if (face === undefined) return undefined
      if (name === 'inputTriggers') return face
      let current: unknown = face
      for (const part of name.slice('inputTriggers.'.length).split('.')) {
        if (current === null || current === undefined) return undefined
        if (typeof current !== 'object' && typeof current !== 'function') return undefined
        current = (current as Record<string, unknown>)[part]
      }
      return current
    }
    const table = liveServices()
    if (Object.prototype.hasOwnProperty.call(table, name)) return table[name]
    const dot = name.indexOf('.')
    if (dot < 0) return undefined
    let current: unknown = table[name.slice(0, dot)]
    for (const part of name.slice(dot + 1).split('.')) {
      if (current === null || current === undefined) return undefined
      if (typeof current !== 'object' && typeof current !== 'function') return undefined
      current = (current as Record<string, unknown>)[part]
    }
    return current
  }

  /**
   * 服务解析（T-435）：宿主自己那份优先，其次是**其他插件 `provide` 出来的**。
   *
   * 顺序不能反：`locale` / `theme` / `remote` 是供应侧，插件靠同名 provide 顶掉它
   * 比登天还难排查（「主题怎么变了」）。反过来，插件提供的名字（`market`、`remote.<ns>`）
   * 宿主表里本来就没有，所以先查宿主不会遮住任何东西。
   */
  const resolveService = (name: string): unknown => {
    const fromHost = resolveHostService(name)
    return fromHost === undefined ? resolveProvidedDshService(name) : fromHost
  }

  const guardBase: GuardEnvironment = {
    pluginId,
    injected,
    // 服务表只认宿主递进来的那份；`slots` 不走这里（它是座位，不是服务）。
    resolve: resolveService,
    // 门面拒绝会当场抛，抱到上面那个 catch 里统一上报 —— 这里再报一次就会变成同一个错报两回。
    reportFailure: () => undefined,
    theme,
    slots: slotSeat,
    allocatePriority: () => (priority += 1),
    trackDisposable: (dispose) => timerDisposers.push(dispose),
    // T-435：`ctx.provide` 的座位。重名冲突由服务表抛（点名两个插件），这里不吞错。
    provide: (name, value, check) => provideDshService(pluginId, name, value, check),
    ledger
  }

  /**
   * `ctx.inject(names, cb)` 的回调参数在 cordis 里仍是 **ctx 本身**，只保证 names 里的服务就位；
   * 不是「服务字典」。以前我们递字典，于是插件第一句 `ctx.effect(...)` 就成了
   * `ctx.effect is not a function`（client-resume-button 的 `applySurface` 正是这么死的，T-394 判据 4）。
   * 这里再造一个门面：声明位补上 inject 里点名的那几个，其余动词（effect / inject / slots …）照旧。
   */
  const lifecycleSeat: DshLifecycleSeat = createDshLifecycleSeat({
    resolve: (name) =>
      name === 'slots' ? slotSeat : name === 'theme' ? theme : resolveService(name),
    trackDisposable: (dispose) => timerDisposers.push(dispose),
    // T-435：别人 `provide` 上来时把挂着的 `ctx.inject` 叫醒（cordis 的活依赖图）。
    onServiceChange: subscribeDshProvided,
    composeScope: (_scope, names) =>
      guardContext({
        ...guardBase,
        injected: [...injected, ...names],
        lifecycle: lifecycleSeat
      }) as unknown as Record<string, unknown>
  })

  const guarded = guardContext({ ...guardBase, lifecycle: lifecycleSeat })

  try {
    const returned =
      typeof plugin === 'function' ? await plugin(guarded) : await plugin.apply(guarded)
    const cleanup = asCleanup(returned)
    if (cleanup !== null) ownDisposers.push(cleanup)
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  return {
    ok: true,
    pluginId,
    ledger,
    // T-484：只有 dsh 那一半有模块导出；legacy 产物只给 `plugin` 对象，没有注册表。
    ...(moduleExports === undefined ? {} : { exports: moduleExports }),
    dispose: (): void => {
      for (const dispose of [...ownDisposers, ...themeDisposers, ...timerDisposers]) dispose()
      ownDisposers.length = 0
      // T-395：插件忘调 registerSource 的 disposer 也不留账 —— 全局源表按插件撤回。
      for (const dispose of inputTriggerDisposers.splice(0)) dispose()
      // T-626-72：events.register 的 disposer 同理。
      for (const dispose of uiConversationDisposers.splice(0)) dispose()
      for (const dispose of bundleDisposers.splice(0)) dispose()
      themeDisposers.length = 0
      // T-435：插件忘保存 `provide` 的 disposer 也不留账 —— 服务表按插件整张撤。
      disposeDshProvidedServices(pluginId)
      input.styles.disposeAll(pluginId)
      disposePluginSlots(pluginId, slots)
      // T-396：座位账本跟着插件走；不销账的话「未实现」列表只涨不落。
      unimplementedSlots.forget(pluginId)
      // T-456：崩溃账同理 —— 卸载后再装，应当重新给一次机会。
      crashedSeats.forget(pluginId)
      inputTriggerLedger.forget(pluginId)
    }
  }
}
