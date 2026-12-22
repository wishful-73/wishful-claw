/*
 * T-661 回归：「设置页用量统计柱状图 hover 选中的柱子错位」。
 *
 * 两段：
 *   1. 算法段 —— 柱状图按「格子」取桶号（绘图区外返回 null），线图按「最近点」取桶号；
 *      两者都必须先减掉 padding.left，不能再拿整张 SVG 宽度去 round。
 *   2. 接缝段 —— 两个图表组件必须各自调用对应的判定函数，旧的整宽公式不许留在
 *      chart-primitives 里（留着就会有人顺手又接回去）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  barBucketIndexAt,
  barTooltipLeft,
  lineBucketIndexAt,
  type ChartPadding
} from '../../src/renderer/src/components/settings/usage/chart-hover'

const ROOT = join(__dirname, '..', '..', '..')

let checks = 0
function check(condition: boolean, description: string): void {
  assert.ok(condition, description)
  checks++
}

function eq<T>(actual: T, expected: T, description: string): void {
  assert.equal(actual, expected, `${description}（期望 ${String(expected)}，实得 ${String(actual)}）`)
  checks++
}

const padding: ChartPadding = { top: 12, right: 8, bottom: 20, left: 48 }
const WIDTH = 800
const BUCKETS = 24
const chartWidth = WIDTH - padding.left - padding.right
const groupWidth = chartWidth / BUCKETS

// —— 1. 柱心：每根柱子中心都应命中自己 ——
for (let i = 0; i < BUCKETS; i += 1) {
  const center = padding.left + (i + 0.5) * groupWidth
  eq(barBucketIndexAt(center, WIDTH, padding, BUCKETS), i, `柱心 #${i} 应命中本桶`)
}

// —— 2. 格边界：左边界归本桶，右边界归下一桶（最后一格夹回最后一桶） ——
eq(barBucketIndexAt(padding.left, WIDTH, padding, BUCKETS), 0, '绘图区左边界归第 1 桶')
eq(barBucketIndexAt(padding.left + groupWidth, WIDTH, padding, BUCKETS), 1, '第一格右边界归第 2 桶')
eq(
  barBucketIndexAt(WIDTH - padding.right, WIDTH, padding, BUCKETS),
  BUCKETS - 1,
  '绘图区右边界夹回最后一桶'
)

// —— 3. 绘图区外：纵轴区 / 右侧 padding 不选中 ——
eq(barBucketIndexAt(padding.left - 1, WIDTH, padding, BUCKETS), null, '纵轴区不选桶')
eq(barBucketIndexAt(0, WIDTH, padding, BUCKETS), null, '最左端不选桶')
eq(barBucketIndexAt(WIDTH - padding.right + 1, WIDTH, padding, BUCKETS), null, '右侧 padding 不选桶')

// —— 4. 旧公式对照：整宽 round(ratio*(n-1)) 在第二根柱心处算出的不是本桶（本 bug 的原形） ——
const secondCenter = padding.left + 1.5 * groupWidth
const oldFormula = Math.round((secondCenter / WIDTH) * (BUCKETS - 1))
check(oldFormula !== 1, '旧公式在第 2 根柱心处确实选错桶（对照用）')
eq(barBucketIndexAt(secondCenter, WIDTH, padding, BUCKETS), 1, '新判定在第 2 根柱心处选第 2 根')

// —— 5. tooltip 位置：按绘图区算，落在对应格子中心 ——
for (const i of [0, 1, 5, BUCKETS - 1]) {
  const leftPct = barTooltipLeft(i, WIDTH, padding, BUCKETS)
  const x = (leftPct / 100) * WIDTH
  const expected = padding.left + (i + 0.5) * groupWidth
  check(Math.abs(x - expected) < 1e-9, `tooltip #${i} 应落在格子中心（期望 ${expected}，实得 ${x}）`)
}
check(barTooltipLeft(0, WIDTH, padding, BUCKETS) > 5, '第 1 桶 tooltip 应含左侧 padding 偏移')

// —— 6. 线图：首尾点落在绘图区两端，按最近点取桶号 ——
eq(lineBucketIndexAt(padding.left, WIDTH, padding, BUCKETS), 0, '线图最左端为第 1 桶')
eq(lineBucketIndexAt(WIDTH - padding.right, WIDTH, padding, BUCKETS), BUCKETS - 1, '线图最右端为最后一桶')
for (const i of [0, 1, 7, BUCKETS - 1]) {
  const x = padding.left + (i / (BUCKETS - 1)) * chartWidth
  eq(lineBucketIndexAt(x, WIDTH, padding, BUCKETS), i, `线图第 ${i} 个点应命中本桶`)
}
eq(lineBucketIndexAt(padding.left - 10, WIDTH, padding, BUCKETS), 0, '线图越左夹到第 1 桶')
eq(lineBucketIndexAt(WIDTH, WIDTH, padding, BUCKETS), BUCKETS - 1, '线图越右夹到最后一桶')
eq(lineBucketIndexAt(padding.left, WIDTH, padding, 1), 0, '单桶线图恒为 0')

// —— 7. 接缝：组件必须各自用对应判定，旧整宽公式不许回来 ——
const barChart = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'components', 'settings', 'usage', 'bar-chart.tsx'),
  'utf8'
)
const lineChart = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'components', 'settings', 'usage', 'line-chart.tsx'),
  'utf8'
)
const primitives = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'components', 'settings', 'usage', 'chart-primitives.tsx'),
  'utf8'
)

check(barChart.includes('getHoveredBarBucketIndex('), 'bar-chart.tsx 必须用柱状图判定')
check(!barChart.includes('getHoveredBucketIndex'), 'bar-chart.tsx 不许再引用旧整宽公式')
check(lineChart.includes('getHoveredLineBucketIndex('), 'line-chart.tsx 必须用线图判定')
check(!lineChart.includes('getHoveredBucketIndex'), 'line-chart.tsx 不许再引用旧整宽公式')
check(!primitives.includes('getHoveredBucketIndex'), 'chart-primitives.tsx 不许再导出旧整宽公式')

// —— 8. 时间轴标签：网格必须与柱子共用同一绘图区（补 CHART_PADDING.left/right） ——
// 2026-12-17 验收打回：T-661 首版只修了 hover 判定，标签仍铺整宽，
// 标签中心比柱子格子中心偏左约 0.65 格，鼠标指着「15:00」下的柱子会命中 14:00。
const axisStart = primitives.indexOf('export function TimeAxisLabels')
const axisEnd = primitives.indexOf('export function useMeasuredSize', axisStart)
check(axisStart >= 0, 'chart-primitives.tsx 必须有 TimeAxisLabels')
const axisBody = primitives.slice(axisStart, axisEnd > axisStart ? axisEnd : undefined)
check(axisBody.includes('paddingLeft: CHART_PADDING.left'), '时间轴标签必须补左侧 padding（对齐绘图区）')
check(axisBody.includes('paddingRight: CHART_PADDING.right'), '时间轴标签必须补右侧 padding（对齐绘图区）')
for (const i of [0, 1, 5, 6, 12, BUCKETS - 1]) {
  // 标签格子中心（补 padding 后）= padding.left + (i + 0.5) * 格子宽；应命中本桶
  const labelCenter = padding.left + (i + 0.5) * groupWidth
  eq(barBucketIndexAt(labelCenter, WIDTH, padding, BUCKETS), i, `标签 #${i} 中心应落在本桶格内`)
}
// 对照：不补 padding 的旧标签中心（整宽均分）应落在别的桶里（原 bug 形态）
const oldLabel15 = (6 + 0.5) * (WIDTH / BUCKETS)
eq(
  barBucketIndexAt(oldLabel15, WIDTH, padding, BUCKETS),
  5,
  '旧标签（整宽均分）15:00 中心落在 14:00 格内（对照用）'
)

console.log(`usage bar hover checks passed (${checks} assertions).`)
