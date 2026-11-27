/**
 * T-385 刀 2：插件「浏览器半」的求值通道。
 *
 * ## 为什么要自己求值
 *
 * dsh 插件的浏览器半不是普通模块，而是**一段函数体**：它没有 import、没有 JSX，
 * 拿到的符号全从闭包参数里来（`React` / `console` / `styles` / `host`）。
 * 宿主侧只负责把源码读出来，真正让它「跑起来」的一步在渲染侧 —— 少了这一步，
 * 插件装了也只是一堆躺在磁盘上的字符串。
 *
 * ## 求值是可信代码级别
 *
 * `new Function` 拿到的是完整全局作用域，跟「沙箱」没有关系。我们的定位是自用、
 * 不对外分发（见 T-385 §四），所以不做进程级隔离；但**符号面必须收窄**：
 * 定时器、网络、`require` 这些东西一个都不给，改由「教学式报错」指路到正确座位。
 * 不是防恶意，是不让作者在第一行就写错方向。
 *
 * ## 失败绝不上抛
 *
 * 求值失败（语法错、抛异常、超时、返回了不是插件的东西）统统折成
 * `{ ok: false, reason }` 带 `pluginId` 返回 —— 一个插件写坏了不该让整个加载流程
 * 断在那里，面板要能同时显示「这个坏了」和「其它还在跑」。
 */

import type { PluginStyleRegistry } from '../plugins/style-registry'

/** 求值出来的插件形态，与 Cordis 的「函数式 / 对象式」两种写法对齐。 */
export interface ClientPluginModule {
  name?: string
  inject?: string[]
  apply: (ctx: unknown, config?: unknown) => unknown
}

export type ClientPluginLike = ClientPluginModule | ((ctx: unknown, config?: unknown) => unknown)

/** 求值结果。失败也返回，不抛 —— 调用方要能一条条列出来。 */
export type EvaluateOutcome =
  | { ok: true; pluginId: string; plugin: ClientPluginLike }
  | { ok: false; pluginId: string; reason: string }

/** 渲染侧拿不到、必须走宿主侧的东西，通过这个桥出去（`host.call`）。 */
export interface ClientHostBridge {
  call: (method: string, args?: unknown) => Promise<unknown>
}

/** 闭包里能被插件直接拿到的符号。缺省值都指向「报错指路」，不给就悄悄变 undefined。 */
export interface ClientSymbolSeat {
  React?: unknown
  styles?: { insert: (css: string) => () => void }
  host?: ClientHostBridge
}

const DEFAULT_TIMEOUT_MS = 3000

/**
 * 被收走的浏览器全局。每一条都写清「该去哪」，因为这里抛的错会被作者原样看到，
 * 一句 `setTimeout is not a function` 只能让人去乱试。
 */
const REDIRECTS: Readonly<Record<string, string>> = {
  setTimeout: '定时器请通过 ctx 的 `timer` 服务；React 里放在 useEffect 的事件/副作用中。',
  setInterval: '定时器请通过 ctx 的 `timer` 服务；React 里放在 useEffect 的事件/副作用中。',
  clearTimeout: '定时器请通过 ctx 的 `timer` 服务；React 里放在 useEffect 的事件/副作用中。',
  clearInterval: '定时器请通过 ctx 的 `timer` 服务；React 里放在 useEffect 的事件/副作用中。',
  fetch: '网络属于宿主半：让宿主侧注册处理器，再用 host.call(method, args) 取结果。',
  require: '这里不能 import。React 从闭包参数拿，其余走 ctx 服务或 host.call。'
}

/** 每次求值现造一套陷阱，避免插件改掉共享对象影响下一次。 */
function closureTraps(): Record<string, () => never> {
  const traps: Record<string, () => never> = {}
  for (const [name, redirect] of Object.entries(REDIRECTS)) {
    traps[name] = (): never => {
      throw new Error(`${name} 在插件的浏览器半里不可用 —— ${redirect}`)
    }
  }
  return traps
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把 registry 收成一个 `styles.insert(css)` 座位，来源钉死为当前插件。 */
export function createStyleSeat(
  registry: PluginStyleRegistry,
  pluginId: string
): { insert: (css: string) => () => void } {
  return {
    insert: (css: string): (() => void) => {
      if (typeof css !== 'string') throw new Error('styles.insert(css) 需要 CSS 字符串')
      return registry.insertStyle(pluginId, css)
    }
  }
}

/** 返回的是不是能 mount 的插件：函数，或带 `apply` 的对象。 */
export function isClientPlugin(value: unknown): value is ClientPluginLike {
  if (typeof value === 'function') return true
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { apply?: unknown }).apply === 'function'
  )
}

/**
 * 求值一个插件的浏览器半。
 *
 * @param pluginId 归属插件。写进日志与 `styles` 座位，也是失败原因里的定位线索。
 * @param source   插件源码：一段返回插件的 async 函数体。
 * @param seat     插件拿得到的符号。缺的项会被替换成「指路报错」，不是静默 undefined。
 * @param timeoutMs 求值超时。真跑飞的代码取消不了，但至少不把加载流程永久挂住。
 */
export async function evaluateClientHalf(input: {
  pluginId: string
  source: string
  seat?: ClientSymbolSeat
  timeoutMs?: number
  /** 镜像插件的 console.error，接进加载报告。 */
  onError?: (message: string) => void
}): Promise<EvaluateOutcome> {
  const { pluginId, source } = input
  const seat = input.seat ?? {}
  const traps = closureTraps()

  // 参数顺序对齐 dsh，让「照 dsh 写的插件」直接能跑。
  const parameters = ['React', 'console', 'styles', 'host', ...Object.keys(traps), 'process', 'Buffer']

  let closure: (...args: unknown[]) => Promise<unknown>
  try {
    closure = new Function(
      ...parameters,
      `return (async () => {\n${source}\n})()`
    ) as (...args: unknown[]) => Promise<unknown>
  } catch (error) {
    // 语法错在宿主侧就该被拦下；走到这里是引擎差异，报错要能自己解释清楚。
    return {
      ok: false,
      pluginId,
      reason: `浏览器半在本引擎里解析失败：${errorText(error)}。浏览器半是纯 JavaScript（无 JSX、无 TypeScript），建元素请用 React.createElement。`
    }
  }

  const consoleSeat = taggedConsole(pluginId, input.onError)
  const hostSeat: ClientHostBridge = seat.host ?? {
    call: async (): Promise<never> => {
      throw new Error('host.call 未接线：宿主侧还没有为这个插件注册处理器。')
    }
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`求值超过 ${timeoutMs}ms 未返回 —— 浏览器半顶层不要放死循环或长等待。`))
    }, timeoutMs)
  })

  try {
    const returned = await Promise.race([
      closure(
        seat.React,
        consoleSeat,
        seat.styles,
        hostSeat,
        ...Object.values(traps),
        undefined, // process：保持 `typeof process` 探测安全
        undefined // Buffer
      ),
      timeout
    ])
    if (!isClientPlugin(returned)) {
      return {
        ok: false,
        pluginId,
        reason:
          returned === undefined
            ? '浏览器半返回了 undefined —— 是不是漏了 return？\n  ✓ return (ctx) => { … }\n  ✓ return { name, inject: [\'slots\'], apply(ctx) { … } }'
            : '浏览器半必须 return 一个插件：函数，或带 apply(ctx) 的对象。'
      }
    }
    return { ok: true, pluginId, plugin: returned }
  } catch (error) {
    return { ok: false, pluginId, reason: errorText(error) }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 带插件标签的 console：错误额外镜像给加载报告，普通输出只进控制台。 */
function taggedConsole(pluginId: string, onError?: (message: string) => void): Console {
  const tag = `[plugin:${pluginId}]`
  const forward =
    (level: 'log' | 'info' | 'warn' | 'error' | 'debug') =>
    (...args: unknown[]): void => {
      console[level](tag, ...args)
      if (level !== 'error' || !onError) return
      onError(args.map(errorText).join(' ').slice(0, 500))
    }
  return {
    ...console,
    log: forward('log'),
    info: forward('info'),
    warn: forward('warn'),
    error: forward('error'),
    debug: forward('debug')
  }
}
