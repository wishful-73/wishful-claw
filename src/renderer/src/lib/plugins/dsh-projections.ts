/**
 * T-394 刀 B：dsh 座位组件标准 props 里的 `useProjection(key, select?)`。
 *
 * ## 它是什么
 *
 * dsh 的会话投影（session projection）是宿主把会话状态折叠成一份给插件看的只读视图：
 * 插件组件里写 `const plan = useProjection('plan', (p) => p?.active === true)`。
 * `conversation.input.right` 这类座位在 dsh 的 `standardProps` 里都列着 `useProjection`，
 * 所以不给它，插件要么报 `props.useProjection is not a function`，要么（`client-resume-button`
 * 就是这样）永远拿到 undefined，按钮于是永远不显示 —— 看起来像「装好了没效果」。
 *
 * ## 这里为什么只是一张快照表
 *
 * 我们还没有 dsh 那套 projection 注册表（那在 host 半，要 `sessionProjections` 服务）。
 * 所以这一层只做**已实现的那几个 key**，由应用层 `provideDshProjections` 注入：
 * 读出来是真是假由应用层决定，本文件不编任何默认值 —— 没实现就是 `undefined`，
 * 与 dsh 里「这个投影不存在」完全同形。
 *
 * ## 为什么要按签名去重
 *
 * 数据源（聊天 store）每帧都可能动。不过滤的话，插件会按流式帧重渲染 —— 这正是
 * T-393 刀 3 在 `sessions.list` 上踩过的坑，同一套处理。
 */

export type DshProjectionSnapshot = Record<string, unknown>

export interface DshProjectionsInput {
  /** 现算一份快照：`{ resumeButton: { pending }, … }`。 */
  read: () => DshProjectionSnapshot
  /** 数据源变了就叫一声；不传就只能靠调用方自己 `refreshDshProjections()`。 */
  subscribe?: (listener: () => void) => () => void
}

let input: DshProjectionsInput | null = null
let detach: (() => void) | null = null
let snapshot: DshProjectionSnapshot = {}
/** 上一次快照的签名 —— 只有真的变了才通知，避免流式帧把插件刷爆。 */
let signature = ''
let revision = 0
const listeners = new Set<() => void>()

/** 重算快照；签名没变就什么都不做。 */
export function refreshDshProjections(): void {
  if (input === null) return
  const next = input.read() ?? {}
  const nextSignature = JSON.stringify(next)
  if (nextSignature === signature) return
  signature = nextSignature
  snapshot = next
  revision += 1
  for (const listener of [...listeners]) listener()
}

/** 应用层注入投影源（启动时一次）。 */
export function provideDshProjections(next: DshProjectionsInput): void {
  detach?.()
  input = next
  signature = ''
  snapshot = {}
  detach = next.subscribe?.(refreshDshProjections) ?? null
  refreshDshProjections()
}

export function subscribeDshProjections(listener: () => void): () => void {
  listeners.add(listener)
  return (): void => {
    listeners.delete(listener)
  }
}

/** 单调递增版本号 —— `useSyncExternalStore` 的快照只能是稳定标量。 */
export function dshProjectionRevision(): number {
  return revision
}

/** 某个 key 的当前值；没有就是 `undefined`（不编默认值）。 */
export function readDshProjection(key: string): unknown {
  return Object.prototype.hasOwnProperty.call(snapshot, key) ? snapshot[key] : undefined
}

/** 测试用：退回「什么都没注入」。 */
export function resetDshProjections(): void {
  detach?.()
  detach = null
  input = null
  snapshot = {}
  signature = ''
  revision += 1
  for (const listener of [...listeners]) listener()
}
