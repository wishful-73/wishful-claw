/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import { useEffect, useState } from 'react'
import { filePathToMediaUrl, isLocalMediaUrl } from '@renderer/lib/local-media-url'

export interface ImageDimensions {
  width: number
  height: number
}

/**
 * T-041：尺寸缓存的容量上限。
 *
 * 这里只存 `{width, height}` 两个数字，按条目算总占用可以忽略（200 条 × 约 80 字节 key
 * ≈ 16 KB）。上限的作用是防「会话越开越多、缓存条目只增不减」这种慢性增长 ——
 * 不是防单条过大，单条过大由下面的 key 摘要处理。
 */
const IMAGE_DIMENSION_CACHE_LIMIT = 200

/**
 * T-041：缓存 key 的原始字符串长度阈值，超过就转摘要。
 *
 * **这是修内存的关键那一行。** 原实现 key 是 `src:${src}`，而 chat 里的 `src` 在
 * 「工具结果还没落盘」的窗口期是完整 data URL —— 一张 1680×1120 的截图 base64 约
 * 9.6 MB。于是每渲染一张截图，就有一个 9.6 MB 的字符串被 `Map` 强引用到进程退出，
 * 只换来 `{width, height}` 两个数字。反复截图/读图的场景下这就是几分钟涨到 2-4 GB 的
 * 主因之一：**字节数线性增长，且永不回收**（Map 的 key 是强引用，GC 不可能碰）。
 *
 * 阈值取 256：正常 URL / 文件路径远小于它，保持可读；data URL 一律走摘要。
 * 摘要后 key 是定长十六进制串，`Map` 里每条 key 都不再随图片大小变化。
 */
const IMAGE_DIMENSION_CACHE_KEY_MAX = 256

/**
 * T-041：FNV-1a 32 位哈希，输出 8 位十六进制。
 *
 * 用途仅是「给超长字符串生成一个定长、低碰撞的等价 key」。碰撞的后果是尺寸取错，
 * 表现为占位框比例不对、图片加载完会跳一下 —— 不影响正确性，且 32 位在 200 条量级
 * 的碰撞率可以忽略（生日界约 4.7e-6）。刻意不引入 crypto.subtle：它是异步的，
 * 而这里在渲染热路径上同步取值。
 */
function hashCacheKey(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    // >>>0 保证无符号，乘 16777619 用移位拼，避免 Math.imul 之外的精度损失
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * T-041：把可能超长的 key 转成定长形式，超限时附带长度与首尾片段以进一步降碰撞。
 * 未超限的短串原样返回，保持调试时可读。
 */
function shrinkCacheKey(key: string): string {
  if (key.length <= IMAGE_DIMENSION_CACHE_KEY_MAX) return key
  const head = key.slice(0, 32)
  const tail = key.slice(-32)
  return `${head}#${key.length}#${tail}#${hashCacheKey(key)}`
}

const imageDimensionCache = new Map<string, ImageDimensions>()

/**
 * T-041：按插入顺序淘汰最旧的一条（`Map` 保证插入序）。
 *
 * 不用 LRU：读命中时把条目挪到末尾需要 delete + set，会让每个渲染周期都写一次 Map；
 * 而尺寸缓存本质是「同一张图反复读」，插入序淘汰在 200 条容量下命中率已经足够。
 */
function evictDimensionCacheOverflow(): void {
  while (imageDimensionCache.size > IMAGE_DIMENSION_CACHE_LIMIT) {
    const oldest = imageDimensionCache.keys().next()
    if (oldest.done) return
    imageDimensionCache.delete(oldest.value)
  }
}

/**
 * 判断是否「真的远程图片」。
 *
 * T-087：Tauri 下本地媒体地址是 `http://oc-media.localhost/...` 形态（为了让请求
 * 进得了 WebView2 的拦截器），它**长得像 http 但实际是本地文件**。这里必须排掉，
 * 否则会走下面的 `fetchImageBase64` 把整张图读成 base64 塞进 state —— 那正是
 * 「反复读图内存涨到 2-4G」那条路径，本地图不该再走一遍。
 */
function isHttpUrl(value: string): boolean {
  if (isLocalMediaUrl(value)) return false
  return /^https?:\/\//i.test(value)
}

function isDataUrl(value: string): boolean {
  return value.startsWith('data:')
}

function isFileUrl(value: string): boolean {
  return /^file:\/\//i.test(value)
}

function fileUrlToFilePath(fileUrl: string): string {
  try {
    const parsed = new URL(fileUrl)
    if (parsed.protocol !== 'file:') return ''

    const decodedPath = decodeURIComponent(parsed.pathname)
    if (parsed.hostname) {
      return `//${parsed.hostname}${decodedPath}`
    }
    return decodedPath.replace(/^\/([A-Za-z]:\/)/, '$1')
  } catch {
    return ''
  }
}

export function buildImageDimensionCacheKey(src: string, filePath?: string): string {
  return shrinkCacheKey(filePath?.trim() ? `file:${filePath}` : `src:${src}`)
}

export function dataUrlToBlob(dataUrl: string): Blob {
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex === -1) throw new Error('Invalid data URL')

  const metadata = dataUrl.slice(5, commaIndex)
  const data = dataUrl.slice(commaIndex + 1)
  const mimeType = metadata.split(';')[0] || 'application/octet-stream'

  if (metadata.includes(';base64')) {
    const binary = window.atob(data)
    const bytes = new Uint8Array(binary.length)

    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }

    return new Blob([bytes], { type: mimeType })
  }

  return new Blob([decodeURIComponent(data)], { type: mimeType })
}

export function filePathToFileUrl(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const withLeadingSlash =
    /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/')
      ? `/${normalized.replace(/^\/+/, '')}`
      : `/${normalized}`
  return encodeURI(`file://${withLeadingSlash}`)
}

export function getCachedImageDimensions(
  src: string,
  filePath?: string,
  displaySrc?: string
): ImageDimensions | null {
  const sourceDimensions = imageDimensionCache.get(buildImageDimensionCacheKey(src, filePath))
  if (sourceDimensions) return sourceDimensions
  return displaySrc
    ? (imageDimensionCache.get(buildImageDimensionCacheKey(displaySrc)) ?? null)
    : null
}

export function cacheImageDimensions(
  src: string,
  dimensions: ImageDimensions,
  options?: {
    filePath?: string
    displaySrc?: string
  }
): ImageDimensions {
  imageDimensionCache.set(buildImageDimensionCacheKey(src, options?.filePath), dimensions)
  if (options?.displaySrc) {
    // T-041：这里原先直接拼 `display:${displaySrc}`，而 displaySrc 在 http 图片场景下
    // 是 `data:image/png;base64,…` 全量串 —— 同一个坑，一并走摘要。
    imageDimensionCache.set(buildImageDimensionCacheKey(options.displaySrc), dimensions)
  }
  evictDimensionCacheOverflow()
  return dimensions
}

export function useImageDisplaySrc(src?: string, filePath?: string): string {
  const rawSrc = src ?? ''
  const sourceKey = buildImageDimensionCacheKey(rawSrc, filePath)
  const directSrc = (() => {
    if (rawSrc.startsWith('blob:') || isDataUrl(rawSrc)) return rawSrc
    // Local files are streamed via the oc-media protocol — no size limit,
    // unlike the old fs:read-file-binary base64 path.
    const localPath = filePath?.trim() || (isFileUrl(rawSrc) ? fileUrlToFilePath(rawSrc) : '')
    if (localPath) return filePathToMediaUrl(localPath)
    if (rawSrc && !isHttpUrl(rawSrc)) return rawSrc
    return ''
  })()
  const fallbackSrc = isHttpUrl(rawSrc) ? rawSrc : ''
  const [displayState, setDisplayState] = useState<{ key: string; src: string }>({
    key: '',
    src: ''
  })
  const displaySrc = displayState.key === sourceKey ? displayState.src : ''

  useEffect(() => {
    if (directSrc || !rawSrc || !isHttpUrl(rawSrc)) {
      return undefined
    }

    let cancelled = false

    void window.api
      .fetchImageBase64({ url: rawSrc })
      .then((result) => {
        if (cancelled) return
        if (result.data) {
          setDisplayState({
            key: sourceKey,
            src: `data:${result.mimeType || 'image/png'};base64,${result.data}`
          })
        }
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [directSrc, rawSrc, sourceKey])

  return directSrc || displaySrc || fallbackSrc
}
