/*
 * 聊天窗图片的查看器（S-288 从 `ImagePreview.tsx` 拆出）。
 *
 * 两条分支，都是**弹窗**（`Dialog`）：
 * - 有 `filePath`：复用右侧预览面板的 `ImageViewer` —— 缩放 0.25~5 / 旋转 / 最大化 /
 *   复制 / 拖拽，与右侧面板、`LocalImagePreviewDialog` 是同一套口径。
 * - 无 `filePath`（`data:` / `blob:` / `http:` 来源）：走 `ImageSurface` + `useImageTransform`，
 *   能力与 `ImageViewer` 同源（初始 scale 由 `fitScale` 算，不再按原图裸像素铺开被容器裁掉
 *   —— T-592 的「裁剪遮挡」根因）。
 *
 * 两款弹窗的尺寸口径一致：宽 `min(96vw, 1100px)`，高 90vh。
 */

import * as React from 'react'
import { Download, Copy, Check, ZoomIn, ZoomOut, RotateCw, Maximize2 } from 'lucide-react'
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
  /** 盘上路径。有它就走 `ImageViewer`（可缩放），没有就退回等比塞进弹窗。 */
  filePath?: string
  actions?: ImagePreviewAction[]
  copied?: boolean
  onClose: () => void
  onDownload: () => void
  onCopy: () => void
  onImageLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void
}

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

  // 无路径分支：**保持弹窗形态**（老大 2026-12-08 09:10：「我记得是弹窗出来的，现在怎么直接
  // 渲染到聊天窗了，而且大小也不对，不是单纯加元素么？」）。
  //
  // T-592 首版曾把这里改成铺满全窗口的遮罩浮层，把「加缩放旋转」做成了「换一种呈现方式」——
  // 那是超范围的改动。现在恢复为 `Dialog` 弹窗：宽度封在 `min(96vw, 1100px)`、高度 90vh，
  // 与改动前的弹窗尺寸一致；缩放 / 旋转 / 复位只是**额外加**的控件。
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      {/* `sm:max-w-[..]` 不能省：`DialogContent` 自带 `sm:max-w-lg`，变体优先级更高。 */}
      <DialogContent className="flex h-[90vh] w-[min(96vw,1100px)] max-w-[96vw] flex-col gap-2 p-2 sm:max-w-[min(96vw,1100px)]">
        <DialogHeader className="sr-only">
          <DialogTitle>{alt}</DialogTitle>
        </DialogHeader>

        {/* 工具条：复制 / 下载（关闭按钮是 `DialogContent` 自带的，在 right-4） */}
        <div className="absolute top-3 right-14 z-20 flex items-center gap-2">
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              onClick={action.onClick}
              className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              title={action.label}
              aria-label={action.label}
            >
              {action.icon}
            </button>
          ))}
          <button
            type="button"
            onClick={onCopy}
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title="Copy to clipboard"
            aria-label="Copy to clipboard"
          >
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          </button>
          <button
            type="button"
            onClick={onDownload}
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title="Download"
            aria-label="Download"
          >
            <Download className="size-4" />
          </button>
        </div>

        {/* 画布 —— T-592：没有盘上路径也给同一套缩放 / 旋转 / 拖拽。
            旧版这里是 `object-contain` 静态图，点开只能看不能动。 */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-md bg-muted/20">
          {open ? (
            <ImageSurface src={src} alt={alt} transform={transform} onLoad={onImageLoad} />
          ) : null}
        </div>

        {/* 缩放条 —— 左下角 */}
        <div className="absolute bottom-4 left-4 z-20 flex items-center gap-1 rounded-lg border border-border/60 bg-background/95 px-2 py-1 shadow-sm">
          <button
            type="button"
            onClick={transform.zoomOut}
            className="rounded p-1 transition-colors hover:bg-accent"
            title="Zoom out"
            aria-label="Zoom out"
          >
            <ZoomOut className="size-4" />
          </button>
          <span className="min-w-10 text-center text-xs tabular-nums">
            {Math.round(transform.scale * 100)}%
          </span>
          <button
            type="button"
            onClick={transform.zoomIn}
            className="rounded p-1 transition-colors hover:bg-accent"
            title="Zoom in"
            aria-label="Zoom in"
          >
            <ZoomIn className="size-4" />
          </button>
          <button
            type="button"
            onClick={transform.rotate}
            className="rounded p-1 transition-colors hover:bg-accent"
            title="Rotate"
            aria-label="Rotate"
          >
            <RotateCw className="size-4" />
          </button>
          <button
            type="button"
            onClick={transform.reset}
            className="rounded p-1 transition-colors hover:bg-accent"
            title="Reset"
            aria-label="Reset"
          >
            <Maximize2 className="size-4" />
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
