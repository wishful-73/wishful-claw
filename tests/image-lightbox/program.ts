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
//
// 老大 2026-12-08 09:10：「我记得是弹窗出来的，现在怎么直接渲染到聊天窗了，而且大小也不对，
// 不是单纯加元素么？」—— T-592 首版把无路径分支改成了全屏 `fixed inset-0` 黑底浮层，
// 那是超范围的「换一种呈现方式」。现在两条分支同口径：`Dialog` 弹窗，宽 `min(96vw,1100px)`，
// 高 90vh。这里将两处 DialogContent 一起钉住。
for (const [name, source] of [
  ['ImageLightbox.tsx', lightbox],
  ['LocalImagePreviewDialog.tsx', localDialog]
] as const) {
  const contents = source.match(/<DialogContent[\s\S]*?>/g) ?? []
  check(contents.length >= 1, `${name} 里必须至少一个 DialogContent（实得 ${contents.length}）`)
  for (const tag of contents) {
    check(
      tag.includes('sm:max-w-'),
      `${name} 的每个 DialogContent 必须写 sm:max-w-* —— 否则内置 sm:max-w-lg 会在 ≥640px 视口把弹窗压回 512px`
    )
  }
}

// —— 1.1 无 filePath 分支必须是弹窗，不许退回全屏黑底浮层 ——
check(
  !/fixed inset-0/.test(lightbox),
  'ImageLightbox 不能用全屏 `fixed inset-0` 浮层 —— 预览必须是弹窗形态'
)
check(
  !/bg-black\/9/.test(lightbox),
  '无路径分支不能是黑底全屏遮罩 —— 那是 T-592 首版被否掉的呈现方式'
)
check(
  (lightbox.match(/<DialogContent/g) ?? []).length >= 2,
  '有路径 / 无路径两条分支都必须是 DialogContent 弹窗'
)
check(
  lightbox.includes('useImageTransform'),
  '无路径分支必须有缩放 / 旋转状态 —— 不能只是「换成弹窗」就丢能力'
)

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

// —— 7. 缓存图也要能量到尺寸（T-592，2026-12-08）——
//
// `<img>` 的 src 已在缓存里时，节点插进 DOM 就是 `complete === true`，`load` 不会再发。
// 只等 `onLoad` 的实现下，`natural` 永远是 null、`fitScale` 不跑，scale 停在 1，
// 于是「点开一张看过的图」仍然被裁 —— 这正是老大第二次打回的那张截图。
const surface = readFileSync(join(ROOT, 'src', 'renderer', 'src', 'lib', 'preview', 'image-surface.tsx'), 'utf8')
const transformHook = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'lib', 'preview', 'use-image-transform.ts'),
  'utf8'
)

check(
  /image\.complete\s*&&\s*image\.naturalWidth\s*>\s*0/.test(surface),
  'ImageSurface 必须补查 `complete && naturalWidth > 0` —— 缓存图不会发 load，只等 onLoad 就永远量不到尺寸'
)
check(
  /handleImageLoad\(image\.naturalWidth,\s*image\.naturalHeight\)/.test(surface),
  'ImageSurface 补查时必须显式把尺寸报给 handleImageLoad —— 父 hook 的 imageRef 在子组件 effect 跑时可能是空的'
)

// 容器测量不能依赖「父组件 effect 里读 containerRef」：宿主的 ref 晚于父 effect 挂上。
check(
  /attachContainer/.test(transformHook) && /ref=\{transform\.attachContainer\}/.test(surface),
  '容器尺寸必须走 ref 回调（attachContainer）而不是父组件 effect 里读 containerRef —— 否则永远量不到 box'
)
check(
  !/console\.warn\(\s*'\[T592/.test(transformHook) && !/console\.warn\(\s*'\[T592/.test(surface),
  '调试日志不能留在源码里'
)

console.log(`image lightbox regression checks passed (${checks} assertions).`)
