/*
 * T-592 回归：「图片预览点开后不能放大缩小、不能旋转、还被裁掉一块」。
 *
 * 两段：
 *   1. 算法段 —— `fitScale` 的阈值。这里能挂精确数字断言，因为「初始缩放该是多少」
 *      本来就是一个纯函数问题；钉不住它，下次谁手滑把 `min(1, …)` 改成「撑满」，
 *      小图就会被拉糊，而肉眼验收很难分清「糊」和「缩放」。
 *   2. 接缝段 —— 两条渲染路径（有盘上路径的 `ImageViewer`、没有路径的聊天窗浮层）
 *      必须从同一个 hook 取变换。各写一份 scale state 是这个 bug 的成因，不是巧合。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fitScale } from '../../src/renderer/src/lib/preview/image-fit'

// 产物在 tests/image-viewer-fit/out/program.cjs —— 回仓库根要三级
const ROOT = join(__dirname, '..', '..', '..')

let checks = 0
function check(condition: boolean, description: string): void {
  assert.ok(condition, description)
  checks++
}

function near(actual: number, expected: number, description: string): void {
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `${description}（期望 ${expected}，实得 ${actual}）`
  )
  checks++
}

// —— 1. 横图、容器比图小：高度是瓶颈 ——
near(fitScale({ width: 4000, height: 3000 }, { width: 900, height: 600 }), 0.2, '横图应受高度约束')

// —— 2. 竖图：同样是高度先撞墙 ——
near(fitScale({ width: 600, height: 1200 }, { width: 900, height: 600 }), 0.5, '竖图应受高度约束')

// —— 3. 图比容器小：不放大。拉大只会糊，不是「看清原图」 ——
near(fitScale({ width: 800, height: 600 }, { width: 900, height: 600 }), 1, '小图不许被放大')

// —— 4. 旋转直角后宽高互换：4000x3000 转 90° 变成 3000x4000，瓶颈从高度换成宽度 ——
near(
  fitScale({ width: 4000, height: 3000 }, { width: 900, height: 600 }, 90),
  0.15,
  '旋转 90° 后应按交换后的宽高重算'
)
near(
  fitScale({ width: 4000, height: 3000 }, { width: 900, height: 600 }, 180),
  0.2,
  '旋转 180° 不交换宽高'
)
near(
  fitScale({ width: 4000, height: 3000 }, { width: 900, height: 600 }, 270),
  0.15,
  '旋转 270° 与 90° 同样交换宽高'
)

// —— 5. 未加载 / 未布局：返回 1，不许 NaN / Infinity / 负数 ——
check(fitScale({ width: 0, height: 0 }, { width: 900, height: 600 }) === 1, '图未加载应退回 1')
check(fitScale({ width: 400, height: 300 }, { width: 0, height: 0 }) === 1, '容器未布局应退回 1')

// —— 6. 接缝：两处必须共用同一套变换状态 ——
const viewer = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'lib', 'preview', 'viewers', 'image-viewer.tsx'),
  'utf8'
)
const lightbox = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'components', 'chat', 'ImageLightbox.tsx'),
  'utf8'
)

for (const [name, source] of [
  ['image-viewer.tsx', viewer],
  ['ImageLightbox.tsx', lightbox]
] as const) {
  check(
    source.includes('useImageTransform('),
    `${name} 必须用 useImageTransform —— 各写一份 scale state 正是 T-592 的成因`
  )
  check(
    /<ImageSurface\b/.test(source),
    `${name} 必须渲染 ImageSurface，否则初始 scale 又没人算`
  )
  check(
    !/useState\(1\)[\s\S]{0,400}setScale/.test(source),
    `${name} 不许再自带一份 scale 状态`
  )
}

console.log(`image viewer fit checks passed (${checks} assertions).`)
