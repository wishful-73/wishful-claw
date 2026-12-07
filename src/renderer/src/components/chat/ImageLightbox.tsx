/*
 * 聊天窗图片的全屏查看浮层（S-288 从 `ImagePreview.tsx` 拆出）。
 *
 * 有 `filePath` 时复用右侧预览面板的 `ImageViewer` —— 缩放 0.25~5 / 旋转 / 最大化 /
 * 复制 / 拖拽，与右侧面板、`LocalImagePreviewDialog` 是同一套口径，不再手搓第三种。
 * 没有 `filePath`（`data:` / `blob:` / `http:` 来源的图）时走 `ImageSurface` +
 * `useImageTransform`：能力与 `ImageViewer` 同源（初始 scale 由 `fitScale` 算，不再按
 * 原图裸像素铺开被容器裁掉 —— T-592 的「裁剪遮挡」根因）。
 */

import * as React from 'react'
import { X, Download, Copy, Check, ZoomIn, ZoomOut, RotateCw, Maximize2 } from 'lucide-react'
import { motion, AnimatePresence } from 'motion/react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle
} from '@renderer/components/ui/dialog'
import { ImageViewer } from '@renderer/lib/preview/viewers/image-viewer'
import { ImageSurface } from '@renderer/lib/preview/image-surface'
import { useImageTransform } from '@renderer/lib/preview/use-image-transform'

export interface ImagePreviewAction {
  key: string
  label: string
  icon: React.ReactNode
  onClick: () => void
}

export interface ImageLightboxProps {
  open: boolean
  src: string
  alt?: string
  /** 盘上路径。有它就走 `ImageViewer`（可缩放），没有就退回等比塞满窗口。 */
  filePath?: string
  actions?: ImagePreviewAction[]
  copied?: boolean
  onClose: () => void
  onDownload: () => void
  onCopy: () => void
  onImageLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void
}

const FLOATING_BUTTON =
  'rounded-lg bg-white/10 hover:bg-white/20 text-white transition-colors p-2'

export function ImageLightbox({
  open,
  src,
  alt = 'Image',
  filePath,
  actions = [],
  copied = false,
  onClose,
  onDownload,
  onCopy,
  onImageLoad
}: ImageLightboxProps): React.JSX.Element | null {
  // 无路径分支的变换状态。`filePath` 分支不用它，但 hook 不能进条件分支，所以提到顶层。
  // 关浮层时传 null，重新打开再传回 src —— 每次打开都是「装进窗口」的初始角度。
  const transform = useImageTransform(open ? src : null)

  // 盘上路径这条：ImageViewer 自带缩放 / 旋转 / 复制，这里只补它没有的下载。
  if (filePath) {
    return (
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
        {/* `sm:max-w-[95vw]` 不能省：`DialogContent` 自带 `sm:max-w-lg`，
            变体优先级高于裸 `max-w-[95vw]`，只写后者在 ≥640px 视口上会被压回 512px 宽。 */}
        <DialogContent className="flex h-[92vh] w-[95vw] max-w-[95vw] flex-col gap-2 p-4 sm:max-w-[95vw]">
          <DialogHeader className="sr-only">
            <DialogTitle>{alt}</DialogTitle>
          </DialogHeader>
          <button
            type="button"
            onClick={onDownload}
            className="absolute top-4 right-12 rounded-xs opacity-70 transition-opacity hover:opacity-100"
            title="Download"
            aria-label="Download"
          >
            <Download className="size-4" />
          </button>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md bg-background">
            {open ? (
              <ImageViewer filePath={filePath} content="" viewMode="preview" />
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 px-4 pb-12 pt-16"
          onClick={onClose}
        >
          {/* Toolbar */}
          <div className="absolute right-4 top-4 z-20 flex items-center gap-2">
            {actions.map((action) => (
              <button
                key={action.key}
                type="button"
                onClick={(event) => {
                  event.stopPropagation()
                  action.onClick()
                }}
                className={FLOATING_BUTTON}
                title={action.label}
                aria-label={action.label}
              >
                {action.icon}
              </button>
            ))}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                onCopy()
              }}
              className={FLOATING_BUTTON}
              title="Copy to clipboard"
              aria-label="Copy to clipboard"
            >
              {copied ? <Check className="size-5" /> : <Copy className="size-5" />}
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                onDownload()
              }}
              className={FLOATING_BUTTON}
              title="Download"
              aria-label="Download"
            >
              <Download className="size-5" />
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                onClose()
              }}
              className={FLOATING_BUTTON}
              title="Close"
              aria-label="Close"
            >
              <X className="size-5" />
            </button>
          </div>

          {/* Image —— T-592：没有盘上路径也给同一套缩放 / 旋转 / 拖拽。
              旧版这里是 `object-contain` 静态图，点开只能看不能动。 */}
          <div className="size-full" onClick={(event) => event.stopPropagation()}>
            <ImageSurface src={src} alt={alt} transform={transform} onLoad={onImageLoad} />
          </div>

          {/* 缩放条 —— 左下角，避开居中的「点外面关闭」提示 */}
          <div className="absolute bottom-4 left-4 z-20 flex items-center gap-1 rounded-lg bg-white/10 px-2 py-1 text-white">
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                transform.zoomOut()
              }}
              className="rounded p-1 transition-colors hover:bg-white/20"
              title="Zoom out"
              aria-label="Zoom out"
            >
              <ZoomOut className="size-5" />
            </button>
            <span className="min-w-10 text-center text-xs tabular-nums">
              {Math.round(transform.scale * 100)}%
            </span>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                transform.zoomIn()
              }}
              className="rounded p-1 transition-colors hover:bg-white/20"
              title="Zoom in"
              aria-label="Zoom in"
            >
              <ZoomIn className="size-5" />
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                transform.rotate()
              }}
              className="rounded p-1 transition-colors hover:bg-white/20"
              title="Rotate"
              aria-label="Rotate"
            >
              <RotateCw className="size-5" />
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                transform.reset()
              }}
              className="rounded p-1 transition-colors hover:bg-white/20"
              title="Reset"
              aria-label="Reset"
            >
              <Maximize2 className="size-5" />
            </button>
          </div>

          <div className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2 text-sm text-white/60">
            Click outside to close
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
