/*
 * T-706 刀 3：会话结束自动抽取的纯函数部分（无 store / IPC 依赖，可直接单测）。
 *
 * 运行时编排在 `memory-auto-extract.ts`；这里只放摘录、提示词与去重判断。
 */

import type { ChatMessage } from '@renderer/stores/chat-store/types'
import { buildChatMessageContent } from './chat-message-blocks'

export const MAX_RECENT_MESSAGES = 16
export const MAX_MESSAGE_CHARS = 3000
export const MAX_EXCERPT_CHARS = 24_000
export const MAX_EXISTING_TITLES = 80
export const MIN_MEMORY_CHARS = 8
export const CONTAINMENT_MIN_CHARS = 12

/** 从一条 ChatMessage 里只取正文（text 块）—— 工具调用 / 思考不进摘录。 */
function extractTextBlocks(message: ChatMessage): string {
  const content = buildChatMessageContent(message as unknown as Record<string, unknown>)
  if (typeof content === 'string') return content
  return content
    .filter((block) => block.type === 'text' && typeof (block as { text?: unknown }).text === 'string')
    .map((block) => (block as { text: string }).text)
    .join('\n')
}

/**
 * 取最近 N 条用户 / assistant 正文拼成摘录。回执类消息（`meta.messageKind`，T-708）
 * 不算用户发的话，跳过；压缩摘要（`meta.compactSummary`）也跳过；超长消息截断，总量再截尾。
 */
export function buildConversationExcerpt(messages: ChatMessage[]): string {
  const lines: string[] = []
  for (let i = messages.length - 1; i >= 0 && lines.length < MAX_RECENT_MESSAGES; i -= 1) {
    const message = messages[i]
    if (message.role !== 'user' && message.role !== 'assistant') continue
    if (message.meta?.messageKind) continue
    if (message.meta?.compactSummary) continue
    const text = extractTextBlocks(message).trim()
    if (!text) continue
    const clipped = text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text
    lines.push(`${message.role === 'user' ? 'User' : 'Assistant'}: ${clipped}`)
  }
  lines.reverse()
  let excerpt = lines.join('\n\n')
  if (excerpt.length > MAX_EXCERPT_CHARS) excerpt = excerpt.slice(excerpt.length - MAX_EXCERPT_CHARS)
  return excerpt
}

export function buildMemoryExtractionPrompt(args: {
  excerpt: string
  existingTitles?: string[]
}): string {
  const lines = [
    'You are the WishfulClaw memory extractor.',
    'Read the conversation excerpt and extract ONLY durable memory items worth keeping for future sessions.',
    'Keep: user preferences, project conventions, important decisions, recurring errors and their fixes, facts about the user or project that stay true beyond this chat.',
    'Drop: one-off task chatter, tool mechanics, transient status, and anything already covered by existing memory titles.',
    'Do not include secrets, tokens, private keys, passwords, or private identity details.',
    'Return strict JSON only: {"memories":[{"title":"short title","content":"one self-contained fact"}]}.',
    'If nothing is worth remembering, return {"memories":[]}. Prefer zero items over weak ones.'
  ]
  const titles = (args.existingTitles ?? []).map((title) => title.trim()).filter(Boolean)
  if (titles.length > 0) {
    lines.push(
      '',
      '<existing_memory_titles>',
      titles.slice(0, MAX_EXISTING_TITLES).join('\n'),
      '</existing_memory_titles>'
    )
  }
  lines.push('', '<conversation>', args.excerpt, '</conversation>')
  return lines.join('\n')
}

/**
 * 同内容去重：规范化后相等，或（达到最短包含长度时）互相包含，都算已有。
 * 太短的条目直接判重（等于丢弃）。
 */
export function isDuplicateMemory(normalized: string, existing: string[]): boolean {
  if (normalized.length < MIN_MEMORY_CHARS) return true
  for (const candidate of existing) {
    if (!candidate) continue
    if (candidate === normalized) return true
    if (normalized.length >= CONTAINMENT_MIN_CHARS && candidate.includes(normalized)) return true
    if (candidate.length >= CONTAINMENT_MIN_CHARS && normalized.includes(candidate)) return true
  }
  return false
}
