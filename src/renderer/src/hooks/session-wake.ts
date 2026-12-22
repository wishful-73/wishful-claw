/*
 * 往已有会话发一条「系统唤醒」消息的统一入口（T-656）。
 *
 * 后台子 agent 回执与终端长任务回执共用：两者都是主 run 结束后才到的外部消息，
 * 必须走会话自己的 provider/model/scope/permission，而不能读全局配置。
 */

import type { MessageMeta } from '@renderer/lib/api/types'
import { useChatStore } from '@renderer/stores/chat-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import {
  buildProviderPayload,
  hasActiveSessionRunForSession,
  resolveSendModel
} from '@renderer/hooks/use-chat-actions'

export type SessionWakePreparation =
  | { ok: false; reason: 'session-missing' | 'active' | 'no-provider' }
  | { ok: true; send: (content: string, meta?: MessageMeta) => Promise<'sent' | 'failed'> }

/**
 * 先检查会话、活跃状态和目标模型，再让调用方决定是否消费待处理数据。
 * 这样「没有可用 provider」时不会把待处理消息先摘掉后丢掉。
 */
export function prepareSessionWake(sessionId: string, logPrefix: string): SessionWakePreparation {
  const chatStore = useChatStore.getState()
  const session = chatStore.sessions.find((candidate) => candidate.id === sessionId)
  if (!session) return { ok: false, reason: 'session-missing' }
  if (hasActiveSessionRunForSession(sessionId)) return { ok: false, reason: 'active' }

  const resolved = resolveSendModel(sessionId)
  if (!resolved) {
    console.error(`${logPrefix} No provider/model for session — cannot wake session:`, sessionId)
    return { ok: false, reason: 'no-provider' }
  }

  const settings = useSettingsStore.getState()
  return {
    ok: true,
    send: async (content: string, meta?: MessageMeta) => {
      try {
        const started = await chatStore.sendMessage({
          provider: buildProviderPayload(resolved.provider, resolved.modelId, settings),
          // T-708：消息种类同时挂两层 ——
          //  · messages[0].meta：随 wire 消息进 Worker，C# 压缩/召回判据读它（role 仍是 user）；
          //  · 顶层 meta：挂到乐观消息并随 dbUpsertMessage 落库，恢复后 ConvertToWireMessage 再写出。
          messages: [{ role: 'user', content, ...(meta ? { meta } : {}) }],
          meta,
          sessionId,
          workingFolder: session.scope === 'project' ? session.workingFolder : undefined,
          sshConnectionId: session.scope === 'project' ? session.sshConnectionId : undefined,
          projectId: session.scope === 'project' ? session.projectId : undefined,
          scope: session.scope,
          collaborationMode: session.collaborationMode,
          runtimeRole: 'sessionAgent',
          permissionMode: session.permissionMode,
          maxIterations: 0,
          maxParallelTools: settings.maxParallelToolCalls,
          maxConcurrentSubAgents: settings.maxConcurrentSubAgents,
          personaId: settings.defaultPersonaId ?? undefined,
          language: settings.language,
          userRules: settings.systemPrompt || undefined,
          contextCompressionEnabled: settings.contextCompressionEnabled,
          contextCompressionThreshold: settings.contextCompressionThreshold,
          sandboxEnabled: settings.sandboxEnabled
        })
        // sendMessage 以 resolve(false) 表达「未受理」（Worker 拒绝 / 无会话），不抛异常，
        // 只 try/catch 会把失败当成功，唤醒方就会把没人接的报告当成已送达。
        if (!started) {
          console.error(`${logPrefix} Wake message was not accepted:`, sessionId)
          return 'failed'
        }
        return 'sent'
      } catch (err) {
        console.error(`${logPrefix} Failed to send wake message:`, sessionId, err)
        return 'failed'
      }
    }
  }
}
