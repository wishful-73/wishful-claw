/*
 * T-592 / B-XXX：可缩放 / 可旋转 / 可拖拽的图片画布。
 *
 * 两个宿主共用：右侧面板的 `ImageViewer`（有盘上路径）、聊天窗浮层里没有路径的
 * 内联图（`data:` / `blob:` / `http:`）。宿主只管工具栏按钮和取图，画布只管
 * 「这块地方怎么摆这张图」。
 *
 * 与旧实现的差别只有一处，但是关键的一处：`<img>` 不再按原始像素铺开再被容器裁掉，
 * 而是先由 `useImageTransform` 算出「装进容器」的 scale。少这一步，4000px 的截图
 * 点开就只能看到左上角一块 —— 用户说的「裁剪遮挡」就是这个。
 */

import * as React from 'react'
import type { ImageTransform } from './use-image-transform'

export interface ImageSurfaceProps {
  src: string
  alt?: string
  transform: ImageTransform
  /** 取图失败（格式不支持、dataURL 坏） */
  onError?: () => void
  /** 图加载完 —— 宿主要靠它拿尺寸的，比如此前的 ImagePreview 回调 */
  onLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void
  /** 画布外层样式：右侧面板是透明格子底，聊天窗浮层是纯黑 */
  className?: string
}

export function ImageSurface({
  src,
  alt = '',
  transform,
  onError,
  onLoad,
  className
}: ImageSurfaceProps): React.JSX.Element {
  const { scale, rotation, offset, isPanning, isReady } = transform
  // 极少数图 load 失败时也要让人看到 alt / 系统图襡图标，而不是一片空白。
  const [failed, setFailed] = React.useState(false)
  const visible = isReady || failed

  // 缓存图补取尺寸（T-592，2026-12-08）。
  //
  // src 已在缓存里时，节点插进 DOM 就是 `complete === true`，`load` 不会再发生，
  // 只追 `onLoad` 就永远量不到尺寸 —— 结果是 scale 停在 1、`visibility:hidden`。
  // 必须把 node 自己的 natural 尺寸显式报上去：这个 effect 跑的时候父 hook 的
  // `imageRef` 还可能没拿到节点（两个组件各自挂 ref 的时序不保证）。
  React.useEffect(() => {
    const image = transform.imageRef.current
    if (image && image.complete && image.naturalWidth > 0) {
      transform.handleImageLoad(image.naturalWidth, image.naturalHeight)
    }
    // transform 每次 render 都是新对象，只跟 src 走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src])

  return (
    <div className={`size-full p-4 ${className ?? ''}`}>
      <div
        ref={transform.attachContainer}
        className="relative flex size-full select-none items-center justify-center overflow-hidden"
        onWheel={transform.handleWheel}
        onMouseDown={transform.handleMouseDown}
        style={{ cursor: isPanning ? 'grabbing' : isReady ? 'grab' : 'default' }}
      >
        <div
          className="flex items-center justify-center"
          style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }}
        >
          <img
            ref={transform.imageRef}
            src={src}
            alt={alt}
            draggable={false}
            className="max-h-none max-w-none transition-transform duration-200 will-change-transform"
            onLoad={(event) => {
              setFailed(false)
              transform.handleImageLoad()
              onLoad?.(event)
            }}
            onError={() => {
              setFailed(true)
              onError?.()
            }}
            style={{
              // 量到容器尺寸之前不显示：首帧 scale 还是 1，图片会以原图尺寸閃一下再缩到 fit。
              visibility: visible ? 'visible' : 'hidden',
              transform: `scale(${scale}) rotate(${rotation}deg)`
            }}
          />
        </div>
      </div>
    </div>
  )
}
