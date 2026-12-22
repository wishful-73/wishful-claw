/**
 * 终端回执的按会话待处理队列（T-656）。
 *
 * 纯数据结构，方便测试；hook 负责事件、调度和发送。
 */

import type { TerminalTaskEndPayload } from './terminal-wake-message'

export class TerminalWakeQueue {
  private readonly bySession = new Map<string, Map<string, TerminalTaskEndPayload>>()

  add(payload: TerminalTaskEndPayload): boolean {
    if (!payload.sessionId) return false
    const key = payload.terminalId || `${payload.title}:${payload.at}`
    let items = this.bySession.get(payload.sessionId)
    if (!items) {
      items = new Map()
      this.bySession.set(payload.sessionId, items)
    }
    items.set(key, payload)
    return true
  }

  takeNext(sessionId: string): TerminalTaskEndPayload | undefined {
    const items = this.bySession.get(sessionId)
    if (!items || items.size === 0) return undefined
    const first = items.entries().next().value as [string, TerminalTaskEndPayload] | undefined
    if (!first) return undefined
    items.delete(first[0])
    if (items.size === 0) this.bySession.delete(sessionId)
    return first[1]
  }

  sessionIds(): string[] {
    return [...this.bySession.keys()]
  }

  countForSession(sessionId: string): number {
    return this.bySession.get(sessionId)?.size ?? 0
  }

  size(): number {
    let total = 0
    for (const items of this.bySession.values()) total += items.size
    return total
  }

  clear(): void {
    this.bySession.clear()
  }
}
