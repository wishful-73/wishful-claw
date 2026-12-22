/**
 * 全局接管原生 `title` 属性 —— 把系统黑框换成我们主题里的浮层（T-644 补充，2026-12-17）。
 *
 * ## 为什么需要这层
 *
 * 原生 `title` 由操作系统绘制（Windows 上是直角厚黑框）：样式改不动、约 1s 延迟、
 * 跟明暗主题/壁纸无关。仅把 `ui/tooltip.tsx` 换成 radix 浮层只能救「走组件的那 20 处」，
 * 而全仓（含 agent 输出的 markdown 链接、插件插槽渲染出来的我们的组件）到处都有裸 `title=` ——
 * 不可能、也不应该逐处改成 `<Tooltip>`。
 *
 * 社区成熟做法（如 `yairEO/title-tooltip`）：**悬停时把元素的 `title` 暂存走、清掉原生属性**，
 * 用自绘浮层显示同一段文案；离开时原样还回去。这样 DOM 里 `title` 的语义不动、JSX 一行不改，
 * 显示效果却被统一接管。
 *
 * ## 行为边界
 *
 * - 只接管「鼠标悬停」；没悬停时 `title` 属性原封不动（React/测试/无障碍读到的还是原值）。
 * - 延迟 250ms，与 `ui/tooltip.tsx`（`DEFAULT_DELAY_MS`）一致；在系统黑框（~1s）出现之前就已接管。
 * - 浮层 `pointer-events: none`，不抢鼠标；样式对齐上游 dsh Tooltip：`--dsw-alias-tooltip-bg /
 *   --dsw-alias-tooltip-label / --dsw-radius-sm`，13px/20px，跟项目一致。
 * - 悬停期间属性被 React 重新写回（流式重渲染/文案变化）时，轮询把它再次收走并更新浮层。
 * - 滚动、按下鼠标、Esc、窗口失焦 → 立即收起并还原 `title`。
 */

const DELAY_MS = 250
const POLL_MS = 300
const GAP_PX = 6
const VIEWPORT_MARGIN_PX = 8

let installed = false

export function installTitleTooltipBridge(): void {
  if (installed || typeof document === 'undefined' || typeof window === 'undefined') return
  installed = true

  /** 被我们暂存走 title 的元素 → 原始文案。 */
  const stash = new Map<Element, string>()

  let tip: HTMLDivElement | null = null
  let hoverEl: Element | null = null
  let showTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let visible = false

  function ensureTip(): HTMLDivElement {
    if (tip) return tip
    const node = document.createElement('div')
    node.setAttribute('data-slot', 'title-tooltip')
    node.setAttribute('aria-hidden', 'true')
    // T-644：样式对齐上游 dsh Tooltip（Tooltip.module.css）—— 深色气泡、13px/20px、
    // --dsw-radius-sm。token 来自 dsh 主题；没装插件时给同值兜底，不退回纯白 popover。
    node.style.cssText = [
      'position: fixed',
      'z-index: 9999',
      'pointer-events: none',
      'box-sizing: border-box',
      'max-width: min(50vw, calc(100vw - 24px))',
      'padding: 3px 7px',
      'border-radius: var(--dsw-radius-sm, 6px)',
      'background: var(--dsw-alias-tooltip-bg, color-mix(in srgb, #172033 92%, transparent))',
      'color: var(--dsw-alias-tooltip-label, #ffffff)',
      'font-size: 13px',
      'line-height: 20px',
      'white-space: pre-line',
      'overflow-wrap: break-word',
      'user-select: none',
      'display: none'
    ].join(';')
    document.body.appendChild(node)
    tip = node
    return node
  }

  function clearTimers(): void {
    if (showTimer !== null) {
      clearTimeout(showTimer)
      showTimer = null
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function place(el: Element): void {
    if (!tip) return
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return
    const w = tip.offsetWidth
    const h = tip.offsetHeight
    let top = rect.top - h - GAP_PX
    if (top < VIEWPORT_MARGIN_PX) top = rect.bottom + GAP_PX
    if (top + h > window.innerHeight - VIEWPORT_MARGIN_PX) {
      top = Math.max(VIEWPORT_MARGIN_PX, window.innerHeight - VIEWPORT_MARGIN_PX - h)
    }
    let left = rect.left + rect.width / 2 - w / 2
    const maxLeft = Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - w - VIEWPORT_MARGIN_PX)
    left = Math.min(Math.max(VIEWPORT_MARGIN_PX, left), maxLeft)
    tip.style.top = Math.round(top) + 'px'
    tip.style.left = Math.round(left) + 'px'
  }

  function showFor(el: Element): void {
    const raw = stash.get(el)
    if (raw === undefined) return
    const text = raw.trim()
    if (!text) return
    const node = ensureTip()
    node.textContent = text
    node.style.display = 'block'
    node.style.visibility = 'hidden'
    place(el)
    node.style.visibility = 'visible'
    visible = true
  }

  function hideTip(): void {
    if (tip) tip.style.display = 'none'
    visible = false
  }

  function restoreTitle(el: Element): void {
    const original = stash.get(el)
    stash.delete(el)
    if (original === undefined) return
    if (!el.isConnected) return
    // 悬停期间若 React 已写回新值，以新值为准，不拿旧文案覆盖
    if (el.getAttribute('title') === null) el.setAttribute('title', original)
  }

  function release(el: Element | null): void {
    clearTimers()
    hideTip()
    if (el) restoreTitle(el)
    if (hoverEl === el) hoverEl = null
  }

  function releaseAll(): void {
    if (hoverEl) release(hoverEl)
  }

  /** 悬停期间看住元素：React 可能把 title 写回来 / 文案变了 / 元素被卸载。 */
  function startPolling(el: Element): void {
    if (pollTimer !== null) clearInterval(pollTimer)
    pollTimer = setInterval(() => {
      if (hoverEl !== el || !el.isConnected) {
        release(el)
        return
      }
      const cur = el.getAttribute('title')
      if (cur === null) return
      // 写回了：再次收走并更新文案
      stash.set(el, cur)
      el.removeAttribute('title')
      if (visible) {
        const text = cur.trim()
        if (tip) tip.textContent = text
        if (text) place(el)
        else hideTip()
      }
    }, POLL_MS)
  }

  function begin(el: Element): void {
    if (el === hoverEl) return
    releaseAll()
    const raw = el.getAttribute('title')
    if (raw === null || raw.trim() === '') return
    stash.set(el, raw)
    el.removeAttribute('title')
    hoverEl = el
    showTimer = setTimeout(() => {
      showTimer = null
      if (hoverEl !== el) return
      if (!el.isConnected) {
        release(el)
        return
      }
      const text = (stash.get(el) ?? '').trim()
      if (text) showFor(el)
      startPolling(el)
    }, DELAY_MS)
  }

  function findTitled(target: EventTarget | null): Element | null {
    if (!(target instanceof Element)) return null
    return target.closest('[title]')
  }

  function onMouseOver(event: MouseEvent): void {
    const el = findTitled(event.target)
    if (el === hoverEl) return
    if (el === null) {
      // 指针移到了没有 title 的兄弟/空白处：mouseout 一般会先到，这里再兜一次
      if (hoverEl && !hoverEl.contains(event.target as Node | null)) release(hoverEl)
      return
    }
    begin(el)
  }

  function onMouseOut(event: MouseEvent): void {
    if (!hoverEl) return
    const related = event.relatedTarget as Node | null
    if (related && hoverEl.contains(related)) return
    release(hoverEl)
  }

  function onScroll(): void {
    releaseAll()
  }

  function onMouseDown(): void {
    releaseAll()
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') releaseAll()
  }

  function onWindowBlur(): void {
    releaseAll()
  }

  document.addEventListener('mouseover', onMouseOver, true)
  document.addEventListener('mouseout', onMouseOut, true)
  document.addEventListener('scroll', onScroll, true)
  document.addEventListener('mousedown', onMouseDown, true)
  document.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('resize', onScroll)
}
