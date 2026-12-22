/*
 * T-494：侧栏 `sidebar.item` 点开的插件面板 —— 一律浮成**一个大弹窗**。
 *
 * ## 为什么不再顶掉主区
 *
 * 旧做法（T-441）是 `ContentArea` 提前 return，把主区整块换成插件在 `layout.main`
 * 注册的那一块。代价是这个面板**没有出口**：主区被顶掉，点左边另一个会话只是改了
 * `activeSessionId`，画面一动不动 —— 因为提前 return 已经跳过了所有内置分支；收回
 * 只能再点一次同一个侧栏图标。老大 2026-11-25 原话：
 * 「点了插件市场，我点击其它会话切换不了，只能再点击插件市场才能回收」。
 *
 * ## 为什么是非模态、无遮罩
 *
 * 遮罩一盖上，侧栏就点不动了 —— 那只是把「切不了会话」原样搬个地方。这里要的是
 * 「弹窗开着也能点会话，点完弹窗自己收」：所以 `modal={false}` + `showOverlay={false}`，
 * 再挂一个「会话变了就关」的小 effect。
 *
 * ## 座位没变
 *
 * `layout.main` 仍然是 dsh 的 `main` 座，插件照旧往 `key` 注册，我们只换**出口形态**。
 * 插件卸了/崩了时条目消失 → 这里返回 null，不会留一个空壳弹窗。
 */

import { useEffect, useMemo, useRef } from 'react'
import { X } from 'lucide-react'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import {
  ResizableDialogContent,
  ResizableDialogFullscreenToggle
} from '@renderer/components/ui/resizable-dialog-content'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { isOfficialMarketId } from '@renderer/lib/extensions/official-market'
import { useMainPanelStore } from '@renderer/stores/main-panel-store'
import { useChatStore } from '@renderer/stores/chat-store'

export function PluginPanelDialog(): React.JSX.Element | null {
  const activeKey = useMainPanelStore((s) => s.activeKey)
  const setActiveKey = useMainPanelStore((s) => s.setActiveKey)
  const mainEntries = useSlotEntries('layout.main')
  const sidebarEntries = useSlotEntries('sidebar.item')
  const activeSessionId = useChatStore((s) => s.activeSessionId)

  // 配对口径与侧栏一致：dsh 的侧栏项用 `id`、主区面板用 `key`（T-441）。
  const entry =
    activeKey === null
      ? undefined
      : mainEntries.find((e) => e.key === activeKey || e.panelId === activeKey)

  /**
   * 标题优先用**侧栏那一行**的名字：老大说过「装完肯定是启用，侧栏显示插件自己的名字」。
   * 主区条目本身通常没有 label，拿它的 pluginId 顶上去会出现「dshmarket」这种裸 id。
   */
  const label = useMemo(() => {
    if (activeKey === null) return ''
    const item = sidebarEntries.find((e) => (e.panelId ?? e.key ?? e.pluginId) === activeKey)
    return item?.title ?? entry?.title ?? item?.pluginId ?? entry?.pluginId ?? activeKey
  }, [activeKey, sidebarEntries, entry])

  /**
   * 会话一换就收。**放在 `if (entry === undefined) return null` 之前**：hook 顺序不能变
   * （React #300），而且用户可能正开着面板去点会话。
   */
  const lastSessionId = useRef(activeSessionId)
  useEffect(() => {
    if (lastSessionId.current === activeSessionId) return
    lastSessionId.current = activeSessionId
    if (useMainPanelStore.getState().activeKey !== null) setActiveKey(null)
  }, [activeSessionId, setActiveKey])

  if (entry === undefined) return null

  /**
   * T-614（2026-12-09 验收不通过补的）：市场有**两扇门**。
   *
   * | 时刻 | 走哪 | 尺寸（实测） |
   * |---|---|---|
   * | 市场还没装 | 侧栏内置「DSH市场」→ `PluginCenterDialog` | 1100×800（T-614 已改） |
   * | 装完之后 | 市场插件自己的 `sidebar.item` → **这里** | `w-screen` **1440×908** |
   *
   * 老大原话：「插件市场有两条路 1.是还没安装 2.安装插件市场以后 现在的效果是把默认大小的
   * 窗体本身遮掩的 就差了一点高度」—— 量出来的 908 正是 `100vh - 0.75rem`，整窗只剩上下各 16px。
   *
   * 所以**市场这一扇门也用 T-614 那个共用件**：同一个默认 1100×800、同样能拖、同样能全屏，
   * 两扇门看起来才是同一个东西。其余插件继续铺满 —— 它们是真·整页（image-workbench 一类），
   * 要不要也改成卡片是另一张单的事，不在这里顺手定。
   */
  const isMarket =
    isOfficialMarketId(entry.pluginId) ||
    isOfficialMarketId(entry.pluginName) ||
    isOfficialMarketId(entry.key) ||
    isOfficialMarketId(entry.panelId)

  // 内容区自己给底色：插件整块是它自己画的，透出底下的会话会很难看（与 T-458 同一个理由）。
  const body = (
    <div className="min-h-0 flex-1 overflow-hidden bg-background">
      <SlotOutlet name="layout.main" only={entry.id} />
    </div>
  )

  const closeButton = (
    <DialogClose
      className="rounded-xs bg-transparent p-1 opacity-70 transition-opacity hover:bg-muted hover:opacity-100 focus:outline-hidden"
      aria-label="关闭"
    >
      <X className="size-4" />
    </DialogClose>
  )

  return (
    <Dialog
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) setActiveKey(null)
      }}
    >
      {isMarket ? (
        // 非模态 + 无遮罩：T-494 的结论不变，开着市场也能点会话切走。
        <ResizableDialogContent
          showOverlay={false}
          showCloseButton={false}
          showFullscreenToggle={false}
          // T-633：hover 打开侧栏扩展菜单会把焦点吸进菜单，非模态弹窗收到 focusOutside
          // 就会误关。Radix 自定义事件的 type 是 `dismissableLayer.focusOutside`，
          // 用原始事件类型判断最稳：focusin 才拦，pointerdown 放行（T-494）。
          onInteractOutside={(event) => {
            if (event.detail.originalEvent.type === 'focusin') event.preventDefault()
          }}
          className="gap-0 p-0"
        >
          <DialogTitle className="sr-only">{label}</DialogTitle>
          <div
            data-dialog-drag-region=""
            className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
          >
            <span className="truncate text-xs font-medium">{label}</span>
            <div className="flex-1" />
            <ResizableDialogFullscreenToggle />
            {closeButton}
          </div>
          {body}
        </ResizableDialogContent>
      ) : (
        <DialogContent
          showOverlay={false}
          showCloseButton={false}
          // 基础样式带 `sm:max-w-lg`（512px），无变体的 `max-w-*` 压不住它（T-375 §2.1 踩过），
          // 所以宽度上限必须写成同变体。
          // 2026-11-26 老大：左右间隙太大 —— 插件自己画整页，hello 留白，所以直接铺满。
          className="flex h-[calc(100vh-0.75rem)] w-screen flex-col gap-0 overflow-hidden p-0 sm:max-w-screen"
        >
          <DialogTitle className="sr-only">{label}</DialogTitle>
          <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5">
            <span className="truncate text-xs font-medium">{label}</span>
            <div className="flex-1" />
            {closeButton}
          </div>
          {body}
        </DialogContent>
      )}
    </Dialog>
  )
}
