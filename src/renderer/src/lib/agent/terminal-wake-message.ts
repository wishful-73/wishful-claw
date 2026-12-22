/**
 * 终端长任务结束回执消息（T-656）。
 *
 * 与后台子 agent 唤醒消息同一个思路：role 是 user（模型要把它当陈述读），
 * 但用户没有发过这条，渲染端必须认出它并画成通知卡，不能画成用户气泡。
 */

import type { UnifiedMessage } from '@renderer/lib/api/types'

export const TERMINAL_WAKE_PREFIX = '[Terminal task ended]:'
export const TERMINAL_WAKE_TRAILER = '终端任务已结束，请基于上面的回执继续处理。'

export interface TerminalTaskEndPayload {
  terminalId: string
  sessionId: string | null
  title: string
  reason: string
  exitCode?: number | null
  tail: string
  until: string
  at: number
}

export interface ParsedTerminalTaskWake {
  title: string
  terminalId: string
  reason: string
  exitCode: number | null
  until: string
  tail: string
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        !!block &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
    )
    .map((block) => block.text)
    .join('\n')
    .trim()
}

export function buildTerminalTaskWakeMessage(payload: TerminalTaskEndPayload): string {
  const title = (payload.title || payload.terminalId || 'terminal').replace(/\s+/g, ' ').trim()
  const lines = [
    `${TERMINAL_WAKE_PREFIX} ${title}`,
    `terminalId: ${payload.terminalId}`,
    `title: ${title}`,
    `reason: ${payload.reason}`
  ]
  if (typeof payload.exitCode === 'number') lines.push(`exitCode: ${payload.exitCode}`)
  if (payload.until) lines.push(`until: ${payload.until}`)
  const tail = (payload.tail ?? '').replace(/\r\n?/g, '\n').trimEnd()
  lines.push('', tail || '(no output)', '', TERMINAL_WAKE_TRAILER)
  return lines.join('\n')
}

export function isTerminalTaskWakeContent(content: unknown): boolean {
  return textOfContent(content).startsWith(TERMINAL_WAKE_PREFIX)
}

export function isTerminalTaskWakeMessage(message: UnifiedMessage | null | undefined): boolean {
  if (!message || message.role !== 'user') return false
  // T-708：meta.messageKind 主判据，前缀兜底老数据。
  if (message.meta?.messageKind === 'terminal-task-wake') return true
  return isTerminalTaskWakeContent(message.content)
}

export function parseTerminalTaskWakeMessage(content: unknown): ParsedTerminalTaskWake | null {
  const text = textOfContent(content)
  if (!text.startsWith(TERMINAL_WAKE_PREFIX)) return null

  const lineEnd = text.indexOf('\n')
  const header = lineEnd >= 0 ? text.slice(0, lineEnd) : text
  const title = header.slice(TERMINAL_WAKE_PREFIX.length).trim() || 'terminal'
  if (lineEnd < 0) {
    return { title, terminalId: '', reason: '', exitCode: null, until: '', tail: '' }
  }

  let rest = text.slice(lineEnd + 1)
  const trailerSuffix = `\n\n${TERMINAL_WAKE_TRAILER}`
  if (rest.endsWith(trailerSuffix)) rest = rest.slice(0, -trailerSuffix.length)

  const split = rest.indexOf('\n\n')
  const headerBlock = split >= 0 ? rest.slice(0, split) : rest
  const tail = split >= 0 ? rest.slice(split + 2).trimEnd() : ''

  let terminalId = ''
  let parsedTitle = title
  let reason = ''
  let exitCode: number | null = null
  let until = ''
  for (const line of headerBlock.split('\n')) {
    const match = /^([A-Za-z][A-Za-z0-9]*):[ \t]*(.*)$/.exec(line.trim())
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (key === 'terminalid') terminalId = value
    else if (key === 'title' && value) parsedTitle = value
    else if (key === 'reason') reason = value
    else if (key === 'until') until = value
    else if (key === 'exitcode' && /^-?\d+$/.test(value)) exitCode = Number.parseInt(value, 10)
  }

  return { title: parsedTitle, terminalId, reason, exitCode, until, tail }
}
