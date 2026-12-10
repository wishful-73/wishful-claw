/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import { nanoid } from 'nanoid'
import { filePathToMediaUrl, isLocalMediaUrl } from './local-media-url'
import type { ContentBlock, ImageBlock, UnifiedMessage } from './api/types'
import {
  parseSystemCommandTag,
  stripSystemCommandTag,
  type SystemCommandSnapshot
} from './commands/system-command'

export interface ImageAttachment {
  id: string
  dataUrl: string
  mediaType: string
  /** S-224：图片落盘后的磁盘路径。只剩路径的附件靠它 hydrate 回 base64。 */
  filePath?: string
}

export interface EditableUserMessageDraft {
  text: string
  images: ImageAttachment[]
  command: SystemCommandSnapshot | null
}

export const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
export const MAX_IMAGE_SIZE = 20 * 1024 * 1024 // 20 MB

/**
 * T-627：贴图入口的内联 base64 上限，与运行时 `ImageUploadBudget.MaxImageBase64Chars` 对齐。
 *
 * 以前这条路不降采样：一张 2 MB 的截图直接读成 2.7 M 字符 base64，
 * 单张就把「一轮请求 3 M 字符」的账顶满 —— 同一轮里 agent 再读任何图都会被静默丢掉。
 */
const MAX_ATTACHMENT_BASE64_CHARS = 1_000_000

/** 与 Rust 侧 `encode_for_upload` 一致：视觉模型能消化的长边。 */
const MAX_ATTACHMENT_EDGE = 1568

/** 降尺度递减档位：先保尺寸，再降解析度。 */
const DOWNSCALE_STEPS = [1, 0.75, 0.56, 0.42]
export const QUEUED_IMAGE_ONLY_TEXT = '[User attached images without additional text.]'

const SYSTEM_REMINDER_PATTERN = /<system-remind(?:er)?>[\s\S]*?<\/system-remind(?:er)?>\s*/gi

export function cloneImageAttachments(images?: ImageAttachment[] | null): ImageAttachment[] {
  return (images ?? []).map((image) => ({ ...image }))
}

function normalizeImageMediaType(image: ImageBlock): string {
  return image.source.mediaType || 'image/png'
}

function stripSystemRemindersOnly(text: string): string {
  return text.replace(SYSTEM_REMINDER_PATTERN, '').trim()
}

function extractTextBlocks(content: string | ContentBlock[]): string[] {
  if (typeof content === 'string') {
    return [content]
  }

  if (!Array.isArray(content)) {
    return []
  }

  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
}

export function imageBlockToAttachment(image: ImageBlock): ImageAttachment | null {
  if (image.source.type === 'base64' && image.source.data) {
    const mediaType = normalizeImageMediaType(image)
    return {
      id: nanoid(),
      dataUrl: `data:${mediaType};base64,${image.source.data}`,
      mediaType,
      ...(image.source.filePath ? { filePath: image.source.filePath } : {})
    }
  }

  // S-224：落库时 base64 被剥掉、只剩 filePath。预览走 oc-media 协议，
  // 真正发给模型前由 `hydrateImageAttachmentsFromFilePaths` 读回字节。
  if (image.source.filePath) {
    return {
      id: nanoid(),
      dataUrl: filePathToMediaUrl(image.source.filePath),
      mediaType: normalizeImageMediaType(image),
      filePath: image.source.filePath
    }
  }

  if (image.source.type === 'url' && image.source.url) {
    const mediaType = normalizeImageMediaType(image)
    return {
      id: nanoid(),
      dataUrl: image.source.url,
      mediaType
    }
  }

  return null
}

export function imageAttachmentToContentBlock(image: ImageAttachment): ImageBlock {
  if (image.dataUrl.startsWith('data:')) {
    const [meta, data = ''] = image.dataUrl.split(',', 2)
    const matchedMediaType = /^data:([^;]+);base64$/i.exec(meta)?.[1]

    return {
      type: 'image',
      source: {
        type: 'base64',
        mediaType: image.mediaType || matchedMediaType || 'image/png',
        data
      }
    }
  }

  return {
    type: 'image',
    source: {
      type: 'url',
      mediaType: image.mediaType || 'image/png',
      url: image.dataUrl
    }
  }
}

export type ReadBinaryFileFn = (filePath: string) => Promise<{ data?: string; error?: string }>

/**
 * S-224：把只剩 `filePath` 的附件读回 base64。
 *
 * 落库剥掉 `data` 之后，历史消息「编辑重发」拿到的是 `oc-media://` 地址；
 * 主进程三处请求构建器只认 `source.data`，不读回来就整块丢图。
 * 读不回来的图直接丢弃（记一条 warn），不阻断发送。
 */
export async function hydrateImageAttachmentsFromFilePaths(
  images: ImageAttachment[],
  readBinary: ReadBinaryFileFn
): Promise<ImageAttachment[]> {
  const hydrated: ImageAttachment[] = []

  for (const image of images) {
    const needsHydrate = Boolean(image.filePath) && isLocalMediaUrl(image.dataUrl)
    if (!needsHydrate) {
      hydrated.push(image)
      continue
    }

    try {
      const result = await readBinary(image.filePath as string)
      if (!result?.data) {
        console.warn(
          '[image-attachments] 读回图片失败，已丢弃此图',
          result?.error ?? image.filePath
        )
        continue
      }
      hydrated.push({ ...image, dataUrl: `data:${image.mediaType};base64,${result.data}` })
    } catch (error) {
      console.warn('[image-attachments] 读回图片异常，已丢弃此图', error)
    }
  }

  return hydrated
}

export function stripSystemReminders(text: string): string {
  return text.replace(SYSTEM_REMINDER_PATTERN, '').trim()
}

export function normalizeEditableText(text: string): string {
  const withoutCommand = stripSystemCommandTag(text)
  const normalized = stripSystemReminders(withoutCommand).trim()
  return normalized === QUEUED_IMAGE_ONLY_TEXT ? '' : normalized
}

export function extractEditableCommand(
  content: string | ContentBlock[]
): SystemCommandSnapshot | null {
  const textBlocks = extractTextBlocks(content)

  for (const blockText of textBlocks) {
    const parsed = parseSystemCommandTag(blockText)
    if (parsed) {
      return parsed.command
    }
  }

  return null
}

export function extractEditableText(content: string | ContentBlock[]): string {
  const textBlocks = extractTextBlocks(content)
  const textParts: string[] = []
  let commandExtracted = false

  for (const blockText of textBlocks) {
    let normalized = blockText

    if (!commandExtracted) {
      const parsed = parseSystemCommandTag(normalized)
      if (parsed) {
        commandExtracted = true
        normalized = parsed.remainingText
      }
    }

    normalized = stripSystemRemindersOnly(normalized)
    if (!normalized) continue
    textParts.push(normalized)
  }

  const merged = textParts.join('\n').trim()
  return merged === QUEUED_IMAGE_ONLY_TEXT ? '' : merged
}

export function extractEditableImages(content: string | ContentBlock[]): ImageAttachment[] {
  if (typeof content === 'string' || !Array.isArray(content)) {
    return []
  }

  return content
    .filter((block): block is ImageBlock => block.type === 'image')
    .map(imageBlockToAttachment)
    .filter((image): image is ImageAttachment => Boolean(image))
}

export function extractEditableUserMessageDraft(
  content: string | ContentBlock[]
): EditableUserMessageDraft {
  return {
    text: extractEditableText(content),
    images: extractEditableImages(content),
    command: extractEditableCommand(content)
  }
}

export function isEditableUserMessage(message: UnifiedMessage): boolean {
  if (message.role !== 'user') {
    return false
  }

  const draft = extractEditableUserMessageDraft(message.content)
  return hasEditableDraftContent(draft)
}

export function hasEditableDraftContent(
  draft: Pick<EditableUserMessageDraft, 'text' | 'images' | 'command'>
): boolean {
  return draft.text.trim().length > 0 || draft.images.length > 0 || Boolean(draft.command)
}

export function areImageAttachmentsEqual(
  left: ImageAttachment[],
  right: ImageAttachment[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false

  for (let index = 0; index < left.length; index += 1) {
    const leftImage = left[index]
    const rightImage = right[index]
    if (
      leftImage.id !== rightImage.id ||
      leftImage.dataUrl !== rightImage.dataUrl ||
      leftImage.mediaType !== rightImage.mediaType ||
      // 必须比 filePath：同一张图「还没落盘 → 已落盘」是两次不同状态，
      // 若判为相等，调用方会跳过落盘，落库时就留下一个既没路径又有 base64 的块。
      leftImage.filePath !== rightImage.filePath
    ) {
      return false
    }
  }

  return true
}

function areSystemCommandsEqual(
  left: SystemCommandSnapshot | null,
  right: SystemCommandSnapshot | null
): boolean {
  if (left === right) return true
  if (!left || !right) return !left && !right
  return left.name === right.name && left.content === right.content
}

export function areEditableUserMessageDraftsEqual(
  left: EditableUserMessageDraft,
  right: EditableUserMessageDraft
): boolean {
  return (
    left.text === right.text &&
    areImageAttachmentsEqual(left.images, right.images) &&
    areSystemCommandsEqual(left.command, right.command)
  )
}

function readAsDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(blob)
  })
}

/** 把已解码的位图画进画布并编码成 dataUrl。编不出来（上下文丢失）返回 null。 */
function encodeOnCanvas(source: ImageBitmap, scale: number, mediaType: string): string | null {
  const width = Math.max(1, Math.round(source.width * scale))
  const height = Math.max(1, Math.round(source.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return null

  // JPEG 没有 alpha：透明截图直接编码会变成黑块，必须先铺白底。PNG 保留透明。
  if (mediaType === 'image/jpeg') {
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
  }

  context.drawImage(source, 0, 0, width, height)
  return canvas.toDataURL(mediaType, 0.9)
}

/**
 * T-627（§4.2）：贴图入口降采样，把 base64 压到一轮请求装得下的量级。
 *
 * `imageOrientation: 'from-image'` 让手机拍的 JPEG 按 EXIF 摆正 —— 否则降尺度会把图转倒。
 * 解不出来或缩到最小仍超预算时返回 null，由调用方回落到原图（宁可让运行时那层去判，
 * 也不要因为压缩失败把用户的图直接吃掉）。
 */
async function fileToDownsampledAttachment(file: File): Promise<ImageAttachment | null> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    return null
  }

  try {
    const longest = Math.max(bitmap.width, bitmap.height)
    for (const step of DOWNSCALE_STEPS) {
      const scale = Math.min(1, (MAX_ATTACHMENT_EDGE * step) / longest)
      const dataUrl = encodeOnCanvas(bitmap, scale, file.type)
      if (!dataUrl) return null
      // dataUrl 比纯 base64 多一个几十字符的 `data:image/…;base64,` 头部，忽略即可。
      if (dataUrl.length <= MAX_ATTACHMENT_BASE64_CHARS) {
        return { id: nanoid(), dataUrl, mediaType: file.type }
      }
    }
    return null
  } finally {
    bitmap.close()
  }
}

export async function fileToImageAttachment(file: File): Promise<ImageAttachment | null> {
  if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) return null

  if (file.size > MAX_IMAGE_SIZE) return null

  // GIF 不降采样：画布编码会把动画压成静态帧，动图本来就少见，保持原样。
  if (file.type !== 'image/gif') {
    const downsampled = await fileToDownsampledAttachment(file)
    if (downsampled) return downsampled
  }

  const dataUrl = await readAsDataUrl(file)
  return dataUrl ? { id: nanoid(), dataUrl, mediaType: file.type } : null
}
