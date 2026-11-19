/**
 * T-395：`ctx.inputTriggers` 服务 —— 让插件把 `/` 与 `@` 的补全源注册进我们的输入框。
 *
 * ## 为什么现在必须有
 *
 * `dsh-composer-ease`（市场里的「便捷输入框」）装上、装载、括号配对都生效了，
 * 但 `window.__DSE_TRIGGER_SOURCES__ === 0`。原因在它自己那段：
 *
 * ```js
 * ctx.inject(['inputTriggers'], scope => mountSources(scope && scope.inputTriggers))
 * // mountSources: if (!svc || typeof svc.registerSource !== 'function') return
 * ```
 *
 * 服务是 `undefined`，它安静返回。这是它自己的防御 —— 服务本来就该宿主提供。
 *
 * ## 契约面：只做两个方法，但两个都真做
 *
 * dsh 的契约在 `packages/client/ui-input-trigger/src/client/contract.ts`：
 *
 * - `registerSource(src)`：收源，`trigger + name` 重复要**抛**（dsh 语义），返回 disposer
 * - `sessionOf(actx)`：会话作用域控制器，随作用域销毁
 *
 * `InputTriggerSource` 还有 `candidates()` / `onPick()` 等字段，我们把源**原样收着**、
 * 一个字段都不改写：将来菜单接上了直接读同一份，不用二次迁移。
 *
 * ## 这一刀不假装菜单能用
 *
 * 我们的 composer 还没有 `/`、`@` 弹层。收下注册却什么也不说，就是 T-393 要治的静默失败：
 * 插件以为挂上了、用户看不到任何变化。所以每收一条都 `onRegister` 说一次实话，
 * 宿主把这句话写进日志与插件面板（「已注册 N 个补全源，壳还没有 / 与 @ 菜单，暂时不会弹」）。
 * 菜单 UI 另开一单 —— 那要把 dsh 的 `MenuView` 与 `matchSpace` / `matchEnter` 裁决接进来。
 */

/** 一条补全源。**除 `trigger` / `name` 外一律不解释、原样保留。** */
export interface DshInputTriggerSource {
  /** `'/'` 或 `'@'`（dsh 里就这两个）。 */
  trigger: string
  /** 源的名字，与 trigger 一起构成唯一键。 */
  name: string
  /** 同 trigger 下的排序，缺省按注册顺序。 */
  order?: number
  showGroupTitle?: boolean
  /** 候选、选中、词典…… 我们暂时不消费，但存着。 */
  [key: string]: unknown
}

/** `sessionOf` 返回的会话作用域控制器（最小面）。 */
export interface DshInputTriggerController {
  /** 当前可见的源（按 trigger + order 排好）。 */
  readonly sources: readonly DshInputTriggerSource[]
  subscribe: (listener: () => void) => () => void
  /** 让这个控制器失效；**不会**注销源（源归注册者所有）。 */
  dispose: () => void
}

export interface DshInputTriggersService {
  /** 注册一条源；`trigger + name` 已存在时**抛**（与 dsh 一致）。返回注销函数（幂等）。 */
  registerSource: (source: DshInputTriggerSource) => () => void
  /** 会话作用域控制器。`actx` 我们暂时用不上，签名保留以免插件按位置传参时对不上。 */
  sessionOf: (actx?: unknown) => DshInputTriggerController
  /** 全部源（快照，引用在变更时才换）。 */
  listSources: () => readonly DshInputTriggerSource[]
  /** 源集合变化时通知。 */
  subscribe: (listener: () => void) => () => void
}

export interface DshInputTriggersOptions {
  /** 每收一条时喊一声 —— 宿主拿它写日志 / 面板，把「注册了但菜单没接」说清楚。 */
  onRegister?: (source: DshInputTriggerSource, total: number) => void
}

interface Held {
  source: DshInputTriggerSource
  seq: number
}

const EMPTY: readonly DshInputTriggerSource[] = Object.freeze([])

function keyOf(source: DshInputTriggerSource): string {
  return `${source.trigger}\u0001${source.name}`
}

/** 排序：先 trigger，再 order（缺省 0），最后注册序 —— 稳定，不因 Map 插入顺序漂。 */
function sorted(list: readonly Held[]): readonly DshInputTriggerSource[] {
  if (list.length === 0) return EMPTY
  return Object.freeze(
    [...list]
      .sort((a, b) => {
        if (a.source.trigger !== b.source.trigger) return a.source.trigger < b.source.trigger ? -1 : 1
        const oa = typeof a.source.order === 'number' ? a.source.order : 0
        const ob = typeof b.source.order === 'number' ? b.source.order : 0
        if (oa !== ob) return oa - ob
        return a.seq - b.seq
      })
      .map((held) => held.source)
  )
}

export function createDshInputTriggers(options: DshInputTriggersOptions = {}): DshInputTriggersService {
  const held = new Map<string, Held>()
  const listeners = new Set<() => void>()
  let seq = 0
  let snapshot: readonly DshInputTriggerSource[] = EMPTY

  const publish = (): void => {
    snapshot = sorted([...held.values()])
    for (const listener of [...listeners]) listener()
  }

  const registerSource = (source: DshInputTriggerSource): (() => void) => {
    if (source === null || typeof source !== 'object') {
      throw new TypeError('inputTriggers.registerSource 需要一条源对象')
    }
    const trigger = typeof source.trigger === 'string' ? source.trigger.trim() : ''
    const name = typeof source.name === 'string' ? source.name.trim() : ''
    // 名字缺一项就没法定位候选是谁给的，也去不了重 —— 与其静默收下，不如当场说清。
    if (trigger === '' || name === '') {
      throw new TypeError('inputTriggers.registerSource 需要 trigger 与 name 两个非空字符串')
    }

    const key = keyOf({ trigger, name })
    if (held.has(key)) {
      // dsh 就是这么定的：重复注册是插件的错，不是宿主的。抛出来它自己会看见。
      throw new Error(`补全源已存在：${trigger}${name}`)
    }

    // 存规整过的 trigger/name（去空白），其余字段原样保留。
    const record: DshInputTriggerSource = { ...source, trigger, name }
    const entry: Held = { source: record, seq: seq++ }
    held.set(key, entry)

    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      // 只有当这个键当前还是自己这条时才删：注销后重新注册过别的，不能把它带走。
      if (held.get(key) === entry) {
        held.delete(key)
        publish()
      }
    }

    publish()
    options.onRegister?.(record, held.size)
    return dispose
  }

  const sessionOf = (): DshInputTriggerController => {
    const own = new Set<() => void>()
    let disposed = false
    const controller: DshInputTriggerController = {
      get sources() {
        return snapshot
      },
      subscribe(listener) {
        if (disposed) return () => undefined
        own.add(listener)
        listeners.add(listener)
        return () => {
          own.delete(listener)
          listeners.delete(listener)
        }
      },
      dispose() {
        if (disposed) return
        disposed = true
        // 控制器失效 = 它自己的订阅撤掉；源本身归注册者，不在这里注销。
        for (const listener of [...own]) listeners.delete(listener)
        own.clear()
      }
    }
    return controller
  }

  return {
    registerSource,
    sessionOf,
    listSources: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
