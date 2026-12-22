/**
 * 用量图表的 hover 命中判定（纯函数，无 React 依赖）。
 *
 * T-661：柱状图与线图的横坐标映射不同 —— 柱状图是「格子」（N 个等宽分组），
 * 线图是「点」（首尾点落在绘图区两端）。两者共用一套不带 padding 的整宽公式
 * 会让柱状图整体左偏一格，所以按图型拆开，并统一传入绘图区 padding。
 */

export interface ChartPadding {
  top: number
  right: number
  bottom: number
  left: number
}

/** 柱状图：按格子取桶号；落在绘图区外（纵轴区 / 右侧 padding）返回 null。 */
export function barBucketIndexAt(
  x: number,
  width: number,
  padding: Pick<ChartPadding, 'left' | 'right'>,
  bucketCount: number
): number | null {
  if (bucketCount <= 0 || width <= 0) return null
  const chartWidth = width - padding.left - padding.right
  if (chartWidth <= 0) return null
  const rel = x - padding.left
  if (rel < 0 || rel > chartWidth) return null
  const index = Math.floor(rel / (chartWidth / bucketCount))
  return Math.min(bucketCount - 1, Math.max(0, index))
}

/** 线图：按最近点取桶号（首尾点落在绘图区两端）；越界夹到首尾。 */
export function lineBucketIndexAt(
  x: number,
  width: number,
  padding: Pick<ChartPadding, 'left' | 'right'>,
  bucketCount: number
): number {
  if (bucketCount <= 1) return 0
  const chartWidth = Math.max(1, width - padding.left - padding.right)
  const ratio = Math.min(1, Math.max(0, (x - padding.left) / chartWidth))
  return Math.min(bucketCount - 1, Math.max(0, Math.round(ratio * (bucketCount - 1))))
}

/** 柱状图 tooltip 的 left 百分比（按绘图区算，与柱子中心对齐）。 */
export function barTooltipLeft(
  bucketIndex: number,
  width: number,
  padding: Pick<ChartPadding, 'left' | 'right'>,
  bucketCount: number
): number {
  const chartWidth = Math.max(1, width - padding.left - padding.right)
  const groupWidth = chartWidth / Math.max(bucketCount, 1)
  return ((padding.left + (bucketIndex + 0.5) * groupWidth) / Math.max(width, 1)) * 100
}
