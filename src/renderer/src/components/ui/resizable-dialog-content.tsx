'use client'

import * as React from 'react'
import { Maximize2, Minimize2, XIcon } from 'lucide-react'
import { Dialog as DialogPrimitive } from 'radix-ui'

import { cn } from '@renderer/lib/utils'
import { DialogOverlay, DialogPortal } from '@renderer/components/ui/dialog'

/**
 * T-614 的**共用件**：一个能拖宽高、能切全屏的弹窗内容层。
 * （T-615「支持清单弹窗也套这层」2026-12-09 已撤销 —— 免费对话只要求独立窗口那颗全屏 + 默认尺寸，见 T-616。）
 *
 * 老大 2026-12-08 16:03 的原话：「614也一样嘛，一样的高宽 一样可以全屏，
 * 一样可以拖动宽度和高度」—— 所以两处必须用**同一个**组件。
 * 各写一份的代价是「拖这边顺手、拖那边别扭」，那正是这张单要消掉的东西。
 *
 * 三条不变量（都是老大当天定的，别自己改）：
 *
 * 1. 全屏是**弹窗级**：`inset` 铺满视口，不调任何窗口 API（16:03 裁定）；
 * 2. 全屏时抓手**照常渲染**，一拖就退出全屏 —— 16:08 修正过「全屏了还怎么抓」，
 *    「抓手不渲染」的做法已作废；
 * 3. 退出全屏的基准是**当前全屏尺寸**，不是上次拖到的尺寸 ——
 *    用后者会表现为「抓手一碰就弹回去」，手感是坏的。
 *
 * 为什么不复用 `DialogContent`：它的尺寸全写在 class 里（`w-full` / `sm:max-w-lg` /
 * `max-h-[calc(100vh-2rem)]`），三种形态（默认 / 拖过 / 全屏）靠 class 覆盖会互相打架
 * —— `sm:max-w-lg` 还得再写一遍同断点的覆盖。这里改成**一处 inline style 决定尺寸**，
 * 公共 `DialogContent` 的默认值一个字不改（改了会波及全仓几十个弹窗）。
 */

/**
 * 默认宽高 = **免费对话窗体的尺寸**，两处必须同值。
 *
 * 老大 2026-12-09 08:51：「验收不通过，你又自己定大小了？默认大小跟免费对话窗体的保持一致」——
 * 所以这里不再自拟数字（曾经是 860×640，那是 12-08 按「比当时的 1120 小一点」拍的，
 * 后来免费对话窗放大，这里没跟，就成了我自己定的一套）。
 * 08:54 老大定终值：两边都是 **1100×800**。
 *
 * 真值来源：`src/tauri/src/free_chat_window.rs` 的 `WIDTH = 1100.0` / `HEIGHT = 800.0`。
 * 两边由 `tests/resizable-dialog` 的一条断言交叉比对，谁单边改数就红。
 */
export const RESIZABLE_DIALOG_DEFAULT_WIDTH = 1100
export const RESIZABLE_DIALOG_DEFAULT_HEIGHT = 800
/** 最低宽高：必须低于免费对话窗最小宽 720（T-616 同窗 `min_inner_size`），否则窄窗口下溢出。 */
export const RESIZABLE_DIALOG_MIN_WIDTH = 600
export const RESIZABLE_DIALOG_MIN_HEIGHT = 440

/** 全屏时留给圆角和抓手的边距（px）。 */
const FULLSCREEN_INSET = 12
/** 非全屏时弹窗与视口的最小间隙（px）—— 视口比默认尺寸小时才生效，别贴边。 */
const VIEWPORT_GAP = 24

type Size = { width: number; height: number }
/** 显式盒模型：一旦拖过，弹窗就不再靠「居中 + 变换」定位，否则拖左边/上边时对边会跟着跑。 */
type Box = { left: number; top: number; width: number; height: number }
/** 四面八向：边四条 + 角四颗。 */
type Direction = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

/**
 * 抓手清单。老大 2026-12-09 08:59：「正常的拖动是每个边都能拖动改动大小，
 * 但是你现在的实现只能右下角拖动整体高宽的变动」——于是补成八向。
 *
 * 角写在边后面：同栈级下后渲染的在上，墙角压住边条，鼠标进角先撞角。
 * 边条两端让出 12px（`left-3` / `top-3`）给角，不然角会被边条盖掉一半。
 */
const RESIZE_HANDLES: Array<{ direction: Direction; className: string }> = [
  { direction: 'n', className: 'top-0 left-3 right-3 h-1.5 cursor-n-resize' },
  { direction: 's', className: 'bottom-0 left-3 right-3 h-1.5 cursor-s-resize' },
  { direction: 'w', className: 'left-0 top-3 bottom-3 w-1.5 cursor-w-resize' },
  { direction: 'e', className: 'right-0 top-3 bottom-3 w-1.5 cursor-e-resize' },
  { direction: 'nw', className: 'top-0 left-0 size-3 cursor-nwse-resize' },
  { direction: 'ne', className: 'top-0 right-0 size-3 cursor-nesw-resize' },
  { direction: 'sw', className: 'bottom-0 left-0 size-3 cursor-nesw-resize' },
  { direction: 'se', className: 'bottom-0 right-0 size-4 cursor-nwse-resize' }
]

/** 把盒子收回视口（窗口变小 / 换屏时用）。 */
function clampBoxToViewport(box: Box, min: Size): Box {
  const maxRight = window.innerWidth - VIEWPORT_GAP
  const maxBottom = window.innerHeight - VIEWPORT_GAP
  const width = Math.min(Math.max(box.width, min.width), Math.max(min.width, maxRight - VIEWPORT_GAP))
  const height = Math.min(Math.max(box.height, min.height), Math.max(min.height, maxBottom - VIEWPORT_GAP))
  return {
    left: Math.min(Math.max(box.left, VIEWPORT_GAP), Math.max(VIEWPORT_GAP, maxRight - width)),
    top: Math.min(Math.max(box.top, VIEWPORT_GAP), Math.max(VIEWPORT_GAP, maxBottom - height)),
    width,
    height
  }
}

/**
 * 按方向换算新盒子：**对边钉死**。
 *
 * 拖西边时右边界不动（`right` 常量），只把 `left` 与 `width` 反向联动；拖北边同理。
 * 这正是「拖左边只改左边」与「拖右下角整体拉伸」能共存的原因 —— 若两边都用「宽 += dx」，
 * 拖左边会变成「整个盒子往右跑、反而变宽」。
 */
function resizeBox(start: Box, direction: Direction, dx: number, dy: number, min: Size): Box {
  const right = start.left + start.width
  const bottom = start.top + start.height
  const maxRight = window.innerWidth - VIEWPORT_GAP
  const maxBottom = window.innerHeight - VIEWPORT_GAP
  let { left, top, width, height } = start

  if (direction.includes('e')) {
    width = Math.min(Math.max(start.width + dx, min.width), Math.max(min.width, maxRight - start.left))
  }
  if (direction.includes('s')) {
    height = Math.min(Math.max(start.height + dy, min.height), Math.max(min.height, maxBottom - start.top))
  }
  if (direction.includes('w')) {
    const nextLeft = Math.min(Math.max(start.left + dx, VIEWPORT_GAP), right - min.width)
    left = nextLeft
    width = right - nextLeft
  }
  if (direction.includes('n')) {
    const nextTop = Math.min(Math.max(start.top + dy, VIEWPORT_GAP), bottom - min.height)
    top = nextTop
    height = bottom - nextTop
  }

  return { left, top, width, height }
}

/**
 * 拖动位置：只认显式标记的「标题条」区域（`data-dialog-drag-region`）。
 *
 * 老大 2026-12-09 09:09：「无法拖动位置，就是不能把弹窗拖着走」——
 * 不做「按住空白处就能拖」，因为内容区里靠全窗拖的手感会和选文字 / 点链接打架；
 * 标题条是桌面软件里拖窗口的惯例位置，也正好是弹窗里唯一「哪里都没有功能」的一条。
 */
const DRAG_REGION_SELECTOR = '[data-dialog-drag-region]'
/** 标题条里的按钮 / 输入框不传启动拖：按下就让它自己响应。 */
const DRAG_IGNORE_SELECTOR = 'button,a,input,textarea,select,label,[data-dialog-drag-ignore]'

/** 把盒子在视口内平移（尺寸不变）。 */
function moveBox(start: Box, dx: number, dy: number): Box {
  const maxLeft = window.innerWidth - VIEWPORT_GAP - start.width
  const maxTop = window.innerHeight - VIEWPORT_GAP - start.height
  return {
    left: Math.min(Math.max(start.left + dx, VIEWPORT_GAP), Math.max(VIEWPORT_GAP, maxLeft)),
    top: Math.min(Math.max(start.top + dy, VIEWPORT_GAP), Math.max(VIEWPORT_GAP, maxTop)),
    width: start.width,
    height: start.height
  }
}

type ResizableDialogControls = {
  fullscreen: boolean
  toggleFullscreen: () => void
}

const ResizableDialogControlsContext = React.createContext<ResizableDialogControls | null>(null)

/**
 * 全屏切换按钮的**受控版本**：状态仍由 `ResizableDialogContent` 持有，
 * 这里只是把它渲染到调用方指定的位置。
 *
 * 存在的理由：插件市场那条弹窗自带一条 30px 高的窄工具条（标题 + 自绘关闭），
 * 浮在左上角的全屏按钮会压住它 —— 把按钮交给调用方摆进那条里，比给每个调用方
 * 开一套 placement 参数干净。
 */
function ResizableDialogFullscreenToggle({ className }: { className?: string }) {
  const controls = React.useContext(ResizableDialogControlsContext)
  if (!controls) return null
  return (
    <button
      type="button"
      data-slot="dialog-fullscreen-toggle"
      aria-label={controls.fullscreen ? '退出全屏' : '全屏'}
      title={controls.fullscreen ? '退出全屏' : '全屏'}
      onClick={controls.toggleFullscreen}
      className={cn(
        'titlebar-no-drag rounded-xs p-1 text-muted-foreground opacity-70 transition-opacity hover:bg-accent hover:opacity-100',
        className
      )}
    >
      {controls.fullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
    </button>
  )
}

type ResizableDialogContentProps = React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /** 压暗遮罩。与公共 `DialogContent` 同义（T-494：插件面板要能让背后的侧栏可点）。 */
  showOverlay?: boolean
  /**
   * 是否在右上角浮一颗全屏按钮。默认 `true`；自带窄标题条的弹窗设 `false`，
   * 改用 `<ResizableDialogFullscreenToggle />` 摆进自己的条里。
   */
  showFullscreenToggle?: boolean
  defaultWidth?: number
  defaultHeight?: number
  minWidth?: number
  minHeight?: number
}

function ResizableDialogContent({
  className,
  children,
  showCloseButton = true,
  showOverlay = true,
  showFullscreenToggle = true,
  defaultWidth = RESIZABLE_DIALOG_DEFAULT_WIDTH,
  defaultHeight = RESIZABLE_DIALOG_DEFAULT_HEIGHT,
  minWidth = RESIZABLE_DIALOG_MIN_WIDTH,
  minHeight = RESIZABLE_DIALOG_MIN_HEIGHT,
  ...props
}: ResizableDialogContentProps) {
  const contentRef = React.useRef<HTMLDivElement>(null)
  const dragRef = React.useRef<{
    mode: 'resize' | 'move'
    pointerId: number
    direction: Direction
    startX: number
    startY: number
    startBox: Box
  } | null>(null)
  const [box, setBox] = React.useState<Box | null>(null)
  const [fullscreen, setFullscreen] = React.useState(false)

  const min = React.useMemo(() => ({ width: minWidth, height: minHeight }), [minWidth, minHeight])
  const hasCustomSize = box !== null

  const controls = React.useMemo<ResizableDialogControls>(
    () => ({ fullscreen, toggleFullscreen: () => setFullscreen((value) => !value) }),
    [fullscreen]
  )

  // 视口变小（用户拽窗口 / 换显示器）时把已拖过的盒子收回来，否则会溢出到屏幕外。
  React.useEffect(() => {
    if (!hasCustomSize) return
    const onWindowResize = (): void => {
      setBox((previous) => (previous ? clampBoxToViewport(previous, min) : previous))
    }
    window.addEventListener('resize', onWindowResize)
    return () => window.removeEventListener('resize', onWindowResize)
  }, [hasCustomSize, min])

  const handleResizeStart = (event: React.PointerEvent<HTMLDivElement>): void => {
    const surface = contentRef.current
    if (!surface) return
    // 抓手压在内容上，不拦下来就会顺手触发里面的点击 / 文本选择。
    event.preventDefault()
    event.stopPropagation()
    const direction = (event.currentTarget.dataset.direction ?? 'se') as Direction
    const rect = surface.getBoundingClientRect()
    if (fullscreen) {
      // 不变量 3：先把当前全屏尺寸落成还原尺寸（就在下一行的 startBox），再退出全屏，
      // 接着从这一尺寸跟手调整 —— 不许跳回「上次拖到的尺寸」。
      setFullscreen(false)
    }
    // 无论从默认居中态还是全屏态开拖，都先把当前矩形落成显式盒子：
    // 否则「默认态拖左边」没有 left 基准，对边就钉不住。
    const startBox: Box = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    setBox(startBox)
    dragRef.current = {
      mode: 'resize',
      pointerId: event.pointerId,
      direction,
      startX: event.clientX,
      startY: event.clientY,
      startBox
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  /** 按住标题条拖位置（`data-dialog-drag-region`）。 */
  const handleMoveStart = (event: React.PointerEvent<HTMLDivElement>): void => {
    const surface = contentRef.current
    if (!surface) return
    if (event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (!target?.closest(DRAG_REGION_SELECTOR)) return
    // 标题条里的按钮 / 输入框按下时不启动拖，否则关不掉也点不到。
    if (target.closest(DRAG_IGNORE_SELECTOR)) return
    event.preventDefault()
    const rect = surface.getBoundingClientRect()
    if (fullscreen) setFullscreen(false)
    const startBox: Box = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    setBox(startBox)
    dragRef.current = {
      mode: 'move',
      pointerId: event.pointerId,
      direction: 'se',
      startX: event.clientX,
      startY: event.clientY,
      startBox
    }
    surface.setPointerCapture(event.pointerId)
  }

  const handleDragMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    setBox(
      drag.mode === 'move'
        ? moveBox(drag.startBox, dx, dy)
        : resizeBox(drag.startBox, drag.direction, dx, dy, min)
    )
  }

  const handleResizeEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(drag.pointerId)) {
      event.currentTarget.releasePointerCapture(drag.pointerId)
    }
  }

  const surfaceStyle: React.CSSProperties = fullscreen
    ? { inset: FULLSCREEN_INSET, width: 'auto', height: 'auto', maxWidth: 'none', maxHeight: 'none' }
    : box
      ? {
          // 拖过之后改用「精确坐标」，不再居中：拖左边/上边时对边必须钉死。
          left: box.left,
          top: box.top,
          width: box.width,
          height: box.height,
          maxWidth: 'none',
          maxHeight: 'none'
        }
      : {
          top: '50%',
          left: '50%',
          transform: 'translate(-50%, -50%)',
          width: `min(${defaultWidth}px, calc(100vw - ${VIEWPORT_GAP * 2}px))`,
          height: `min(${defaultHeight}px, calc(100vh - ${VIEWPORT_GAP * 2}px))`,
          // 压住 `sm:max-w-lg` 那类断点约束：inline style 优先于任何 class。
          maxWidth: 'none',
          maxHeight: 'none'
        }

  return (
    <DialogPortal data-slot="dialog-portal">
      {showOverlay && <DialogOverlay />}
      <DialogPrimitive.Content
        ref={contentRef}
        data-slot="dialog-content"
        data-resizable-dialog=""
        data-fullscreen={fullscreen ? 'true' : 'false'}
        className={cn(
          'bg-background data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed z-50 flex flex-col overflow-hidden rounded-lg border shadow-lg outline-none',
          className
        )}
        style={surfaceStyle}
        onPointerDown={handleMoveStart}
        onPointerMove={handleDragMove}
        onPointerUp={handleResizeEnd}
        onPointerCancel={handleResizeEnd}
        {...props}
      >
        <ResizableDialogControlsContext.Provider value={controls}>
          {children}
          {showCloseButton && (
            <DialogPrimitive.Close
              data-slot="dialog-close"
              className="ring-offset-background focus:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-4 right-4 z-10 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
            >
              <XIcon />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          )}
          {/*
            全屏切换：与关闭按钮并排、往左错一个身位（关闭是 right-4，它是 right-12），
            否则两颗会叠在一起（T-614 §四 明确要求错开）。
          */}
          {showFullscreenToggle && (
            <ResizableDialogFullscreenToggle className="absolute top-4 right-12 z-10" />
          )}
          {/*
            抓手**始终渲染**（不变量 2），全屏时也在：一拖就退出全屏。
            `titlebar-no-drag` 让免费对话独立窗口的 shim 别把这一下当成拖窗口。
            八向：四条边 + 四个角（老大 2026-12-09 08:59 要求「每个边都能拖」）。
          */}
          {RESIZE_HANDLES.map(({ direction, className }) => (
            <div
              key={direction}
              data-slot="dialog-resize-handle"
              data-direction={direction}
              aria-hidden="true"
              onPointerDown={handleResizeStart}
              onPointerMove={handleDragMove}
              onPointerUp={handleResizeEnd}
              onPointerCancel={handleResizeEnd}
              className={cn('titlebar-no-drag absolute z-10', className)}
            >
              {direction === 'se' && (
                <svg
                  viewBox="0 0 12 12"
                  className="pointer-events-none absolute right-0.5 bottom-0.5 size-3 text-muted-foreground/60"
                >
                  <path
                    d="M11 5 L5 11 M11 9 L9 11"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                  />
                </svg>
              )}
            </div>
          ))}
        </ResizableDialogControlsContext.Provider>
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

export { ResizableDialogContent, ResizableDialogFullscreenToggle }
