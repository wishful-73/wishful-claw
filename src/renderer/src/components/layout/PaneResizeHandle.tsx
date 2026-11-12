import { cn } from '@renderer/lib/utils'

// ─── 面板分隔条（T-309） ───
//
// 老实现是各面板各自挂一条 `w-1`（4px）的透明 div，鼠标要压在那一像素上才算命中，
// 找得人眼花。这里统一成一个组件，规矩三条：
//
// 1. 命中区 12px，并且**骑在分界线上**（`-translate-x-1/2` 居中），不是单向往里长，
//    这样两侧都是 6px，谁也不用猜线在哪边。
// 2. 视觉线常显 1px，不带 hover 才出现的闪烁 —— 有参照物才好瞄准。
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

  // 12px 命中区 + 居中骑线
  const hitArea = isVertical
    ? cn(
        'absolute top-0 bottom-0 w-3 cursor-col-resize',
        anchor === 'right' ? 'right-0 translate-x-1/2' : 'left-0 -translate-x-1/2'
      )
    : cn(
        'absolute left-0 right-0 h-3 cursor-row-resize',
        anchor === 'bottom' ? 'bottom-0 translate-y-1/2' : 'top-0 -translate-y-1/2'
      )

  return (
    <div onMouseDown={onMouseDown} className={cn(hitArea, zIndex, 'group', className)}>
      {/* 常显 1px 线，hover 时染成主题色并加 2px 内侧光晕 */}
      <div
        className={cn(
          'absolute bg-border transition-colors group-hover:bg-primary/40',
          isVertical ? 'inset-y-0 left-1/2 w-px -translate-x-1/2' : 'inset-x-0 top-1/2 h-px -translate-y-1/2'
        )}
      />
    </div>
  )
}
