/**
 * T-566 — 自动折叠信号。
 *
 * 老大的口径（2026-12-03 10:53）：
 *
 * > 「一折叠就永久失去跟随 —— 这个自动折叠的时候直接触发一次滚动到底部呗，
 * >   手动折叠不用跟随，理论上折叠说明执行已经结束了。」
 *
 * ## 为什么需要这条通道
 *
 * `isLayoutClamp`（见 `MessageList/scroll-follow.ts`）已经保证折叠引起的 clamp **不会**
 * 把 `isAtBottom` 踢成 false。但「没踢掉」不等于「位置是对的」：折叠动画跑完那一刻，
 * `scrollTop` 仍停在 clamp 之后的值，视口底边距内容底还差一截 —— 就是可见的留白。
 * 要消掉它，必须在动画**结束后**再贴一次底。
 *
 * ## 为什么不能靠布局 effect 自己跟上
 *
 * `CollapsibleHeightPanel` 用 `height 0.2s ease-in-out` 过渡：动画期间每帧都在变矮，
 * 而 `scrollHeight` 的最终值要到动画结束才稳定。布局 effect 在动画中途跑时算出的底部
 * 是**中间态**，贴上去之后动画还在继续收，于是又差一截。
 *
 * ## 为什么信号而不是回调链
 *
 * 折叠发生在 `AssistantMessage` 深处（`execution-process-block.tsx`），而跟随逻辑在
 * `useMessageListScroll` 顶层。中间隔着虚拟列表、markdown 渲染、多轮组件。用 React context
 * 或 props 逐层传，等于把「谁知道折叠了」这件事耦合进整条渲染链 —— 而它只是一个
 * **一次性通知**。订阅式信号是最小代价。
 *
 * ## 频率上限（这是设计约束，不是顺带说明）
 *
 * 只有**自动**折叠才发信号，手动折叠不发（老大明确要求）。自动折叠在一场对话里发生：
 * - 外层 `ExecutionProcessBlock`：`isStreaming` true→false，**一场 1 次**；
 * - 内层工具 run 封口（`sealed`）：封口后永久为 true，**一场几次到十几次**。
 *
 * 所以这条通道的最高频率是「一场十几次」，与旧实现「一秒几十次」差 2~3 个数量级。
 */

export interface AutoCollapseSignal {
  /** 折叠动画时长（ms）—— 与 `CollapsibleHeightPanel` 的 `PANEL_TRANSITION` 同值。 */
  settleMs: number
}

/**
 * 等动画跑完再加一点余量。200ms 是 `PANEL_TRANSITION` 的值；留 40ms 让最后一帧的
 * `transitionend`、虚拟列表重测和浏览器布局都落定，免得贴到中间态上。
 */
export const AUTO_COLLAPSE_SETTLE_MS = 240

type Listener = () => void

const listeners = new Set<Listener>()

/**
 * 订阅自动折叠。返回取消订阅函数。
 *
 * 用 `Set` 而不是数组：同一组件重复订阅不会重复触发，取消订阅也不会漏。
 */
export function subscribeAutoCollapse(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 通知「自动折叠发生了」。
 *
 * 调用点必须已经确认是**自动**折叠（用户没手动切换过），否则会抢用户视线。
 * 见 `execution-process-block.tsx` 的 `userToggled` 判定。
 */
export function notifyAutoCollapse(): void {
  for (const listener of listeners) listener()
}

/** 仅供测试：清空订阅表，避免套件之间互相污染。 */
export function resetAutoCollapseListeners(): void {
  listeners.clear()
}
