// T-624 —— 顶部吸顶副本（pinned turn overlay）的两条判据。
//
// 老大 2026-12-09 16:06 原话：
//   「624 如果能做到刚接近顶部，原有消息就暂时隐藏 然后直接出现吸顶效果么」
//
// 这里只放**纯判据**，不碰 DOM、不碰 React：几何与行数据进来，布尔出去。
// 抽出来的理由和 `stick-to-bottom-decision` 一样 —— 判断写在滚动回调里就只能靠手感验，
// 而这条判据出过一次错（看的是 `bottom` 不是 `top`），错的表现就是「消息都滑没了才出副本」。
//
// 判据为什么是 `top`：
//   旧实现等整条消息的**底边**越过容器上沿才显示副本 —— 那时原文已经一个像素都不剩，
//   中间那几百毫秒就是「用户消息不见了、吸顶还没来」，老大报的「触发太晚」。
//   改成**顶边**越过上沿：原文刚开始被裁就出副本。

import type { RenderableChatItem } from '../renderable-chat-items'

/** 行元素与容器上沿重合时算不算「已经越过来」——1px 容差，避免亚像素抖动来回翻。 */
export const PINNED_OVERLAY_EDGE_TOLERANCE_PX = 1

export interface PinnedOverlayGeometry {
  /** 被吸顶那条用户消息所在行的**顶边**（视口坐标，`getBoundingClientRect().top`）。 */
  rowTop: number
  /** 滚动容器（`listRef`）的**顶边**（视口坐标）。 */
  containerTop: number
}

/**
 * 该不该显示吸顶副本：原文顶边碰到容器上沿就算 —— 不等它整条消失。
 *
 * 只读 `rowTop`，不读高度：高度参与判断就会在图片/多行消息上漂（长消息要更晚才出副本），
 * 而「早」正是这条需求要的东西。
 */
export function shouldShowPinnedTurnOverlay(geometry: PinnedOverlayGeometry): boolean {
  return geometry.rowTop <= geometry.containerTop + PINNED_OVERLAY_EDGE_TOLERANCE_PX
}

/**
 * 吸顶期间要不要把原文那一行藏起来。
 *
 * 副本是原文的**同宽副本**，但它只显示两行截断（R-10.5），原文可能是多行或带图 ——
 * 卡片比原文矮时，原文的下半截会露在卡片底下，变成「同一句话出现两遍」。
 * 所以副本一出现就把原文那一行 `visibility: hidden`：**保留高度**，不触发重排，不跳。
 *
 * 不减高度：减高度会让下面的内容整体上移，正是老大最烦的那种抖动。
 */
export function shouldHidePinnedOriginal(params: {
  overlayVisible: boolean
  rowIsPinnedMessage: boolean
}): boolean {
  return params.overlayVisible && params.rowIsPinnedMessage
}

/** 判据只需要行数据的这几样，不要求完整的 React 行类型。 */
export interface PinnedRowLike {
  key: string
  data: RenderableChatItem
}

/**
 * 一条消息行是不是「被吸顶的那条」。
 *
 * 三个 id 都要认，因为它们在压缩切分后不是一回事（`renderable-chat-items.ts:236-240`）：
 *   - `displayId`：渲染层的 id，压缩切出来的**片段**是片段 id；
 *   - `originMessageId`：片段指向的原消息 id —— `data-origin-message-id` 挂的就是它；
 *   - `key`：虚拟列表的行键，消息行取的是 `displayId`（`useMessageListData.ts:346`）。
 *
 * 旧实现只比 `row.key === pinnedMessageId`，于是被压缩卡片切开过的会话里永远找不到那一行，
 * 判据直接落 false —— 副本就再也不出来了。
 */
export function isPinnedRow(row: PinnedRowLike, pinnedMessageId: string): boolean {
  const item = row.data
  if (item.kind === 'message') {
    return item.originMessageId === pinnedMessageId || item.displayId === pinnedMessageId
  }
  return item.messageId === pinnedMessageId || item.id === pinnedMessageId
}

/** 行序号；找不到返回 -1（调用方据此判「不显示」，不许反过来当可见）。 */
export function findPinnedRowIndex(
  rows: ReadonlyArray<PinnedRowLike>,
  pinnedMessageId: string | null
): number {
  if (!pinnedMessageId) return -1
  return rows.findIndex((row) => isPinnedRow(row, pinnedMessageId))
}
