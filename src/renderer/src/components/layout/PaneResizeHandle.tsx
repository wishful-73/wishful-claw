import { cn } from '@renderer/lib/utils'

// ─── 面板分隔条（T-309） ───
//
// 老实现是各面板各自挂一条 `w-1`（4px）的透明 div，鼠标要压在那一像素上才算命中，
// 找得人眼花。这里统一成一个组件，规矩三条：
//
// 1. 命中区 **16px**。最早（T-309）是 12px **骑在分界线上**（`-translate-x-1/2` 居中），
//    两侧各 6px，谁也不用猜线在哪边。
//    （2026-12-09 T-621：12 → 16。老大：「生效面积可以宽一点，因为我们左右面板是可以
//    拖动改变宽度的」—— 面板宽度是整个拖手拖出来的，命中区给宽一点才不致于每次都得
//    瞄半天；再宽就会抢面板内侧 10px+ 的点击，到此为止。）
//    （2026-12-21 T-700：**纵向抓手不再骑线**。16px 骑线时每侧各 8px 压进聊天窗，把聊天窗
//    右侧那根只有 5px 的滚动条整根盖住了 —— 用户按住滚动条拖，结果改的是面板宽度。现在
//    纵向抓手**整条留在面板内侧**：`anchor="left"` 贴容器 `left-0`（右栏 / 预览的左沿 = 接缝），
//    `anchor="right"` 贴容器 `right-0`（左栏的右沿 = 接缝），不再 `translate`，一点不压进
//    聊天区。代价：命中区从「接缝两侧各 8px」变成「面板单侧 16px」；hover 线仍贴在接缝上
//    （画在抓手贴接缝的那条缘上，见下）。横向（底部终端 dock）不在这个 bug 现场，保持骑线不动。）
//    ⚠️ **挂载点不能有 `overflow-hidden` 祖先**：横向命中区仍骑线，一半在面板外；一旦被裁，
//    实际只剩 8px，两侧手感不对称（T-621 定案 5 就踩过：`RightPanel.tsx` 外层那个宽度
//    动画容器原来带 `overflow-hidden`，右栏比左栏难选中一大截）。现在裁剪挪到内层包
//    `aside` 的 div 上，抓手是它的兄弟。
// 2. 静止时接缝**不存在** —— 线 `opacity-0`，只有 hover（或拖动按下）才淡入。
//    这一条是 T-621 定案 4 推翻 T-309「常显才好瞄准」的结果：老大原话「接缝我希望
//    直接没有，只有在 hover 时才看得到」「没有背景图时 接缝线还是很显眼」。命中区已经
//    宽到 16px，瞄准不靠那根线；线反而成了白底上最重的一笔。
//    同款模型可参照 ZCode：抓手本身 `bg-transparent`，线挂在 `after:` 伪元素上默认
//    `opacity-0`，`hover / active / 拖动中` 才 `opacity-100`
//    （`D:\claw\ZCode\packages\ui\src\app-shell\WorkspaceShellLayout.tsx:1626-1631`、
//    通用抓手 `packages/ui/src/components/ui/resizable.tsx:70-88`）。
// 3. hover / active 只加色不加宽 —— 线两端各留 8px（`inset-y-2`）、命中区铺一层
//    `--primary` 7% 的淡色带。ZCode 那边是靠 `my-6` + 两端 mask 渐隐做到「不通头」；
//    我们的接缝是满高分隔线，用上下留白就够了，不必上 mask。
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

  // 16px 命中区：纵向整条留在面板内侧（T-700，不压进聊天区）；横向仍居中骑线
  const hitArea = isVertical
    ? cn('absolute top-0 bottom-0 w-4 cursor-col-resize', anchor === 'right' ? 'right-0' : 'left-0')
    : cn(
        'absolute left-0 right-0 h-4 cursor-row-resize',
        anchor === 'bottom' ? 'bottom-0 translate-y-1/2' : 'top-0 -translate-y-1/2'
      )

  return (
    // `pane-resize-handle` / `pane-resize-line` 两个钩子留着给 `main.css` 或测试命中
    // （T-621 起「静止不可见」已经全部在组件层做掉，CSS 那边不再分壁纸档）。
    <div
      onMouseDown={onMouseDown}
      className={cn(
        hitArea,
        zIndex,
        'group pane-resize-handle transition-colors hover:bg-primary/[0.07] active:bg-primary/[0.07]',
        className
      )}
    >
      {/* 1px 线：静止全透明，hover / 按下才淡入；两端各留 8px，不做通头硬线 */}
      <div
        className={cn(
          'pane-resize-line pointer-events-none absolute bg-primary/45 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-active:opacity-100',
          isVertical
            ? // T-700：抓手本体在面板内侧，线贴回接缝那一侧的缘（right → 抓手右缘，否则左缘）
              cn('inset-y-2 w-px', anchor === 'right' ? 'right-0' : 'left-0')
            : 'inset-x-2 top-1/2 h-px -translate-y-1/2'
        )}
      />
    </div>
  )
}
