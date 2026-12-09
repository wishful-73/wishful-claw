export const LEFT_SIDEBAR_DEFAULT_WIDTH = 292
export const LEFT_SIDEBAR_MIN_WIDTH = 272
export const LEFT_SIDEBAR_MAX_WIDTH = 420

export const RIGHT_PANEL_DEFAULT_WIDTH = 384
/**
 * 右面板默认宽 = **45% × (视口宽 − 左栏默认宽)**，算完还要过 `clampRightPanelWidth`。
 *
 * T-618（2026-12-09 老大拍板）：内置浏览器挂在右面板里，面板多宽页面就多宽；
 * 原来写死 384 ⇒ 页面按 384px 布局，看电脑网站就是被挤成一条。Android / ZCode 同位置
 * 都是「窗口可用宽的 45%」（`ZCode/packages/ui/src/app-shell/sidePaneLayout.ts:1-2`），
 * 这里取 45% 作为同一口径；减掉左栏是因为「可用宽」不含导航栏。
 *
 * 数值：默认窗 1440 ⇒ 517，1080p 最大化 1920 ⇒ 733（两档聊天窗都在 600 以上）。
 */
export const RIGHT_PANEL_DEFAULT_WIDTH_RATIO = 0.45
export const RIGHT_PANEL_MIN_WIDTH = 280
export const RIGHT_PANEL_MAX_WIDTH = Number.POSITIVE_INFINITY
export const RIGHT_PANEL_MAX_WIDTH_RATIO = 0.8
export const RIGHT_PANEL_RAIL_WIDTH = 48
export const RIGHT_PANEL_RAIL_SLIM_WIDTH = 12
export const BOTTOM_TERMINAL_DOCK_DEFAULT_HEIGHT = 220
export const BOTTOM_TERMINAL_DOCK_MIN_HEIGHT = 160
export const BOTTOM_TERMINAL_DOCK_MAX_HEIGHT = 560

/**
 * 聊天窗区域的最小宽度（px）。
 *
 * 判据：输入框底部工具栏那一行放不下就会被裁 / 出横向滚动条，聊天窗再窄就没法用了。
 * 所以该值必须 >= 输入框的自然宽度，否则判据自破 —— 取值宁大勿小（取大了只是两侧面板早一点被收）。
 *
 * 2026-09-21（老大）：800 → 530，即「在原值上收缩 270」。
 * 800 是旧形态下的粗估，其判据已部分失效 —— 工具栏左组现在挂了 `overflow-x-auto`
 * （`composer-toolbar.tsx`），放不下时是横向滚动而非裁切；真正的硬约束只剩右组
 * （`shrink-0`：清空对话 / 上下文环 / 权限档 / 发送），估算约 260~280。
 * 530 在「右组硬约束」与「窄窗下左组仍能一屏看到模型 + 人格」之间取值。
 *
 * 2026-09-22（老大）：530 → 600。
 */
export const CHAT_MIN_WIDTH = 600

/** 视口留给两侧面板的总预算 = 视口宽 - 聊天窗最低宽度。视口不可知时视为不限。 */
function panelBudget(): number {
  if (typeof window === 'undefined' || !(window.innerWidth > 0)) {
    return Number.POSITIVE_INFINITY
  }
  return window.innerWidth - CHAT_MIN_WIDTH
}

export function clampLeftSidebarWidth(width: number): number {
  const maxWidth = Math.min(LEFT_SIDEBAR_MAX_WIDTH, panelBudget())
  return Math.min(maxWidth, Math.max(LEFT_SIDEBAR_MIN_WIDTH, width))
}

export function clampRightPanelWidth(width: number): number {
  const budgetMax = panelBudget()
  const ratioMax =
    typeof window !== 'undefined' && window.innerWidth > 0
      ? window.innerWidth * RIGHT_PANEL_MAX_WIDTH_RATIO
      : RIGHT_PANEL_MAX_WIDTH
  const maxWidth = Math.min(RIGHT_PANEL_MAX_WIDTH, budgetMax, ratioMax)
  return Math.min(maxWidth, Math.max(RIGHT_PANEL_MIN_WIDTH, width))
}

/**
 * 右面板**首次出现时**的宽度（T-618）。
 *
 * 只在「从没量过」的场合调 —— 我们的右面板宽度是**纯内存**的（`ui-store.ts` 没有 persist），
 * 每次启动就是这一次，之后用户拖成多少就是多少，不会被这里盖回去。
 * 视口不可知（SSR / 自检脚本）时退回写死的 384。
 */
export function resolveRightPanelDefaultWidth(): number {
  if (typeof window === 'undefined' || !(window.innerWidth > 0)) {
    return RIGHT_PANEL_DEFAULT_WIDTH
  }
  const available = window.innerWidth - LEFT_SIDEBAR_DEFAULT_WIDTH
  return clampRightPanelWidth(Math.round(available * RIGHT_PANEL_DEFAULT_WIDTH_RATIO))
}

/**
 * 两侧面板宽度与聊天窗最低宽度之和超过视口时，收掉「另一侧」以保住聊天窗。
 *
 * 只在另一侧确实开着时才收；无处可收（另一侧本来就没开，或视口不可知）时返回 null，
 * 保持现状 —— 窗口本身就窄到放不下时硬折腾只会来回抖动。
 *
 * @param changed 本次动作作用在哪一侧（展开或拖宽）
 * @returns 需要被强制收起的侧；null 表示不需要动作
 */
export function resolveChatWidthGuard(params: {
  changed: 'left' | 'right'
  leftOpen: boolean
  leftWidth: number
  rightOpen: boolean
  rightWidth: number
}): 'left' | 'right' | null {
  if (typeof window === 'undefined' || !(window.innerWidth > 0)) return null
  const used = (params.leftOpen ? params.leftWidth : 0) + (params.rightOpen ? params.rightWidth : 0)
  if (used + CHAT_MIN_WIDTH <= window.innerWidth) return null
  const other: 'left' | 'right' = params.changed === 'left' ? 'right' : 'left'
  const otherOpen = other === 'left' ? params.leftOpen : params.rightOpen
  return otherOpen ? other : null
}

/**
 * 视口**自己**变窄时的收侧判定（窗口被拖小 / 屏幕变窄）。
 *
 * 与 `resolveChatWidthGuard` 的区别：那个问的是「这次展开 / 拖宽动作把聊天窗挤爆了吗」，
 * 所以有一侧是「正在动的那一侧」，要收的是**另一侧**。这里没有动作 —— 两侧都是既有状态，
 * 是视口变了把两者之和顶出去了，所以要收的是其中之一：
 * 先收右侧（预览 / 浏览器是辅助面），右侧本来就没开才收左栏（导航，收了对操作影响更大）。
 *
 * 只收一侧：两侧都收会让人看不出发生了什么，而剩下的那一侧通常够用；
 * 窗口再窄也放不下时（另一侧也收掉仍不够）保持现状，避免抖动。
 */
export function resolveViewportYield(params: {
  leftOpen: boolean
  leftWidth: number
  rightOpen: boolean
  rightWidth: number
}): 'left' | 'right' | null {
  if (typeof window === 'undefined' || !(window.innerWidth > 0)) return null
  const used = (params.leftOpen ? params.leftWidth : 0) + (params.rightOpen ? params.rightWidth : 0)
  if (used + CHAT_MIN_WIDTH <= window.innerWidth) return null
  if (params.rightOpen) return 'right'
  if (params.leftOpen) return 'left'
  return null
}

export function clampBottomTerminalDockHeight(
  height: number,
  maxHeight = BOTTOM_TERMINAL_DOCK_MAX_HEIGHT
): number {
  return Math.min(maxHeight, Math.max(BOTTOM_TERMINAL_DOCK_MIN_HEIGHT, height))
}
