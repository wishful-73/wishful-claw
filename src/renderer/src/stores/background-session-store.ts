/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 *
 * T-637（2026-12-14）：缓冲半区整条删除：后台会话的消息缓冲三张表、种子写入、
 * 变更入队、立即刷写、快照导出、会话标记、原位改消息、会话状态补建、缓冲清理、
 * 未读计数。这些函数全部只在死链（`session-runtime-router` 的后台分支）里被调用，
 * 而那条链从未接入任何 UI：没有任何组件订阅过这个 store 的缓冲字段，
 * 未读计数写入 7 处、读取 0 处。留着它们等于让「后台会话实时同步」看起来存在。
 * 本文件现在只剩 inbox 半边 —— `ask-user-tool` 在后台会话里往这里投待处理项，是真调用方。
 */

import { create } from 'zustand'
import { immer } from 'zustand/middleware/immer'
import { nanoid } from 'nanoid'

export type PendingInboxItemType =
  | 'ask_user'
  | 'approval'
  | 'preview_ready'
  | 'desktop_control'
  | 'foreground_bash'
  | 'error'

export interface PendingInboxPreviewTarget {
  kind: 'file'
  filePath: string
  viewMode: 'preview' | 'code'
  sshConnectionId?: string
}

export interface PendingInboxItem {
  id: string
  sessionId: string
  type: PendingInboxItemType
  title: string
  description?: string
  toolUseId?: string
  createdAt: number
  resolvedAt?: number
  target?: PendingInboxPreviewTarget
}

interface BackgroundSessionStore {
  inboxItems: PendingInboxItem[]
  blockedCountsBySession: Record<string, number>
  addInboxItem: (item: Omit<PendingInboxItem, 'id' | 'createdAt'> & { id?: string }) => string
  resolveInboxItemByToolUseId: (toolUseId: string) => void
  clearSession: (sessionId: string) => void
}

function incrementBlockedCount(
  counts: Record<string, number>,
  sessionId: string,
  type: PendingInboxItemType
): void {
  if (type === 'error') return
  counts[sessionId] = (counts[sessionId] ?? 0) + 1
}

function decrementBlockedCount(
  counts: Record<string, number>,
  sessionId: string,
  type: PendingInboxItemType
): void {
  if (type === 'error') return
  const next = (counts[sessionId] ?? 1) - 1
  if (next <= 0) {
    delete counts[sessionId]
  } else {
    counts[sessionId] = next
  }
}

function isSamePreviewTarget(
  left?: PendingInboxPreviewTarget,
  right?: PendingInboxPreviewTarget
): boolean {
  if (!left && !right) return true
  if (!left || !right) return false
  return (
    left.kind === right.kind &&
    left.filePath === right.filePath &&
    left.viewMode === right.viewMode &&
    left.sshConnectionId === right.sshConnectionId
  )
}

export const useBackgroundSessionStore = create<BackgroundSessionStore>()(
  immer((set, get) => ({
    inboxItems: [],
    blockedCountsBySession: {},

    addInboxItem: (item) => {
      const toolUseId = item.toolUseId?.trim() || undefined
      const sessionId = item.sessionId
      const type = item.type
      const title = item.title.trim()

      if (!sessionId || !title) return ''

      const existing = get().inboxItems.find(
        (candidate) =>
          candidate.sessionId === sessionId &&
          candidate.type === type &&
          ((toolUseId && candidate.toolUseId === toolUseId) ||
            (!toolUseId &&
              candidate.title === title &&
              candidate.description === item.description &&
              isSamePreviewTarget(candidate.target, item.target)))
      )
      if (existing) return existing.id

      const nextId = item.id?.trim() || nanoid()
      set((state) => {
        state.inboxItems.unshift({
          id: nextId,
          sessionId,
          type,
          title,
          ...(item.description ? { description: item.description } : {}),
          ...(toolUseId ? { toolUseId } : {}),
          ...(item.target ? { target: item.target } : {}),
          createdAt: Date.now()
        })
        incrementBlockedCount(state.blockedCountsBySession, sessionId, type)
      })
      return nextId
    },

    resolveInboxItemByToolUseId: (toolUseId) => {
      if (!toolUseId) return
      set((state) => {
        const remaining: PendingInboxItem[] = []
        for (const item of state.inboxItems) {
          if (item.toolUseId === toolUseId && !item.resolvedAt) {
            decrementBlockedCount(state.blockedCountsBySession, item.sessionId, item.type)
          } else {
            remaining.push(item)
          }
        }
        state.inboxItems = remaining
      })
    },

    clearSession: (sessionId) => {
      set((state) => {
        state.inboxItems = state.inboxItems.filter((item) => item.sessionId !== sessionId)
        delete state.blockedCountsBySession[sessionId]
      })
    }
  }))
)
