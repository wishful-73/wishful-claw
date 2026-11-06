/**
 * T-103：切换会话时回收「不在当前视窗里的会话」的消息窗口。
 *
 * ## 为什么需要
 *
 * 渲染层的 `Session.messages` 是**每个会话各自一份**的常驻数组：切走不清、切回也不重建
 * （`loadRecentSessionMessages` 见 `messagesLoaded && messages.length > 0` 直接返回）。
 * 单会话内部有界（发消息时按 `maxResidentTurns` 收缩，见 session-slice），但**会话数没有界**：
 * 逛一圈侧边栏的 N 个会话，就把这 N 个窗口全留在堆上。窗口里带 base64 截图时，
 * 一个会话几 MB 是常态 —— 「只涨不降」的观感主要来自这里，而不是某个单点泄漏。
 *
 * ## 判据放在纯函数里
 *
 * 淘汰规则一旦掺进 `set()` 的 immer 事务就没法单测。这里把「谁该被回收」抽成
 * 纯函数：输入会话列表 + 最近访问队列 + 当前会话，输出会话 id 列表。store 只负责
 * 按结果清空字段，可测的部分与不可测的部分彻底分开
 * （同 S-276 把轮次判据抽成 `turn-window.ts` 的做法）。
 *
 * ## 三条豁免
 *
 * 1. **当前会话**永不回收 —— 它正在被渲染。
 * 2. **`isRuntimeResident`** 永不回收 —— 这类会话的消息只存在于内存（本进程内产生的），
 *    清掉之后 `loadRecentSessionMessages` 会因为它仍带驻留标记而提前返回，界面直接空白。
 * 3. **本来就没加载的会话**（`messages` 空）不用回收 —— 回收它们是空操作，
 *    列出来只会让调用方多做一次无用的 set。
 */

/**
 * 常驻消息窗口的会话数上限（含当前会话）。
 *
 * 取 3 而不是 1：来回切两个会话是最高频的动作（对照、抄代码），回收得太激进会让每次
 * 切回都重新拉库、重建列表，滚动位置也跟着丢。3 够覆盖「A/B 对照 + 一个刚才看过的」，
 * 同时把上限压到单会话窗口体量的三倍。
 */
export const MAX_RESIDENT_SESSION_WINDOWS = 3

/** 淘汰判据只需要这几个字段，不复用 `Session` —— 免得测试为了造一个会话要拼 40 个字段。 */
export interface MessageWindowCandidate {
  id: string
  messages?: readonly unknown[] | null
  isRuntimeResident?: boolean
}

/**
 * 把 `sessionId` 记为「最近访问」，返回新的队列（MRU 在前，长度封顶 `keep`）。
 *
 * <p>入参不可变、返回新数组：调用方持有的是模块级队列，直接原地改会让
 * React 侧读到的引用不可预测。</p>
 */
export function nextRecentlyViewed(
  previous: readonly string[],
  sessionId: string | null,
  keep: number = MAX_RESIDENT_SESSION_WINDOWS
): string[] {
  const cap = Math.max(1, Math.trunc(keep))
  const rest = previous.filter((id) => id.length > 0 && id !== sessionId)
  const next = sessionId ? [sessionId, ...rest] : rest
  return next.slice(0, cap)
}

/**
 * 选出**应该被回收消息窗口**的会话 id。
 *
 * @param sessions 全部会话
 * @param recentlyViewed 最近访问队列（MRU 在前），只取前 `keep` 个
 * @param activeSessionId 当前会话，无论是否在队列里都受保护
 * @param keep 常驻窗口上限（含当前会话）
 */
export function selectSessionsToEvict(
  sessions: readonly MessageWindowCandidate[],
  recentlyViewed: readonly string[],
  activeSessionId: string | null,
  keep: number = MAX_RESIDENT_SESSION_WINDOWS
): string[] {
  const cap = Math.max(1, Math.trunc(keep))
  const pinned = new Set(recentlyViewed.slice(0, cap))
  if (activeSessionId) pinned.add(activeSessionId)

  const victims: string[] = []
  for (const session of sessions) {
    if (!session || !session.id) continue
    if (pinned.has(session.id)) continue
    if (session.isRuntimeResident) continue
    if (!session.messages || session.messages.length === 0) continue
    victims.push(session.id)
  }
  return victims
}
