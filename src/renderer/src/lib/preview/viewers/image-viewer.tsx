/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import * as React from 'react'
import { ZoomIn, ZoomOut, RotateCw, Maximize2, ImageOff, Copy, Check, Loader2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { IPC } from '@renderer/lib/ipc/channels'
import { writeImageBlobToClipboard } from '@renderer/lib/utils/image-clipboard'
import { ImageSurface } from '../image-surface'
import { useImageTransform } from '../use-image-transform'
import type { ViewerProps } from '../viewer-registry'
import { viewerText } from '../viewer-text'

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.pjpeg': 'image/jpeg',
  '.pjp': 'image/jpeg',
  '.gif': 'image/gif',
  '.apng': 'image/apng',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.cur': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jxl': 'image/jxl'
}

function getMimeType(filePath: string): string {
  const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase()
  return MIME_TYPES[ext] || 'application/octet-stream'
}

export function ImageViewer({
  filePath,
  sshConnectionId,
  fileVersion
}: ViewerProps): React.JSX.Element {
  const [src, setSrc] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [isCopying, setIsCopying] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  // 换图信号就是 src 本身：每读一次盘都是一个新 objectURL，缩放/旋转自然归零。
  const transform = useImageTransform(src)
  const { imageRef } = transform
  const copiedTimerRef = React.useRef<number | null>(null)

  React.useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null

    setSrc(null)
    setError(null)
    setCopied(false)

    const channel = sshConnectionId ? IPC.SSH_FS_READ_FILE_BINARY : IPC.FS_READ_FILE_BINARY
    const args = sshConnectionId
      ? { connectionId: sshConnectionId, path: filePath }
      : { path: filePath }
    ipcClient.invoke(channel, args).then((raw: unknown) => {
      if (cancelled) return
      const result = raw as { data?: string; error?: string }
      if (result.error || !result.data) {
        const readFailed = viewerText('failReadImage')
        setError(result.error ? `${readFailed}: ${result.error}` : readFailed)
        return
      }
      try {
        const byteString = atob(result.data)
        const bytes = new Uint8Array(byteString.length)
        for (let i = 0; i < byteString.length; i++) bytes[i] = byteString.charCodeAt(i)
        const blob = new Blob([bytes], { type: getMimeType(filePath) })
        objectUrl = URL.createObjectURL(blob)
        if (!cancelled) setSrc(objectUrl)
      } catch (err) {
        if (!cancelled) setError(String(err))
      }
    })

    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [filePath, fileVersion, sshConnectionId])

  React.useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        window.clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  const fileName = filePath.split(/[\\/]/).pop() || ''

  const handleCopyImage = async (): Promise<void> => {
    if (!imageRef.current || isCopying) return

    try {
      setIsCopying(true)
      const width = imageRef.current.naturalWidth || imageRef.current.width
      const height = imageRef.current.naturalHeight || imageRef.current.height
      if (!width || !height) throw new Error('Image is not ready')

      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height

      const context = canvas.getContext('2d')
      if (!context) throw new Error('Canvas context unavailable')

      context.drawImage(imageRef.current, 0, 0, width, height)

      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((value) => {
          if (value) {
            resolve(value)
            return
          }
          reject(new Error('Failed to export image'))
        }, 'image/png')
      })

      await writeImageBlobToClipboard(blob)

      setCopied(true)
      if (copiedTimerRef.current) {
        window.clearTimeout(copiedTimerRef.current)
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopied(false)
      }, 1500)
    } catch (err) {
      console.error('[ImageViewer] Copy image failed:', err)
    } finally {
      setIsCopying(false)
    }
  }

  if (error) {
    return (
      <div className="flex size-full items-center justify-center gap-2 text-sm text-destructive">
        <ImageOff className="size-5" />
        {error}
      </div>
    )
  }

  if (!src) {
    return (
      <div className="flex size-full items-center justify-center gap-2 text-sm text-muted-foreground">
        {viewerText('loadingImage')}
      </div>
    )
  }

  return (
    <div className="flex size-full flex-col">
      {/* Toolbar */}
      <div className="flex items-center gap-1 border-b px-3 py-1">
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-[10px]"
          onClick={transform.zoomOut}
        >
          <ZoomOut className="size-3" />
        </Button>
        <span className="min-w-[3rem] text-center text-[10px] text-muted-foreground">
          {Math.round(transform.scale * 100)}%
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-[10px]"
          onClick={transform.zoomIn}
        >
          <ZoomIn className="size-3" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-[10px]"
          onClick={transform.rotate}
        >
          <RotateCw className="size-3" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-[10px]"
          onClick={transform.reset}
        >
          <Maximize2 className="size-3" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-[10px]"
          onClick={handleCopyImage}
          disabled={isCopying}
          title={copied ? 'Copied' : 'Copy image to clipboard'}
          aria-label={copied ? 'Copied' : 'Copy image to clipboard'}
        >
          {isCopying ? (
            <Loader2 className="size-3 animate-spin" />
          ) : copied ? (
            <Check className="size-3 text-green-500" />
          ) : (
            <Copy className="size-3" />
          )}
        </Button>
        <div className="flex-1" />
        <span className="truncate text-[10px] text-muted-foreground/50">{fileName}</span>
      </div>

      {/* Image display —— T-592：初始 scale 由容器与图尺寸算出来，不再是原图裸像素。 */}
      <div className="flex-1 overflow-hidden bg-[repeating-conic-gradient(hsl(var(--muted))_0%_25%,transparent_0%_50%)] bg-[length:16px_16px]">
        <ImageSurface
          src={src}
          alt={fileName}
          transform={transform}
          onError={() => setError('This image format is not supported by the embedded preview.')}
        />
      </div>
    </div>
  )
}
