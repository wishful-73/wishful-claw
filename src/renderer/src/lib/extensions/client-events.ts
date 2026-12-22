/**
 * T-430 —— dsh 客户端事件的最小总线。
 *
 * 为什么需要它：官方插件把「主题变了」当事件用 —— `dshmarket` 的 client 半就是
 * `subscribe: (cb) => ctx.on("theme/change", cb)`。我们以前把 `ctx.on` 一律拒绝
 * （`guard.ts` 的 `UNWIRED_VERBS`），理由是「没有 cordis 事件图，假装支持等于骗插件」。
 * 这个理由对**我们从不发出的事件**成立，对**我们自己会发的事件**不成立：
 * 主题变化是我们自己观察到的事实，转告插件是诚实，不是假装。
 *
 * 因此口径分两档：
 * 1. 名单内（`EMITTED_CLIENT_EVENTS`）—— 真接线，宿主每次变化都发；
 * 2. 名单外 —— 照旧不假装：调用方拿到一个「永不触发的 disposer」，并在账本/日志里留一句。
 */

/** 我们会主动发出的事件名（有变化就发，不是空头承诺）。 */
export const EMITTED_CLIENT_EVENTS = [
  'theme/change',
  // T-496：dsh 的 agent 生命周期四条。契约按 dsh-composer-plus@1.36.0 的 handler
  // 解构取证（{agent,status} / {agent} / {agent} / {agent,message}），发射点收在
  // lib/extensions/agent-events.ts；四条的 payload 都不许在别处另造。
  'agent/created',
  'agent/status',
  'agent/disposed',
  'agent/inbox/inserted'
] as const

export type EmittedClientEvent = (typeof EMITTED_CLIENT_EVENTS)[number]

type ClientEventListener = (payload: unknown) => void

const listeners = new Map<string, Set<ClientEventListener>>()

/** 事件名是否在「我们真的会发」的名单里。 */
export function isEmittedClientEvent(name: string): name is EmittedClientEvent {
  return (EMITTED_CLIENT_EVENTS as readonly string[]).includes(name)
}

/**
 * 订阅一个事件，返回取消订阅函数。
 *
 * 名单外不做拦截 —— 判断交给调用方（guard 需要区分「接线」与「如实拒绝」两种话术）。
 */
export function onDshClientEvent(name: string, listener: ClientEventListener): () => void {
  let bucket = listeners.get(name)
  if (bucket === undefined) {
    bucket = new Set()
    listeners.set(name, bucket)
  }
  bucket.add(listener)
  return (): void => {
    const current = listeners.get(name)
    if (current === undefined) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(name)
  }
}

/** 发一次事件。监听方自己抛错不影响其它订阅方，也不影响发事件的那条链路。 */
export function emitDshClientEvent(name: string, payload: unknown): void {
  const bucket = listeners.get(name)
  if (bucket === undefined) return
  for (const listener of Array.from(bucket)) {
    try {
      listener(payload)
    } catch (error) {
      console.warn(`[dsh-events] ${name} 的一个监听方抛错：`, error)
    }
  }
}

/** 当前某事件的监听数（诊断 / 判据用：卸载后必须回到 0）。 */
export function countDshClientEventListeners(name: string): number {
  return listeners.get(name)?.size ?? 0
}

/** 全部事件名与监听数（面板 / 诊断用）。 */
export function listDshClientEventListeners(): Array<{ event: string; listeners: number }> {
  return Array.from(listeners.entries()).map(([event, bucket]) => ({ event, listeners: bucket.size }))
}

/** 仅供测试：清空所有监听。 */
export function resetDshClientEventsForTests(): void {
  listeners.clear()
}
