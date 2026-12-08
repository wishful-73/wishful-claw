/*
 * S-288 回归：聊天窗图片浮层「点开了能不能放大」。
 *
 * 为什么是源码闸而不是纯函数：这两条缺陷都住在 className 里，没有可抽的计算 ——
 * 抽一个 `shouldShowBig()` 出来只会造一次性导出。项目里已有同类先例
 * （`tests/data-dir` 的源码行序闸、`tests/right-panel-scope`）。
 *
 * 钉的是最容易悄悄退回去的两处：
 *   1. `DialogContent` 自带 `sm:max-w-lg`，Tailwind 变体优先级高于裸 `max-w-[95vw]`，
 *      少写 `sm:max-w-[95vw]` 就会在 ≥640px 视口上被压回 512px 宽 —— 图还是放不大；
 *   2. 缩略只有 `max-w-lg` 没有高度上限时，竖图算出 ~910px 高，一条消息吃掉大半屏。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 产物在 tests/image-lightbox/out/program.cjs —— 回到仓库根需要三级
const ROOT = join(__dirname, '..', '..', '..')
const CHAT = join(ROOT, 'src', 'renderer', 'src', 'components', 'chat')

function read(name: string): string {
  return readFileSync(join(CHAT, name), 'utf8')
}

let checks = 0
function check(condition: boolean, description: string): void {
  assert.ok(condition, description)
  checks++
}

const lightbox = read('ImageLightbox.tsx')
const preview = read('ImagePreview.tsx')
const localDialog = read('LocalImagePreviewDialog.tsx')

// —— 1. DialogContent 必须显式压掉内置的 `sm:max-w-lg` ——
for (const [name, source] of [
  ['ImageLightbox.tsx', lightbox],
  ['LocalImagePreviewDialog.tsx', localDialog]
] as const) {
  const contents = source.match(/<DialogContent[\s\S]*?>/g) ?? []
  check(contents.length === 1, `${name} 里应当只有一个 DialogContent（实得 ${contents.length}）`)
  check(
    contents[0]?.includes('sm:max-w-[95vw]') === true,
    `${name} 的 DialogContent 必须写 sm:max-w-[95vw] —— 否则内置 sm:max-w-lg 会在 ≥640px 视口把浮层压回 512px`
  )
}

// —— 2. 有 filePath 就走 ImageViewer（缩放 0.25~5 / 旋转 / 拖拽），这是本条的全部意义 ——
check(lightbox.includes("from '@renderer/lib/preview/viewers/image-viewer'"), '浮层必须复用 ImageViewer')
check(
  /if \(filePath\)[\s\S]*?<ImageViewer/.test(lightbox),
  '有 filePath 时必须渲染 ImageViewer，而不是继续 object-contain'
)
check(
  lightbox.includes('content=""') && lightbox.includes('viewMode="preview"'),
  'ImageViewer 的必填入参 content / viewMode 不能漏'
)
check(lightbox.includes('onDownload'), 'ImageViewer 不带下载，浮层必须自己补 —— 验收要求四个入口能力一致')

// —— 3. 无 filePath 的图（data: / blob: / http:）也要能缩放 ——
// T-592 改口径：以前这里钉「必须保留 object-contain 静态回退」，但那张图点开只能看
// 不能缩放旋转，与另一条路径的四项能力对不上。现在钉相反的东西。
check(
  lightbox.includes("from '@renderer/lib/preview/image-surface'"),
  '无盘上路径的分支必须复用 ImageSurface（与 ImageViewer 同源的缩放 / 旋转 / 拖拽）'
)
check(/<ImageSurface\b/.test(lightbox), '无 filePath 时必须渲染 ImageSurface，而不是静态图')
check(
  !/motion\.img/.test(lightbox),
  '旧版 motion.img 静态回退不能回来 —— 它没有缩放状态，就是 T-592 里「不能缩放」的那一块'
)

// —— 4. 缩略宽高都限 ——
check(preview.includes('max-h-[320px]'), '缩略必须有高度上限（竖图不加上限会到 ~910px）')
check(preview.includes('max-w-lg'), '缩略的宽度上限不能丢')
check(
  /<div[\s\S]{0,400}max-h-\[320px\][\s\S]{0,400}aspectRatio/.test(preview),
  '缩略容器必须同时保留 aspectRatio —— 去掉它，图加载前后高度不一致会抖（S-233）'
)

// —— 5. 拆分没把薄壳留下 ——
check(
  !preview.includes('AnimatePresence'),
  'ImagePreview 里不该再有浮层动画 —— 已拆进 ImageLightbox.tsx'
)

// —— 6. 所有「点图预览」入口必须经过 ImageLightbox ——
//
// 老大 2026-12-08 08:44：「任何图点击后弹窗预览都应该有缩小放大旋转这些」——
// 上轮只改了 ImagePreview / ImageViewer，而聊天里最常走的两条路各手搓了一个
// `Dialog` + 裸 `<img>`，根本没有缩放/旋转、大图直接被裁。这里钉住它们回归 ImageLightbox。
const ENTRY_FILES = [
  ['UserMessage.tsx', read('UserMessage.tsx')],
  ['InputArea/image-preview-strip.tsx',
    readFileSync(join(CHAT, 'InputArea', 'image-preview-strip.tsx'), 'utf8')]
] as const

for (const [name, source] of ENTRY_FILES) {
  check(
    source.includes("from './ImageLightbox'") || source.includes("from '../ImageLightbox'"),
    `${name} 必须复用 ImageLightbox —— 不许再手搓预览浮层`
  )
  check(/<ImageLightbox\b/.test(source), `${name} 必须渲染 ImageLightbox`)
  // 手搓特征：自带一个 Dialog 包着裸 img 做预览。允许 Dialog 出现在别处（如确认框），
  // 但不允许 `object-contain` 裸预览图回潮 —— 那就是「裁剪遮挡 + 不能缩放」的配方。
  check(
    !/max-h-\[calc\(90vh-3rem\)\][\s\S]{0,80}object-contain/.test(source),
    `${name} 里不许再出现裸 <img object-contain> 预览 —— 大图会被裁且不能缩放`
  )
}

console.log(`image lightbox regression checks passed (${checks} assertions).`)
