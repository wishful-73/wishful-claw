/*
 * Wishful Claw 自研：终端长任务结束后唤醒空闲的主会话（T-656）。
 *
 * Worker 侧的 `Terminal { action: "watch" }` 登记一次性订阅；满足退出/静默判据后
 * 直接推 `terminal:task-end`。这里按 session 暂存回执，等主 run 空闲后用会话自己的
 * 模型发一轮唤醒消息，聊天窗里渲染成终端任务回执卡而不是用户气泡。
 */

import * as React from 'react'
import { useChatStore } from '@renderer/stores/chat-store'
import { useAgentStore } from '@renderer/stores/agent-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { prepareSessionWake } from '@renderer/hooks/session-wake'
import {
  buildTerminalTaskWakeMessage,
  type TerminalTaskEndPayload
} from '@renderer/lib/agent/terminal-wake-message'
import { TerminalWakeQueue } from '@renderer/lib/agent/terminal-wake-queue'

const DRAIN_DELAY_MS = 400
const RETRY_DELAY_MS = 1500
const MAX_SEND_ATTEMPTS = 3
const LOG_PREFIX = '[terminal-wakeup]'

const queue = new TerminalWakeQueue()
const retryCounts = new Map<string, number>()
let draining = false
let drainTimer: number | null = null

function normalizePayload(raw: unknown): TerminalTaskEndPayload | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const terminalId = typeof value.terminalId === 'string' ? value.terminalId : ''
  if (!terminalId) return null
  const sessionId = typeof value.sessionId === 'string' && value.sessionId ? value.sessionId : null
  return {
    terminalId,
    sessionId,
    title: typeof value.title === 'string' ? value.title : '',
    reason: typeof value.reason === 'string' ? value.reason : 'exited',
    exitCode: typeof value.exitCode === 'number' ? value.exitCode : null,
    tail: typeof value.tail === 'string' ? value.tail : '',
    until: typeof value.until === 'string' ? value.until : '',
    at: typeof value.at === 'number' ? value.at : Date.now()
  }
}

function retryKey(payload: TerminalTaskEndPayload): string {
  return payload.terminalId || `${payload.title}:${payload.at}`
}

async function drainPendingWakes(): Promise<void> {
  if (draining || queue.size() === 0) return
  draining = true
  let sentOrDropped = false
  try {
    for (const sessionId of queue.sessionIds()) {
      if (queue.countForSession(sessionId) === 0) continue

      const preparation = prepareSessionWake(sessionId, LOG_PREFIX)
      if (!preparation.ok) {
        if (preparation.reason === 'session-missing') {
          let dropped = false
          while (queue.takeNext(sessionId)) {
            // Session was deleted while waiting — drop its receipts.
            dropped = true
          }
          sentOrDropped = sentOrDropped || dropped
        }
        continue
      }

      const payload = queue.takeNext(sessionId)
      if (!payload) continue
      sentOrDropped = true
      const key = retryKey(payload)
      const result = await preparation.send(buildTerminalTaskWakeMessage(payload), {
        messageKind: 'terminal-task-wake'
      })

      if (result === 'sent') {
        retryCounts.delete(key)
      } else {
        const attempts = (retryCounts.get(key) ?? 0) + 1
        if (attempts < MAX_SEND_ATTEMPTS) {
          retryCounts.set(key, attempts)
          queue.add(payload)
          scheduleDrain(RETRY_DELAY_MS)
        } else {
          retryCounts.delete(key)
          console.error(`${LOG_PREFIX} Giving up after ${attempts} attempts:`, payload.terminalId)
        }
      }
    }
  } finally {
    draining = false
    // drain 期间新到的回执、或同一会话多条待发：本轮有推进就再排一次。
    // 若剩下的会话仍处于 active，下一轮不会推进，从而不会空转。
    if (sentOrDropped && queue.size() > 0) scheduleDrain()
  }
}

function scheduleDrain(delay = DRAIN_DELAY_MS): void {
  if (drainTimer !== null) return
  drainTimer = window.setTimeout(() => {
    drainTimer = null
    void drainPendingWakes()
  }, delay)
}

export function useTerminalTaskWakeup(): void {
  React.useEffect(() => {
    const unsubscribeIpc = ipcClient.on('terminal:task-end', (raw) => {
      const payload = normalizePayload(raw)
      if (!payload) return
      if (!payload.sessionId) {
        console.info(`${LOG_PREFIX} Receipt without sessionId — dropping:`, payload.terminalId)
        return
      }
      if (!queue.add(payload)) return
      scheduleDrain()
    })

    const unsubscribeChat = useChatStore.subscribe(() => {
      void drainPendingWakes()
    })
    const unsubscribeAgent = useAgentStore.subscribe(() => {
      void drainPendingWakes()
    })
    // 因 no-provider 留在队列里的回执，用户补配 provider 后也要能自己发出去。
    const unsubscribeSettings = useSettingsStore.subscribe(() => {
      void drainPendingWakes()
    })

    return () => {
      unsubscribeIpc()
      unsubscribeChat()
      unsubscribeAgent()
      unsubscribeSettings()
      if (drainTimer !== null) {
        window.clearTimeout(drainTimer)
        drainTimer = null
      }
    }
  }, [])
}
