/**
 * T-385 刀 3：插件 `apply(ctx)` 拿到的那个 ctx 是**白名单门面**，不是真 ctx。
 *
 * ## 这一层挡的是什么
 *
 * 插件的浏览器半是纯 JS、拿到的是完整全局作用域，所以「不给它什么」只能靠参数面。
 * ctx 是唯一会主动递过去的活对象 —— 如果直接把宿主 ctx 交出去，插件能 `provide` 假服务、
 * 能读到别家的实例、能把自己的主题层盖成别人的名字。挡住的代价很小，破了就是「怎么调都不对，
 * 而且找不到是谁干的」。
 *
 * ## 三件必须拒绝的事
 *
 * 1. **没声明就取服务** —— 取到了说明这套声明形同虚设，插件卸载时也不知道该等谁；
 * 2. **拿宿主 Context** —— 服务返回值里带 Cordis `Context` 特征的一律拒，只许走自己那份 ctx；
 * 3. **冒充别家的主题来源** —— `theme.overrideTokens` 的 source 被**强制替换**成当前 pluginId，
 *    插件写什么都一样，它只能盖自己那一层。
 *
 * ## 这不是安全边界
 *
 * 插件仍是「可信代码」级别（T-385 §四）。这层是 API 纪律：让作者在第一行就写对方向，
 * 并且让越权在日志里点到具体包名，而不是变成一堆「莫名其妙没生效」。
 */

import { isEmittedClientEvent, onDshClientEvent } from './client-events'
import { DSH_STUB_MARK } from '../plugins/dsh-ui-conversation'

/** 定时器动词。要用这些，插件必须声明 `inject: ['timer']`。 */
const TIMER_VERBS = new Set(['timeout', 'interval', 'setTimeout', 'setInterval'])

/** 生命周期动词：由宿主递进来的座位实现（T-391 刀 2），不给就回到拒绝。 */
export interface LifecycleSeat {
  effect: (fn: () => unknown, label?: string) => () => void
  inject: (names: readonly string[], callback: (scope: Record<string, unknown>) => unknown) => () => void
}

/** 防抖/节流：dsh 有，我们还没接 —— 报「未实现」比给个假套子强。 */
const UNBUILT_VERBS = new Set(['throttle', 'debounce'])

/**
 * 生命周期动词里**还没接线**的那些。
 *
 * `effect` / `inject` 走 `lifecycle` 座位（T-391 刀 2）；
 * `on` / `once` 自 T-430 改走事件名单（`client-events.ts`）：名单内（`theme/change`）真接线，
 * 名单外仍是「能装、不会响」并留一行账 —— 与直接抛相比，抛会把整块插件带崩，
 * 而「订了个我们永远不发的事件」本身不是错误。
 *
 * `provide` 自 T-435 起**真接线**（见 `plugins/dsh-service-provide.ts`）：官方市场插件第一句就是
 * `if (typeof ctx.provide === "function") ctx.provide("market", …)`，以前我们返回一个会抛的函数，
 * 于是它以为能挂、一挂就崩，整个市场界面 mounting failed。现在的口径是二选一、不许含糊：
 * 宿主递了注册座位就真注册；没递就让 `ctx.provide` 是 `undefined`，插件自己会跳过。
 */

/** 事件动词：`on` / `once` 共用一条接线路径（`once` 只是包一层自摘）。 */
const EVENT_VERBS = new Set(['on', 'once'])

/**
 * `ctx.theme` 的最小面：座位（T-383 的覆盖层）+ 服务（T-430 的读写入口）。
 *
 * 两者共用一个对象：插件拿 `ctx.theme` 只有这一份 —— 否则「座位上的覆盖」与
 * 「服务里的快照」会各活一份，插件改完主题读到的还是旧值。
 */
export interface ThemeSeat {
  overrideTokens: (source: string, tokens: Record<string, unknown>) => unknown
  /** 当前不可变快照（dsh `ThemeRuntime.getTheme`）。没有就不放行 —— 不造空实现。 */
  getTheme?: () => unknown
  /** 写主题偏好（dsh `ThemeRuntime.setTheme`）。 */
  setTheme?: (id: string) => void
  /** 可覆盖 token 的自描述表；dsh 的 `ThemeRuntime.exportInspectTokens`。 */
  exportInspectTokens?: () => readonly unknown[]
}

/** `slots.register` 的最小面（T-386 落真实实现，这里只定形）。 */
export interface SlotSeat {
  register: (options: Record<string, unknown>, component: unknown) => () => void
  spec?: (name: string) => { kind?: string } | undefined
  /**
   * dsh 的 `slots.inject(key, callback)`：座位存在时跑 callback，返回可撤的 dispose。
   *
   * 市场 ui 插件几乎全靠它（`ctx.slots.inject('conversation.input.right', …)`），
   * 而且会先 `typeof slots.inject === 'function'` 探一下 —— 所以这里必须有，
   * 不能只在 createSlotSeat 里偷偷多一个。
   */
  inject?: (key: string, callback: () => unknown) => () => void
}

export interface GuardEnvironment {
  /** 归属插件：所有拒绝信息与主题来源都用它。 */
  pluginId: string
  /** 插件自己声明的服务名。 */
  injected: readonly string[]
  /** 服务解析。返回 undefined 表示宿主没提供。 */
  resolve: (name: string) => unknown
  /** 越权上报（带 pluginId）。抛之前调，日志里才点得到名。 */
  reportFailure: (error: Error, pluginId: string) => void
  /** 主题座位。给了才允许 `ctx.theme`。 */
  theme?: ThemeSeat
  /** 插槽座位。给了才允许 `ctx.slots`。 */
  slots?: SlotSeat
  /** 影子优先级分配（T-386）。同 key 后注册者胜。 */
  allocatePriority?: () => number
  /** 插槽注册账本（T-386 市场要用它说「这个插件占了哪些座」）。 */
  ledger?: Array<{ slot: string; priority: number | undefined }>
  /** 定时器句柄托给宿主记账 —— 插件常常不保存返回的 dispose，卸载时得有人收。 */
  trackDisposable?: (dispose: () => void) => void
  /** 生命周期座位（`ctx.effect` / `ctx.inject`）。给了才允许这两个动词。 */
  lifecycle?: LifecycleSeat
  /**
   * 服务注册座位（T-435）：`ctx.provide(name, value, check?)` 落进渲染侧服务图。
   * 不给就没有 `ctx.provide` 这个动词（返回 `undefined`，插件探测后自己跳过）。
   */
  provide?: (name: string, value: unknown, check?: () => boolean) => () => void
}

/** 门面扮演的 ctx。只保证这几个成员，其余读取一律拒绝。 */
export interface GuardedContext {
  get: (name: string) => unknown
  [key: string]: unknown
}

function reject(env: GuardEnvironment, message: string): never {
  const error = new Error(`[plugin:${env.pluginId}] ${message}`)
  env.reportFailure(error, env.pluginId)
  throw error
}

/**
 * Cordis `Context` 特征：有 `plugin` / `provide` / `get` 三个函数。
 * 不 import 真实类 —— 渲染侧没有 cordis 依赖，也不该为了一个 `instanceof` 把它拉进来。
 *
 * T-453：先认本壳桩的标记。`uiConversation` 桩对任何属性都返回函数，三件套天然凑齐，
 * 不先排除就会把「我们自己发的桩」误判成「宿主 Context」，插件在激活阶段就被拒。
 */
export function looksLikeContext(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const probe = value as Record<string, unknown>
  if ((probe as Record<symbol, unknown>)[DSH_STUB_MARK] === true) return false
  return (
    typeof probe.plugin === 'function' &&
    typeof probe.provide === 'function' &&
    typeof probe.get === 'function'
  )
}

/** 服务返回值里一旦出现 Context 就拒，别让插件顺着它摸到别家的 fiber。 */
function denyContext(env: GuardEnvironment, value: unknown, service: string): unknown {
  if (looksLikeContext(value)) {
    // T-453：以前这句把「我们自己发的 uiConversation 桩」也说成 Cordis Context，
    // 排查方向被指到插件身上。现在说清拦的是什么、遇到误报该查哪里。
    reject(
      env,
      `服务 "${service}" 返回了宿主的 Cordis Context，门面不转发（顺着它能摸到别家的 fiber）。` +
        `请只用自己那份 ctx 和你声明过的服务；如果你没这么干，那这是本壳的桩没打 DSH_STUB_MARK。`
    )
  }
  return value
}

/** 通用服务转发：方法照常调，返回值过一遍 Context 检查。 */
function guardedService(env: GuardEnvironment, service: object, name: string): unknown {
  const check = (result: unknown): unknown =>
    result instanceof Promise
      ? result.then((resolved) => denyContext(env, resolved, name))
      : denyContext(env, result, name)

  return new Proxy(service, {
    // 服务自己就是函数时（`tools: () => …`），调用不经过 get trap，得单独挡。
    apply(target, thisArg, args: unknown[]): unknown {
      return check(Reflect.apply(target as unknown as (...a: unknown[]) => unknown, thisArg, args))
    },
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target)
      if (typeof value !== 'function') return denyContext(env, value, name)
      return (...args: unknown[]): unknown =>
        check(Reflect.apply(value, target, args))
    }
  })
}

/**
 * 主题面：source 被**强制**换成当前 pluginId；服务方法（T-430）原样转发，其余仍拒。
 *
 * dsh 的注释说得准 ——「两个参数形状保留，source 的值被替换，永不被信任」。
 * 保留两参是为了让照 dsh 文档写的插件不用改，而不是给它选择权。
 *
 * 服务成员白名单写死：`getTheme` / `setTheme` / `exportInspectTokens`。
 * 不把整个对象透出去的原因与 §一 相同 —— 透出去插件就拿得到我们自己的额外字段。
 */
const THEME_SERVICE_MEMBERS = new Set(['getTheme', 'setTheme', 'exportInspectTokens'])

/**
 * 反射键：**不是服务成员**，是 React / 引擎摸对象时会顺手读的那几个。
 *
 * T-433 的真凶：插件把 `ctx.theme` 丢进 `useEffect` 依赖，React 19 dev 的
 * `logComponentEffect` → `addObjectToProperties` 会反射 `$$typeof` 这类键来拼日志；
 * 门面当时一律 `reject()` 抛错，异常落在 commit 阶段，把整棵子树后续更新打断 ——
 * 表现就是「插件中心弹窗点什么都不动」，控制台里只有一行 `ctx.theme.$$typeof 不在主题面里`。
 *
 * 所以这几个键返回**真值或 undefined**，不抛。`then` 尤其要紧：抛错会让 `await ctx` 直接炸。
 */
const REFLECTED_KEYS = new Set([
  '$$typeof',
  'then',
  'toJSON',
  'toString',
  'valueOf',
  'constructor',
  'nodeType',
  'length',
  'name',
  'inspect'
])

function guardedTheme(env: GuardEnvironment, theme: ThemeSeat): unknown {
  return new Proxy(theme, {
    get(target, prop) {
      // 反射键（含 symbol）放行：抛在这里会打断插件的 commit（T-433）。
      if (typeof prop !== 'string' || REFLECTED_KEYS.has(prop)) return Reflect.get(target, prop, target)
      if (prop !== 'overrideTokens') {
        if (!THEME_SERVICE_MEMBERS.has(prop)) {
          return reject(
            env,
            `ctx.theme.${String(prop)} 不在主题面里。可用：overrideTokens / getTheme / setTheme / exportInspectTokens。`
          )
        }
        const value: unknown = Reflect.get(target, prop, target)
        if (typeof value !== 'function') {
          // 宿主只递了座位、没递服务（隔离测试里就是这样）：如实说，别漏出 undefined 让插件自己 TypeError。
          return reject(env, `ctx.theme.${prop} 宿主这次没提供（只递了覆盖座位）。`)
        }
        return (...args: unknown[]): unknown =>
          denyContext(env, Reflect.apply(value, target, args), 'theme')
      }
      return (source: unknown, tokens: unknown): unknown => {
        if (tokens === undefined && source && typeof source === 'object') {
          return reject(
            env,
            'theme.overrideTokens(source, tokens) 要两个参数；source 会被替换成你的插件 id，' +
              '所以第一个参数随便传一个字符串：overrideTokens("mine", { "--app-…": "..." })'
          )
        }
        const dispose = target.overrideTokens(env.pluginId, (tokens ?? {}) as Record<string, unknown>)
        return dispose
      }
    }
  })
}

/** 插槽座位：强制分优先级 + 记进账本，其余转发。 */
function guardedSlots(env: GuardEnvironment, slots: SlotSeat): unknown {
  return new Proxy(slots, {
    get(target, prop) {
      if (prop !== 'register') {
        const value: unknown = Reflect.get(target, prop, target)
        if (typeof value !== 'function') return denyContext(env, value, 'slots')
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args)
      }
      return (rawOptions: unknown, component: unknown): unknown => {
        if (!rawOptions || typeof rawOptions !== 'object') {
          return reject(env, 'slots.register(options, component) 需要一个带 name 的 options 对象')
        }
        const options = { ...(rawOptions as Record<string, unknown>) }
        const slot = options.name
        if (typeof slot !== 'string' || slot.length === 0) {
          return reject(env, 'slots.register 的 options.name 必须是非空字符串')
        }
        // 链式座（自己选胜者）不参与优先级排序，其余统一由宿主分配。
        const kind = env.slots?.spec?.(slot)?.kind
        const priority = kind === 'chain' ? options.priority : env.allocatePriority?.()
        if (priority !== undefined) options.priority = priority
        const dispose = target.register(options, component)
        env.ledger?.push({ slot, priority: priority as number | undefined })
        return dispose
      }
    }
  })
}

/** 定时器座位：映射到页面定时器，返回 dispose（插件卸载时由调用方统一撤）。 */
function timerVerb(verb: string, args: unknown[]): unknown {
  const [fn, ms] = args as [() => void, number]
  if (verb === 'interval' || verb === 'setInterval') {
    const id = setInterval(fn, ms)
    return (): void => clearInterval(id)
  }
  const id = setTimeout(fn, ms)
  return (): void => clearTimeout(id)
}

/**
 * 造门面。
 *
 * 读取顺序写死：先看动词（`get` 与定时器），再看服务；服务必须**在 inject 里声明过**。
 * 顺序错了就会出现「没声明也能取到」，那 inject 就只是个装饰。
 */
export function guardContext(env: GuardEnvironment): GuardedContext {
  const declared = new Set(env.injected)
  /** 已经为哪些「宿主不发的事件名」留过一次账 —— 同一上下文不重复刷屏。 */
  const warnedEvents = new Set<string>()

  const readService = (name: string, requireDeclaration: boolean): unknown => {
    if (requireDeclaration && !declared.has(name)) {
      if (env.resolve(name) !== undefined) {
        return reject(
          env,
          `服务 "${name}" 没有在你的插件里声明。请返回对象式插件并写 inject: ["${name}", …]，` +
            '这样运行时装不上时它会挂起等待，而不是悄悄拿到 undefined。'
        )
      }
      return reject(
        env,
        `ctx 不暴露 "${name}"。可用：ctx.get / 定时器动词（需 inject: ["timer"]）/ ` +
          '以及 inject 里声明过的服务（slots、theme 是常用的两个）。框架内部结构一律不给。'
      )
    }
    const service = denyContext(env, env.resolve(name), name)
    // 特殊座位先接：它们不从服务表里来，而是宿主亲手递过来的那份（来源/优先级要控）。
    if (name === 'slots' && env.slots) return guardedSlots(env, env.slots)
    if (name === 'theme' && env.theme) return guardedTheme(env, env.theme)
    if (!service || (typeof service !== 'object' && typeof service !== 'function')) return service
    return guardedService(env, service as object, name)
  }

  return new Proxy({} as GuardedContext, {
    get(_target, prop) {
      if (prop === 'get') return (name: string): unknown => readService(name, false)
      if (typeof prop !== 'string') return undefined
      // 与 `guardedTheme` 同一口径：`ctx.$$typeof` / `ctx.then` 是反射，不是服务名（T-433）。
      if (REFLECTED_KEYS.has(prop)) return undefined
      // T-435：服务注册。没座位 → 这个动词不存在（不是「存在但会抛」）。
      if (prop === 'provide') {
        if (env.provide === undefined) return undefined
        return (name: unknown, value?: unknown, check?: unknown): unknown => {
          if (typeof name !== 'string' || name.length === 0) {
            return reject(env, 'ctx.provide(name, value) 的服务名必须是非空字符串')
          }
          if (check !== undefined && typeof check !== 'function') {
            return reject(env, 'ctx.provide 的第三个参数是可选的可用性谓词（函数），不是别的。')
          }
          const dispose = env.provide?.(name, value, check as (() => boolean) | undefined)
          if (typeof dispose === 'function') env.trackDisposable?.(dispose)
          return dispose ?? ((): void => undefined)
        }
      }
      // T-430：事件动词走名单 —— 名单内真接线，名单外「能装、不会响」并留一行账。
      if (EVENT_VERBS.has(prop)) {
        return (name: unknown, listener: unknown): unknown => {
          if (typeof name !== 'string' || name.length === 0) {
            return reject(env, `ctx.${prop}(name, listener) 的事件名必须是非空字符串。`)
          }
          if (typeof listener !== 'function') {
            return reject(env, `ctx.${prop}(${name}, listener) 的 listener 必须是函数。`)
          }
          if (!isEmittedClientEvent(name)) {
            if (!warnedEvents.has(name)) {
              warnedEvents.add(name)
              console.warn(
                `[dsh-events] ${env.pluginId} 订了「${name}」，宿主目前不发这个事件 —— 能装上，但永远不会响。`
              )
            }
            return (): void => undefined
          }
          const handler = listener as (payload: unknown) => void
          let off: (() => void) | undefined
          const wrapped =
            prop === 'once'
              ? (payload: unknown): void => {
                  off?.()
                  handler(payload)
                }
              : handler
          off = onDshClientEvent(name, wrapped)
          // 插件常不保存返回值，卸载时得由我们撤；不撤就是每次重装多一份监听。
          env.trackDisposable?.(off)
          return off
        }
      }
      if (UNBUILT_VERBS.has(prop)) {
        return (): never =>
          reject(env, `ctx.${prop} 还没实现，先用 ctx.timeout / ctx.interval（需 inject: ["timer"]）自己包。`)
      }
      if (TIMER_VERBS.has(prop)) {
        return (...args: unknown[]): unknown => {
          if (!declared.has('timer')) {
            return reject(env, `ctx.${prop} 需要先声明 inject: ["timer"]。`)
          }
          const dispose = timerVerb(prop, args)
          if (typeof dispose === 'function') env.trackDisposable?.(dispose as () => void)
          return dispose
        }
      }
      // 生命周期：宿主递了座位才接线，否则仍然是「未接线」。
      if (prop === 'effect') {
        if (env.lifecycle === undefined) {
          return (): never => reject(env, 'ctx.effect 在渲染侧还没接线（宿主没提供生命周期座位）。')
        }
        return (fn: () => unknown, label?: string): unknown => env.lifecycle?.effect(fn, label)
      }
      if (prop === 'inject') {
        if (env.lifecycle === undefined) {
          // dsh 插件写的是 `ctx.inject?.(...)` —— 没这个动词时它们会安静跳过可选服务。
          // 所以这里返回 undefined 而不是拒绝：缺的是可选服务，不是权限。
          return undefined
        }
        return (names: readonly string[], callback: (scope: Record<string, unknown>) => unknown): unknown => {
          if (!Array.isArray(names)) {
            return reject(env, 'ctx.inject(names, callback) 的第一个参数必须是服务名数组')
          }
          return env.lifecycle?.inject(names, callback)
        }
      }
      return readService(prop, true)
    },
    set(_target, prop) {
      return reject(env, `ctx 是只读的，不能写 "${String(prop)}"。`)
    },
    has(_target, prop) {
      return (
        prop === 'get' ||
        (prop === 'provide' && env.provide !== undefined) ||
        (typeof prop === 'string' &&
          ((TIMER_VERBS.has(prop) || UNBUILT_VERBS.has(prop)) && declared.has('timer') ||
            prop === 'effect' ||
            prop === 'inject' ||
            EVENT_VERBS.has(prop) ||
            declared.has(prop)))
      )
    }
  })
}
