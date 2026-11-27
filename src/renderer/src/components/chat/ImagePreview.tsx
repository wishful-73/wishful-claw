/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import { useCallback, useState } from 'react'
import { Download, Copy, Check } from 'lucide-react'
import { toast } from 'sonner'
import { ImageLightbox, type ImagePreviewAction } from './ImageLightbox'
import { IPC } from '@renderer/lib/ipc/channels'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { writeBase64ImageToClipboard } from '@renderer/lib/utils/image-clipboard'
import {
  detectImageExtensionFromBase64,
  withDetectedExtension
} from '@renderer/lib/utils/image-format'
import {
  buildImageDimensionCacheKey,
  cacheImageDimensions,
  dataUrlToBlob,
  getCachedImageDimensions,
  useImageDisplaySrc,
  type ImageDimensions
} from './use-image-display-src'
import { isLocalMediaUrl } from '@renderer/lib/local-media-url'

export type { ImagePreviewAction }

interface ImagePreviewProps {
  src: string
  alt?: string
  filePath?: string
  actions?: ImagePreviewAction[]
  /**
   * Put copy / download on the thumbnail itself (iter-37 S-162), so an image
   * that is a *deliverable* — a generated picture, a screenshot — can be taken
   * away without opening the lightbox first. Off by default: the lightbox
   * already carries both, and images embedded inline (tool output, message
   * content) do not need the extra chrome.
   */
  quickActions?: boolean
}

function getFileName(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || `image-${Date.now()}.png`
}

async function readFilePathBase64(filePath: string): Promise<string | null> {
  try {
    const result = (await ipcClient.invoke(IPC.FS_READ_FILE_BINARY, {
      path: filePath
    })) as { data?: string; error?: string }
    if (result.error || !result.data) return null
    return result.data
  } catch {
    return null
  }
}

function dataUrlBase64(value: string): string | null {
  if (!value.startsWith('data:')) return null
  const parts = value.split(',', 2)
  return parts.length === 2 ? parts[1] : null
}

/**
 * T-087：把 `fetch` 拿到的字节转成 base64。
 *
 * 为什么不用 `btoa(String.fromCharCode(...bytes))`：展开运算符会把整个数组
 * 摊成参数列表，几 MB 的图直接 `RangeError: Maximum call stack size exceeded`。
 * 分块拼接是唯一稳的写法。
 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const CHUNK = 0x8000
  let binary = ''
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK))
  }
  return btoa(binary)
}

const IMAGE_SAVE_FILTERS = [
  {
    name: 'Images',
    extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg']
  }
]

// Save a local file by copying it inside the main process — works for files
// beyond the fs:read-file-binary size limit. Returns null if the source file
// is unavailable so callers can fall back to base64 paths.
async function downloadLocalFileCopy(
  sourcePath: string,
  defaultName: string
): Promise<{ canceled?: boolean } | null> {
  try {
    const result = (await ipcClient.invoke(IPC.FS_DOWNLOAD_FILE_COPY, {
      sourcePath,
      defaultName,
      filters: IMAGE_SAVE_FILTERS
    })) as { success?: boolean; canceled?: boolean; error?: string }
    if (result.canceled) return { canceled: true }
    if (result.success) return { canceled: false }
    return null
  } catch {
    return null
  }
}

async function saveImageBase64(data: string, defaultName: string): Promise<{ canceled?: boolean }> {
  const saveResult = (await ipcClient.invoke(IPC.FS_SELECT_SAVE_FILE, {
    defaultPath: defaultName,
    filters: IMAGE_SAVE_FILTERS
  })) as { path?: string; canceled?: boolean }

  if (saveResult.canceled || !saveResult.path) {
    return { canceled: true }
  }

  const writeResult = (await ipcClient.invoke(IPC.FS_WRITE_FILE_BINARY, {
    path: saveResult.path,
    data
  })) as { success?: boolean; error?: string }

  if (writeResult.error) {
    throw new Error(writeResult.error)
  }

  return { canceled: false }
}

export function ImagePreview({
  src,
  alt = 'Generated image',
  filePath,
  actions = [],
  quickActions = false
}: ImagePreviewProps): React.JSX.Element {
  const [isOpen, setIsOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const displaySrc = useImageDisplaySrc(src, filePath)
  const effectiveSrc = displaySrc || src
  const imageDimensionKey = buildImageDimensionCacheKey(src, filePath)
  const cachedImageDimensions = getCachedImageDimensions(src, filePath, effectiveSrc)
  const [imageDimensionState, setImageDimensionState] = useState<{
    key: string
    dimensions: ImageDimensions | null
  }>(() => ({
    key: imageDimensionKey,
    dimensions: cachedImageDimensions
  }))
  const imageDimensions =
    imageDimensionState.key === imageDimensionKey
      ? (imageDimensionState.dimensions ?? cachedImageDimensions)
      : cachedImageDimensions

  const handleImageLoad = useCallback(
    (event: React.SyntheticEvent<HTMLImageElement>) => {
      const { naturalWidth, naturalHeight, currentSrc } = event.currentTarget
      if (!naturalWidth || !naturalHeight) return

      const nextDimensions = { width: naturalWidth, height: naturalHeight }
      setImageDimensionState((current) => {
        if (
          current.key === imageDimensionKey &&
          current.dimensions?.width === nextDimensions.width &&
          current.dimensions?.height === nextDimensions.height
        ) {
          return current
        }
        return {
          key: imageDimensionKey,
          dimensions: cacheImageDimensions(src, nextDimensions, {
            filePath,
            displaySrc: currentSrc
          })
        }
      })
    },
    [filePath, imageDimensionKey, src]
  )

  // Resolve image bytes as base64, preferring the persisted file but falling back
  // to the source/display data URL when that file is missing (e.g. deleted on disk).
  const resolveImageBase64 = async (): Promise<string> => {
    if (filePath) {
      const data = await readFilePathBase64(filePath)
      if (data) return data
    }
    const fromSrc = dataUrlBase64(src) ?? dataUrlBase64(effectiveSrc)
    if (fromSrc) return fromSrc
    // T-087：本地媒体地址在 Tauri 下是 `http://oc-media.localhost/...`，它长得像
    // 远程 URL 但只有本窗口的 WebView2 能解析 —— 交给 `fetchImageBase64`（走 worker
    // 的 http 通道）必然失败。这里直接用页面 fetch 取字节：请求会被壳的媒体协议
    // 接住，且拿到的是同一个 Blob，不会再复制一份原始字节。
    if (isLocalMediaUrl(src)) {
      const response = await fetch(src)
      if (!response.ok) throw new Error(`本地图片读取失败: ${response.status}`)
      return arrayBufferToBase64(await response.arrayBuffer())
    }
    if (/^https?:\/\//i.test(src)) {
      const result = await window.api.fetchImageBase64({ url: src })
      if (result.error || !result.data) {
        throw new Error(result.error || 'Failed to fetch image data')
      }
      return result.data
    }
    throw new Error('Failed to read image data')
  }

  // What the bytes say this file is — see `image-format.ts` for why the src
  // string is not trusted. Null when the bytes are out of reach (a remote URL,
  // a file past the read limit); callers then keep whatever name they had.
  const sniffDownloadExtension = async (): Promise<string | null> => {
    if (filePath) {
      const data = await readFilePathBase64(filePath)
      if (data) return detectImageExtensionFromBase64(data)
    }
    const inline = dataUrlBase64(src) ?? dataUrlBase64(effectiveSrc)
    if (inline) return detectImageExtensionFromBase64(inline)
    return null
  }

  const handleDownload = async (): Promise<void> => {
    try {
      const sniffed = await sniffDownloadExtension()
      // A name we already have keeps its stem: renaming `logo.png` to `.bin`
      // because the read failed would lose information for no gain.
      const defaultName = filePath
        ? sniffed
          ? withDetectedExtension(getFileName(filePath), sniffed)
          : getFileName(filePath)
        : `image-${Date.now()}${sniffed ?? '.bin'}`

      const copyResult = filePath ? await downloadLocalFileCopy(filePath, defaultName) : null
      const persistedData = filePath && !copyResult ? await readFilePathBase64(filePath) : null
      if (copyResult) {
        if (copyResult.canceled) return
      } else if (persistedData) {
        const result = await saveImageBase64(persistedData, defaultName)
        if (result.canceled) return
      } else if (src.startsWith('data:')) {
        const blob = dataUrlToBlob(src)
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = defaultName
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      } else if (isLocalMediaUrl(src)) {
        // T-087：本地媒体地址不能走 `downloadImage`（那是 worker 的远程 http 通道）。
        // 本地图优先已由上面的 `filePath` 分支处理；能走到这里说明没有 filePath，
        // 只剩地址本身 —— 退回 blob 下载，保证「能存下来」而不是报错。
        const response = await fetch(src)
        if (!response.ok) throw new Error(`本地图片读取失败: ${response.status}`)
        const url = URL.createObjectURL(await response.blob())
        const a = document.createElement('a')
        a.href = url
        a.download = defaultName
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      } else if (/^https?:\/\//i.test(src)) {
        const result = await window.api.downloadImage({ url: src, defaultName })
        if (result.error) throw new Error(result.error)
        if (result.canceled) return
      } else if (effectiveSrc.startsWith('blob:')) {
        const response = await fetch(effectiveSrc)
        const blob = await response.blob()
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = defaultName
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      } else {
        const a = document.createElement('a')
        a.href = effectiveSrc
        a.download = defaultName
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
      }

      toast.success('Image downloaded')
    } catch (error) {
      console.error('Download failed:', error)
      toast.error('Failed to download image')
    }
  }

  const handleCopy = async (): Promise<void> => {
    try {
      await writeBase64ImageToClipboard(await resolveImageBase64())

      setCopied(true)
      toast.success('Image copied to clipboard')
      setTimeout(() => setCopied(false), 2000)
    } catch (error) {
      console.error('Copy failed:', error)
      toast.error('Failed to copy image. Please try downloading instead.')
    }
  }

  // The two actions a deliverable needs. Built here rather than at each call
  // site so `copied` reflects the same click that started the copy.
  const quickActionItems: ImagePreviewAction[] = quickActions
    ? [
        {
          key: 'copy',
          label: 'Copy to clipboard',
          icon: copied ? <Check className="size-4" /> : <Copy className="size-4" />,
          onClick: () => void handleCopy()
        },
        {
          key: 'download',
          label: 'Download',
          icon: <Download className="size-4" />,
          onClick: () => void handleDownload()
        }
      ]
    : []

  return (
    <>
      {/* Thumbnail —— 宽高都给上限：`max-w-lg` 单独存在时竖图会算出 ~910px 高，
          一条消息就吃掉大半屏（S-288 §3.2）。`aspectRatio` 保留，加载前后高度一致不抖。 */}
      <div
        className="relative max-h-[320px] max-w-lg overflow-hidden rounded-lg border border-border/50 bg-muted/10 transition-colors group hover:border-primary/50"
        style={
          imageDimensions
            ? { aspectRatio: `${imageDimensions.width} / ${imageDimensions.height}` }
            : undefined
        }
        onClick={() => {
          if (effectiveSrc) setIsOpen(true)
        }}
      >
        {quickActionItems.length + actions.length > 0 && (
          <div className="absolute right-2 top-2 z-10 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
            {[...quickActionItems, ...actions].map((action) => (
              <button
                key={action.key}
                type="button"
                onClick={(event) => {
                  event.stopPropagation()
                  action.onClick()
                }}
                className="flex size-8 items-center justify-center rounded-md bg-black/55 text-white transition-colors hover:bg-black/70"
                title={action.label}
                aria-label={action.label}
              >
                {action.icon}
              </button>
            ))}
          </div>
        )}
        {effectiveSrc ? (
          <img
            src={effectiveSrc}
            alt={alt}
            className="block h-full w-full object-contain"
            loading="lazy"
            onLoad={handleImageLoad}
            {...(imageDimensions
              ? { width: imageDimensions.width, height: imageDimensions.height }
              : {})}
          />
        ) : (
          <div className="flex aspect-square w-full items-center justify-center bg-muted/20 text-xs text-muted-foreground">
            Loading image...
          </div>
        )}
        <div className="absolute inset-0 bg-black/0 group-hover:bg-black/10 transition-colors flex items-center justify-center">
          <div className="opacity-0 group-hover:opacity-100 transition-opacity text-white text-sm font-medium bg-black/50 px-3 py-1.5 rounded-full">
            Click to enlarge
          </div>
        </div>
      </div>

      {/* Full screen preview —— 盘上有路径就走 ImageViewer（可缩放），否则等比塞满 */}
      <ImageLightbox
        open={isOpen}
        src={effectiveSrc}
        alt={alt}
        filePath={filePath}
        actions={actions}
        copied={copied}
        onClose={() => setIsOpen(false)}
        onCopy={() => void handleCopy()}
        onDownload={() => void handleDownload()}
        onImageLoad={handleImageLoad}
      />
    </>
  )
}
