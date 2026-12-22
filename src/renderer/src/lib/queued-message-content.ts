/**
 * T-711：排队项「立即插入」时的 content 组装。
 *
 * 输入框排队（`handleSendMessage`）不带 `rawParams`，`insertPendingSessionMessageNow`
 * 过去直接发 `item.text` —— 图片块整块丢掉：队列面板有缩略图，插入后聊天窗和模型都看不到图。
 * 这里把 `item.text` 与已落盘的图片块拼成与正常发送（`use-chat-actions` 的 `userContent`）同形的数组。
 */

import type { ContentBlock, ImageBlock } from './api/types'
import { imageAttachmentToContentBlock, type ImageAttachment } from './image-attachments'

/** 排队项附件 → 图片块。已落过盘的附件带上 `filePath`，`attachChatImagePaths` 据此跳过重复落盘。 */
export function queuedImageAttachmentToBlock(image: ImageAttachment): ImageBlock {
  const block = imageAttachmentToContentBlock(image)
  if (!image.filePath) return block
  return { ...block, source: { ...block.source, filePath: image.filePath } }
}

/** 无 `rawParams` 的排队项：文本块在前、图片块在后（与正常发送路径同形）；没有图就退回纯文本。 */
export function buildQueuedInsertContent(text: string, imageBlocks: ImageBlock[]): string | ContentBlock[] {
  if (imageBlocks.length === 0) return text
  return [{ type: 'text', text }, ...imageBlocks]
}
