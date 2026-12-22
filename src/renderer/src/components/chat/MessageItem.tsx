/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import * as React from 'react'
import { SlideIn } from '@renderer/components/animate-ui'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { resolveKeyed } from '@renderer/lib/slots/registry'
import { UserMessage } from './UserMessage'
import { AssistantMessage } from './AssistantMessage'
import { ContextCompressionMessage } from './ContextCompressionMessage'
import type { UnifiedMessage, ToolResultContent } from '@renderer/lib/api/types'
import type { RenderableChatItem } from './renderable-chat-items'
import type { RequestRetryState, ToolCallState } from '@renderer/lib/agent/types'
import type { EditableUserMessageDraft } from '@renderer/lib/image-attachments'
import { extractUnifiedMessageText, isCompactSummaryLikeMessage } from '@renderer/lib/agent/context-compression'
import { isBackgroundWakeMessage } from '@renderer/lib/agent/sub-agents/background-wake-message'
import { isTerminalTaskWakeMessage } from '@renderer/lib/agent/terminal-wake-message'
import {
  AgentWakeNotification,
  TerminalTaskWakeNotification
} from './MessageWakeNotifications'
import { isRealUserTurn } from '@renderer/lib/agent/context-compression-display'
import { dshTurnLocationFor, useDshChatNodesForMessage, type DshTurnLocation } from '@renderer/lib/plugins/dsh-chat-snapshot'
import { useChatStore } from '@renderer/stores/chat-store'
import { useUIStore } from '@renderer/stores/ui-store'

type MessageRenderMode = 'default' | 'transcript' | 'static'

interface MessageItemProps {
  item?: RenderableChatItem
  message?: UnifiedMessage
  messageId: string
  sessionId?: string | null
  sessionAssistantMessageIds?: readonly string[]
  sessionToolUseIds?: readonly string[]
  isStreaming?: boolean
  isLastUserMessage?: boolean
  isLastAssistantMessage?: boolean
  disableAnimation?: boolean
  onEditUserMessage?: (messageId: string, draft: EditableUserMessageDraft) => void
  toolResults?: Map<string, { content: ToolResultContent; isError?: boolean }>
  liveToolCallMap?: Map<string, ToolCallState> | null
  renderMode?: MessageRenderMode
  hiddenToolUseIds?: Set<string>
  requestRetryState?: RequestRetryState | null
}

// NOTE: getContentSignal / getToolUseInputSignal used to be called by areEqual for
// every render, scanning the tail of each message's content on every memo check. With
// multiple agents streaming in parallel that turned into a hot path (N messages × deep
// scans × RAF tick). The store now stamps a monotonic `_revision` counter on any message
// it mutates (bumpMessageRevision in chat-store.ts), so areEqual can do a single integer
// compare instead. These helpers are kept only for messages that somehow arrive without
// a _revision (e.g. legacy DB rows loaded before the field existed).
function getContentFallbackSignal(content: UnifiedMessage['content']): string {
  if (typeof content === 'string') return `s:${content.length}`
  return `a:${content.length}`
}


/**
 * T-626-40：本仓渲染项种类 → 上游 `ChatNodeKind` key 的近似映射（本仓无上游 ChatNode 模型，
 * 只映射可判定的本地种类；其余返回 null，不派发、回落内置分派）。
 */
function resolveChatNodeKindKey(
  item: RenderableChatItem | undefined,
  message: UnifiedMessage | undefined
): string | null {
  if (item?.kind === 'context-compression') return 'context-compression'
  if (item?.kind === 'live-compression') return 'live-compression'
  const role = item?.kind === 'message' ? item.message.role : message?.role
  return role === 'user' || role === 'assistant' ? role : null
}

/**
 * T-626：`conversation.chat.turnTail`（我们映射在 `message.bubble.tail`）的 owner props。
 *
 * 上游 `TurnTailOwnerProps = { turn: TurnLocation, seq, openFile }`，插件（dsh-cheso-design）
 * 直接读 `turn.data.get(key)` —— 不传 `turn` 就是 `Cannot read properties of undefined (reading 'data')`。
 * 回合号按「真实用户轮」（`isRealUserTurn`）数到这条消息为止；回合业务数据见 `dsh-chat-snapshot`。
 */
function resolveDshTailOwnerProps(
  sessionId: string | null | undefined,
  messageId: string,
  fallbackSeq: number
): { turn: DshTurnLocation; seq: number; openFile: (path: string) => void } {
  let turnNumber = 0
  let seq = fallbackSeq
  if (sessionId) {
    const state = useChatStore.getState()
    const index = state.sessionsById[sessionId]
    const messages = typeof index === 'number' ? state.sessions[index]?.messages : undefined
    if (messages) {
      for (let i = 0; i < messages.length; i += 1) {
        if (isRealUserTurn(messages[i])) turnNumber += 1
        if (messages[i].id === messageId) {
          seq = i
          break
        }
      }
    }
  }
  return {
    turn: dshTurnLocationFor(Math.max(turnNumber - 1, 0)),
    seq,
    openFile: (path: string): void => {
      useUIStore.getState().openFilePreview(path, undefined, undefined, sessionId ?? undefined, undefined, undefined)
    }
  }
}

function MessageItemInner({
  message,
  messageId,
  sessionId,
  sessionAssistantMessageIds,
  sessionToolUseIds,
  isStreaming,
  isLastUserMessage,
  isLastAssistantMessage,
  disableAnimation,
  onEditUserMessage,
  toolResults,
  liveToolCallMap,
  item,
  renderMode = 'default',
  hiddenToolUseIds,
  requestRetryState
}: MessageItemProps): React.JSX.Element | null {
  // T-626-40：dsh 的 `conversation.chat.node`（聊天节点渲染器，keyed 座，key = ChatNodeKind）。
  // Hook 必须在下方提前返回之前无条件调用。
  const chatNodeEntries = useSlotEntries('conversation.chat.node')
  // T-626-77：折叠器挂到这条消息上的插件 chat 节点（如 dsh-cheso-design 的提问时间线）。
  const dshChatNodes = useDshChatNodesForMessage(messageId)
  const dshChatNodeElements =
    dshChatNodes.length === 0 ? null : (
      <>
        {dshChatNodes.map((node) => (
          <SlotOutlet
            key={node.key}
            name="conversation.chat.node"
            entryKey={node.kind}
            props={{ node }}
          />
        ))}
      </>
    )
  const effectiveMessage = item?.kind === 'message' ? item.message : message
  // T-626-40：按本地渲染项种类映射上游 key 派发；命中时由插件节点渲染器接管，
  // 未命中 / 无插件回落既有内置分派（owner props 传本仓可得子集）。
  const chatNodeKind = resolveChatNodeKindKey(item, effectiveMessage)
  if (chatNodeKind !== null && resolveKeyed(chatNodeEntries, chatNodeKind) !== null) {
    if (item?.kind === 'message' && (!effectiveMessage || effectiveMessage.id !== messageId)) {
      return null
    }
    return (
      <SlotOutlet
        name="conversation.chat.node"
        entryKey={chatNodeKind}
        props={{
          kind: chatNodeKind,
          item,
          message: effectiveMessage,
          messageId,
          sessionId,
          isStreaming,
          renderMode
        }}
      />
    )
  }
  if (item?.kind === 'context-compression') {
    return <ContextCompressionMessage message={item.summary} boundary={item.boundary} trigger={item.trigger} />
  }
  if (item?.kind === 'live-compression') {
    return <ContextCompressionMessage draft={item.draft} trigger={item.trigger} isLive />
  }
  if (!effectiveMessage || effectiveMessage.id !== messageId) return null

  // T-626：气泡尾部座位（`conversation.chat.turnTail`）的 owner props（turn / seq / openFile）。
  // 无插件注册时 SlotOutlet 直接返回 null，成本只是一次 O(消息数) 的回合号计算。
  const tailOwner = resolveDshTailOwnerProps(sessionId, effectiveMessage.id, 0)
  const tailSlotProps = {
    messageId: effectiveMessage.id,
    role: effectiveMessage.role,
    ...tailOwner
  }

  const inner = (() => {
    switch (effectiveMessage.role) {
      case 'user': {
        if (isCompactSummaryLikeMessage(effectiveMessage)) return null
        // T-656：终端长任务回执也不是用户发的气泡。
        if (isTerminalTaskWakeMessage(effectiveMessage)) {
          return <TerminalTaskWakeNotification content={extractUnifiedMessageText(effectiveMessage)} />
        }
        // 后台子 agent 的报告是系统交回来的，用户没发过这条 —— 渲染成通知卡而不是气泡。
        if (isBackgroundWakeMessage(effectiveMessage)) {
          return <AgentWakeNotification content={extractUnifiedMessageText(effectiveMessage)} />
        }
        return (
          <UserMessage
            messageId={effectiveMessage.id}
            content={effectiveMessage.content}
            meta={effectiveMessage.meta}
            source={effectiveMessage.source}
            isLast={isLastUserMessage}
            createdAt={effectiveMessage.createdAt}
            onEdit={onEditUserMessage}
          />
        )
      }
      case 'assistant':
        return (
          <AssistantMessage
            content={effectiveMessage.content}
            isStreaming={isStreaming}
            usage={effectiveMessage.usage}
            toolResults={toolResults}
            // 压缩会把一条 assistant 消息切成多个渲染片段，片段 id 带 `:compression-*` 后缀，
            // 不是库里真实的消息 id。分叉/重试/删除这类操作要按真实 id 回查，必须用 originMessageId。
            msgId={item?.kind === 'message' ? item.originMessageId : effectiveMessage.id}
            sessionId={sessionId}
            sessionAssistantMessageIds={sessionAssistantMessageIds}
            sessionToolUseIds={sessionToolUseIds}
            isLastAssistantMessage={isLastAssistantMessage}
            liveToolCallMap={liveToolCallMap}
            // 两个时间戳都往下传：action-bar 用 updatedAt 显示结束时间，并靠这一对算耗时。
            createdAt={effectiveMessage.createdAt}
            updatedAt={effectiveMessage.updatedAt}
            // 被压缩切分的消息，末段还要报整轮总耗时（片段信息挂在渲染项上，不在消息里）。
            totalElapsedMs={item?.kind === 'message' ? item.fragment?.totalElapsedMs : undefined}
            // 前半截没有收尾正文，尾部提示得据实说「上下文已压缩」，不能说「任务暂告一段落」。
            fragmentPosition={item?.kind === 'message' ? item.fragment?.position : undefined}
            renderMode={renderMode}
            hiddenToolUseIds={hiddenToolUseIds}
            requestRetryState={isLastAssistantMessage ? requestRetryState : null}
            requestDebugInfo={effectiveMessage.debugInfo}
            meta={effectiveMessage.meta}
            preToolPhase={effectiveMessage.preToolPhase}
            memoryRecall={effectiveMessage.memoryRecall}
          />
        )
      default:
        return null
    }
  })()

  if (!inner) return null

  if (disableAnimation) {
    // Tail rows skip the motion SlideIn (spring transforms fight bottom-pinned
    // auto-scroll); a one-shot CSS enter keeps arrival visible at zero per-render
    // cost and is neutralized globally by data-animations='disabled'.
    return (
      <div className="group/ts relative animate-in fade-in-0 slide-in-from-bottom-1 duration-200">
        {inner}
        {dshChatNodeElements}
        <SlotOutlet name="message.bubble.tail" props={tailSlotProps} />
      </div>
    )
  }

  return (
    <SlideIn className="group/ts relative" direction="up" offset={10} duration={0.3}>
      {inner}
      {dshChatNodeElements}
      <SlotOutlet name="message.bubble.tail" props={tailSlotProps} />
    </SlideIn>
  )
}

function areToolResultsEqual(
  a?: Map<string, { content: ToolResultContent; isError?: boolean }>,
  b?: Map<string, { content: ToolResultContent; isError?: boolean }>
): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  if (a.size !== b.size) return false

  for (const [id, value] of a) {
    const other = b.get(id)
    if (!other) return false
    if (other.isError !== value.isError) return false
    if (other.content !== value.content) return false
  }

  return true
}

function areStringSetsEqual(a?: Set<string>, b?: Set<string>): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  if (a.size !== b.size) return false

  for (const value of a) {
    if (!b.has(value)) return false
  }

  return true
}

function areStringArraysEqual(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  if (a.length !== b.length) return false

  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }

  return true
}

function areRequestRetryStatesEqual(
  a?: RequestRetryState | null,
  b?: RequestRetryState | null
): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  return (
    a.attempt === b.attempt &&
    a.maxAttempts === b.maxAttempts &&
    a.delayMs === b.delayMs &&
    a.statusCode === b.statusCode &&
    a.reason === b.reason
  )
}

function areEqual(prev: MessageItemProps, next: MessageItemProps): boolean {
  if (prev.item !== next.item) return false
  if (prev.message !== next.message) {
    const prevRevision = prev.message?._revision
    const nextRevision = next.message?._revision
    if (prevRevision !== undefined || nextRevision !== undefined) {
      if (prevRevision !== nextRevision) return false
    } else if (
      prev.message && next.message &&
      getContentFallbackSignal(prev.message.content) !== getContentFallbackSignal(next.message.content)
    ) {
      return false
    }
  }

  return (
    prev.messageId === next.messageId &&
    prev.sessionId === next.sessionId &&
    areStringArraysEqual(prev.sessionAssistantMessageIds, next.sessionAssistantMessageIds) &&
    areStringArraysEqual(prev.sessionToolUseIds, next.sessionToolUseIds) &&
    prev.isStreaming === next.isStreaming &&
    prev.isLastUserMessage === next.isLastUserMessage &&
    prev.isLastAssistantMessage === next.isLastAssistantMessage &&
    prev.disableAnimation === next.disableAnimation &&
    prev.onEditUserMessage === next.onEditUserMessage &&
    areToolResultsEqual(prev.toolResults, next.toolResults) &&
    prev.liveToolCallMap === next.liveToolCallMap &&
    prev.renderMode === next.renderMode &&
    areStringSetsEqual(prev.hiddenToolUseIds, next.hiddenToolUseIds) &&
    areRequestRetryStatesEqual(prev.requestRetryState, next.requestRetryState)
  )
}

export const MessageItem = React.memo(MessageItemInner, areEqual)
