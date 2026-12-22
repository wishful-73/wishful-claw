/*
 * Wishful Claw 自研：后台子 agent 完成后唤醒空闲的主会话。
 *
 * 背景：后台子 agent 完成时，Worker 会把报告注入父 run 的消息队列；父 run 已结束
 * （队列关闭）时，报告被缓冲到 session 级通知区。本 hook 监听渲染端 sub_agent_end
 * 事件，把该会话挂上号，在它空闲下来时 drain 缓冲，并以一条用户消息唤醒主会话继续处理。
 *
 * iter-31 S-53 修改：原先固定重试 3 次（800/1600/2400ms），而那三次几乎必然全落
 * 在主 run 仍然活着的时间窗里 —— 每次都被「主 run 活跃」挡回来，之后再没有任何东西
 * 来触发，报告就永远躺在通知区（实测：子代理 08:27 结束，到 08:31 会话里零回推）。
 * 现在改成事件驱动：主 run 活跃时挂着号，等它空闲的那一刻补唤醒。
 */

import * as React from 'react'
import { useChatStore } from '@renderer/stores/chat-store'
import { useAgentStore } from '@renderer/stores/agent-store'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { hasActiveSessionRunForSession } from '@renderer/hooks/use-chat-actions'
import { prepareSessionWake } from '@renderer/hooks/session-wake'
import { backgroundSubAgentCompletions } from '@renderer/lib/agent/sub-agents/background-events'
import {
  buildBackgroundWakeMessage,
  extractWorkerReportAgentName
} from '@renderer/lib/agent/sub-agents/background-wake-message'

/**
 * Worker 在 emit sub_agent_end 之前就把报告写进通知区（T-654 修复了原来的
 * 「先 emit 后写缓冲」竞态）；保留这段延迟作为跨进程传输的兜底。
 */
const DRAIN_DELAY_MS = 400

/** 发送失败 / 暂无 provider 时重排的延迟与次数上限（防止永远发不出去的报告空转）。 */
const RETRY_DELAY_MS = 1500
const MAX_WAKE_ATTEMPTS = 3
const LOG_PREFIX = '[subagent-wakeup]'

/** 有报告待处理、但还没成功送达的会话。主 run 活跃期间就挂在这里等着。 */
const pendingSessions = new Set<string>()

/**
 * 已经从通知区摘出来、但还没成功发出去的报告正文。
 * 通知区的 drain 是破坏性的：发失败后不能再 drain 一次把它拿回来，所以正文留在这里重试。
 */
const pendingContents = new Map<string, string>()

/** 每个会话连续失败的次数（active 等待不算）。 */
const retryCounts = new Map<string, number>()

/** 防重入：store 订阅会被密集触发，同一时刻只跑一轮。 */
let draining = false

let drainTimer: number | null = null

type DrainResult = { ok: true; reports: string[] } | { ok: false }

async function drainBufferedReports(sessionId: string): Promise<DrainResult> {
  try {
    const result = await ipcClient.invoke('agent:drain-sub-agent-notifications', { sessionId })
    const payload = result as { ok?: boolean; messages?: Array<{ content?: unknown }> }
    if (!payload?.ok || !Array.isArray(payload.messages)) return { ok: false }

    const reports: string[] = []
    for (const message of payload.messages) {
      const content = message.content
      if (typeof content === 'string') {
        reports.push(content)
      } else if (Array.isArray(content)) {
        const text = content
          .map((block) => (block && typeof block === 'object' && 'text' in block ? String((block as { text?: unknown }).text ?? '') : ''))
          .filter(Boolean)
          .join('\n')
        if (text) reports.push(text)
      }
    }
    return { ok: true, reports }
  } catch (err) {
    // 失败和「通知区本来就是空」必须区分开：前者要留着重试，后者才是真的没东西可发。
    console.error(`${LOG_PREFIX} Failed to drain buffered reports:`, sessionId, err)
    return { ok: false }
  }
}

/**
 * 单个会话一轮唤醒的结论：
 *   sent / nothing / drop —— 这轮有了结论，外层把会话移出 pending；
 *   wait —— 主 run 还活着，留着挂号等它空闲；
 *   retry —— 这次没送出去（无 provider / drain 失败 / 发送失败），留着 pending 重排。
 */
type WakeOutcome = 'sent' | 'nothing' | 'drop' | 'wait' | 'retry'

async function wakeSession(sessionId: string): Promise<WakeOutcome> {
  // 先把前置条件全部探明再动缓冲：drain 是破坏性的，中途任何 return 都会让报告蒸发。
  // 唤醒也属于「外部投递」，必须用目标会话自己的模型与思考设置（S-167）。
  const preparation = prepareSessionWake(sessionId, LOG_PREFIX)
  if (!preparation.ok) {
    if (preparation.reason === 'active') return 'wait'
    if (preparation.reason === 'session-missing') {
      console.error(`${LOG_PREFIX} Session no longer exists — dropping buffered reports:`, sessionId)
      return 'drop'
    }
    return 'retry'
  }

  let content = pendingContents.get(sessionId)
  if (!content) {
    const drained = await drainBufferedReports(sessionId)
    if (!drained.ok) return 'retry'
    if (drained.reports.length === 0) return 'nothing'

    const reportText = drained.reports.join('\n\n---\n\n')
    // 这条消息会作为一轮新输入发给模型，同时进聊天窗。走统一构造：前缀让渲染端认出
    // 它是后台子 agent 通知卡而不是用户气泡。
    content = buildBackgroundWakeMessage(extractWorkerReportAgentName(drained.reports[0]), reportText)
    pendingContents.set(sessionId, content)
  }

  const sent = await preparation.send(content, { messageKind: 'background-subagent-wake' })
  if (sent === 'sent') {
    pendingContents.delete(sessionId)
    return 'sent'
  }
  return 'retry'
}

async function drainPendingSessions(): Promise<void> {
  if (draining || pendingSessions.size === 0) return
  draining = true
  let progressed = false
  try {
    for (const sessionId of [...pendingSessions]) {
      // 主 run 还活着 —— 报告会随正常队列进入它的下一轮，这里不该 drain
      //（drain 是破坏性的，拿走就没人接力了）。不能就这么算了：挂着号，
      // 等它空闲时再来看。这正是 S-53 修掉的那个洞。
      if (hasActiveSessionRunForSession(sessionId)) continue

      const outcome = await wakeSession(sessionId)
      if (outcome === 'wait') continue
      if (outcome === 'retry') {
        // 没送出去：会话留在 pending 里（不再在结果未知前就 delete），按次数上限重排。
        const attempts = (retryCounts.get(sessionId) ?? 0) + 1
        if (attempts < MAX_WAKE_ATTEMPTS) {
          retryCounts.set(sessionId, attempts)
          scheduleDrain(RETRY_DELAY_MS)
        } else {
          retryCounts.delete(sessionId)
          pendingSessions.delete(sessionId)
          pendingContents.delete(sessionId)
          console.error(`${LOG_PREFIX} Giving up after ${attempts} attempts:`, sessionId)
        }
        continue
      }
      pendingSessions.delete(sessionId)
      retryCounts.delete(sessionId)
      if (outcome === 'drop') pendingContents.delete(sessionId)
      progressed = true
    }
  } finally {
    draining = false
    // 本轮有结论、且还有别的会话挂着：排下一轮（例如紧跟着又来了 completion）。
    if (progressed && pendingSessions.size > 0) scheduleDrain()
  }
}

function scheduleDrain(delay = DRAIN_DELAY_MS): void {
  if (drainTimer !== null) return
  drainTimer = window.setTimeout(() => {
    drainTimer = null
    void drainPendingSessions()
  }, delay)
}

/**
 * Mount once at app root. Watches background sub-agent completions and wakes
 * an idle main session so the report is processed instead of lost.
 */
export function useBackgroundSubAgentWakeup(): void {
  React.useEffect(() => {
    const unsubscribeCompletions = backgroundSubAgentCompletions.on((event) => {
      if (!event.sessionId) return
      pendingSessions.add(event.sessionId)
      scheduleDrain()
    })

    // 主 run 结束时不会再有任何 completion 事件（子代理早就结束了）—— 报告却可能
    // 还挂着号。订阅两个决定「会话是否在跑」的 store，在它空闲的那一刻补一次。
    // 挂着号的会话为空时两个回调都立即返回，开销可忽略。
    const unsubscribeChat = useChatStore.subscribe(() => {
      void drainPendingSessions()
    })
    const unsubscribeAgent = useAgentStore.subscribe(() => {
      void drainPendingSessions()
    })

    // 卸载时把未触发的定时器清掉（HMR / StrictMode 重挂载时由新的订阅接手）。
    if (pendingSessions.size > 0) scheduleDrain()

    return () => {
      unsubscribeCompletions()
      unsubscribeChat()
      unsubscribeAgent()
      if (drainTimer !== null) {
        window.clearTimeout(drainTimer)
        drainTimer = null
      }
    }
  }, [])
}
