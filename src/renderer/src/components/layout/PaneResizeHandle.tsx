import { cn } from '@renderer/lib/utils'

// ─── 面板分隔条（T-309） ───
//
// 老实现是各面板各自挂一条 `w-1`（4px）的透明 div，鼠标要压在那一像素上才算命中，
// 找得人眼花。这里统一成一个组件，规矩三条：
//
// 1. 命中区 **16px**，并且**骑在分界线上**（`-translate-x-1/2` 居中），不是单向往里长，
//    这样两侧都是 8px，谁也不用猜线在哪边。
//    （2026-12-09 T-621：12 → 16。老大：「生效面积可以宽一点，因为我们左右面板是可以
//    拖动改变宽度的」—— 面板宽度是整个拖手拖出来的，命中区给宽一点才不致于每次都得
//    瞄半天；再宽就会抢面板内侧 10px+ 的点击，到此为止。）
// 2. 视觉线默认常显 1px，不带 hover 才出现的闪烁 —— 有参照物才好瞄准。
//    但**壁纸在场时例外**：常显线由 `main.css` 的壁纸门收成透明，只在 hover 浮现
//    （T-621 老大：「接缝我希望直接没有，只有在hover时才能看到效果」）。
// 3. hover / active 只加粗不加宽（用背景色和内侧高光），避免命中区随状态跳动。
//
// 尺寸口径：`orientation` 指分隔条自身的走向，不是拖拽方向的直觉。
// 竖向分隔（col-resize）用 `orientation="vertical"`。

export interface PaneResizeHandleProps {
  orientation: 'vertical' | 'horizontal'
  onMouseDown: (e: React.MouseEvent<HTMLElement>) => void
  /** 贴哪一侧：分界线的锚点。默认贴左，适合右侧面板；左侧栏用 right。 */
  anchor?: 'left' | 'right' | 'top' | 'bottom'
  className?: string
  /** z 轴由调用方决定，因为各面板层级不同 */
  zIndex?: string
}

export function PaneResizeHandle({
  orientation,
  onMouseDown,
  anchor = 'left',
  className,
  zIndex = 'z-20'
}: PaneResizeHandleProps): React.JSX.Element {
  const isVertical = orientation === 'vertical'

  // 16px 命中区 + 居中骑线
  const hitArea = isVertical
    ? cn(
        'absolute top-0 bottom-0 w-4 cursor-col-resize',
        anchor === 'right' ? 'right-0 translate-x-1/2' : 'left-0 -translate-x-1/2'
      )
    : cn(
        'absolute left-0 right-0 h-4 cursor-row-resize',
        anchor === 'bottom' ? 'bottom-0 translate-y-1/2' : 'top-0 -translate-y-1/2'
      )

  return (
    // `pane-resize-handle` / `pane-resize-line` 这两个钩子是给 `main.css` 的壁纸门用的
    // （T-621）：壁纸在场时常显线透明、hover 才浮现。拆开挂是因为 CSS 里要能分别命中
    // 命中区和那根线，不用把壁纸状态往组件里传（HTML 上的 `body[data-wc-wallpaper]` 就够）。
    <div
      onMouseDown={onMouseDown}
      className={cn(hitArea, zIndex, 'group pane-resize-handle', className)}
    >
      {/* 常显 1px 线，hover 时染成主题色并加 2px 内侧光晕 */}
      <div
        className={cn(
          'pane-resize-line absolute bg-border transition-colors group-hover:bg-primary/40',
          isVertical ? 'inset-y-0 left-1/2 w-px -translate-x-1/2' : 'inset-x-0 top-1/2 h-px -translate-y-1/2'
        )}
      />
    </div>
  )
}
