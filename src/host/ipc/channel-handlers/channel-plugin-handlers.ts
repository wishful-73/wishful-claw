// 500 行豁免（2026-11-10，行数以实际为准）：AGENTS.md §大文件拆分 第 5 条「拆得动，但代价大于收益」。
//
// 本文件剩下的部分分两类，都不适合再拆：
//   1. 对外执行器 `sendChannelMessage` / `executePluginAction` —— 被反向请求分发直接调用
//      （非渲染层发消息的唯一入口）。它们共享 `activeChannelManager` 这个模块级单例，
//      而实例是在 registerPluginHandlers 里注入的；拆到别的文件就得把这份单例搬出去，
//      变成跨文件共享可变状态（第 5 条明确点名的代价）。
//   2. `resolveSendService` 的**回退判据** —— 记录实例不在跑时要按 type 找同类型的
//      其它运行实例，让定时回复在实例被替换后仍能送达。这条判据跨「实例列表」与
//      「运行中服务表」两份状态，是 S-152 那类静默丢消息的根因所在，必须在一个地方看全。
//
// 已按职责拆出的部分：
//   - 插件 CRUD 注册表 → channel-plugin-crud-handlers.ts
//   - 微信扫码登录 → channel-plugin-weixin-login-handlers.ts
/**
 * Plugin CRUD + session management + streaming IPC handlers.
 *
 * Extracted from channel-handlers.ts.
 */

import type { MessagingChannelService } from '../../channels/channel-types'
import { ChannelManager } from '../../channels/channel-manager'
import { extractMessage, extractStack, logError, logInfo } from '../../lib/logger'
import {
  activeChannelManager,
  setActiveChannelManager,
  registerChannelMessagePackHandler,
  readPlugins,
  readGlobalSettings,
  notifyRenderer,
} from './channel-handler-utils'
import { registerPluginSessionHandlers } from './channel-plugin-session-handlers'
import { registerPluginStreamHandlers } from './channel-plugin-stream-handlers'
import { registerPluginCrudHandlers } from './channel-plugin-crud-handlers'
import { registerPluginWeixinLoginHandlers } from './channel-plugin-weixin-login-handlers'

let _handlersRegistered = false


// ── Exported action executors (used by reverse-request dispatch) ──

export interface SendChannelMessageArgs {
  pluginId: string
  /** Optional assertion used by background callers to avoid sending through a mismatched channel. */
  pluginType?: string
  chatId: string
  content: string
  isWakeup?: boolean
  taskId?: string
}

/**
 * Resolve the running service that should deliver this message: prefer the
 * recorded instance, fall back to any other running instance of the same
 * channel type so scheduled replies survive instance replacement/rebinding.
 */
async function resolveSendService(
  pluginId: string,
  pluginTypeHint?: string
): Promise<MessagingChannelService> {
  const manager = activeChannelManager
  const primary = manager?.getService(pluginId)
  if (primary?.isRunning()) return primary

  let type = pluginTypeHint
  try {
    const plugins = await readPlugins()
    type = type || plugins.find((candidate) => candidate.id === pluginId)?.type
    const fallback = plugins.find(
      (candidate) =>
        candidate.type === type &&
        candidate.enabled &&
        candidate.id !== pluginId &&
        manager?.getService(candidate.id)?.isRunning()
    )
    if (fallback) {
      console.warn(
        `[ChannelSend] Primary plugin ${pluginId} unavailable; falling back to ${fallback.id} (${fallback.type})`
      )
      return manager!.getService(fallback.id)!
    }
  } catch {
    /* fall through to the primary-not-running error */
  }

  throw new Error(`Plugin ${pluginId} is not running`)
}

/** Send a message through a running channel without depending on a renderer window. */
export async function sendChannelMessage(args: SendChannelMessageArgs): Promise<{ messageId: string }> {
  const taskId = args.taskId?.trim() || 'background'
  const pluginId = args.pluginId.trim()
  const pluginType = args.pluginType?.trim()
  const chatId = args.chatId.trim()
  const content = args.content.trim()

  if (!pluginId) throw new Error('Missing pluginId for channel message')
  if (!chatId) throw new Error('Missing chatId for channel message')
  if (!content) throw new Error('Message content is empty')

  const service = await resolveSendService(pluginId, pluginType)
  if (pluginType && service.pluginType !== pluginType) {
    const error = new Error(`Plugin ${pluginId} is type ${service.pluginType}, expected ${pluginType}`)
    logError('main', `[ChannelSend] Failed task=${taskId}`, {
      stack: error.stack,
      extra: { taskId, pluginId, pluginType, chatId, contentLength: content.length, error: error.message }
    })
    throw error
  }

  try {
    const target = service as typeof service & {
      sendWakeupMessage?: (chatId: string, content: string) => Promise<{ messageId: string }>
    }
    const result =
      args.isWakeup === true && typeof target.sendWakeupMessage === 'function'
        ? await target.sendWakeupMessage(chatId, content)
        : await service.sendMessage(chatId, content)
    // S-152: 回复已送达 → 收掉渠道的「正在输入」（目前只有微信实现）。尽力而为，不阻塞、不抛错。
    const typingTarget = service as unknown as {
      stopTyping?: (chatId: string) => Promise<void>
    }
    void typingTarget.stopTyping?.(chatId)
    logInfo('main', `[ChannelSend] Succeeded task=${taskId}`, {
      extra: { taskId, pluginId, pluginType: service.pluginType, chatId, contentLength: content.length, messageId: result.messageId }
    })
    return result
  } catch (err) {
    const error = extractMessage(err)
    logError('main', `[ChannelSend] Failed task=${taskId}`, {
      stack: extractStack(err),
      extra: { taskId, pluginId, pluginType: service.pluginType, chatId, contentLength: content.length, error }
    })
    throw err
  }
}

export async function executePluginAction(args: {
  pluginId: string
  action: string
  params: Record<string, unknown>
}): Promise<unknown> {
  const { pluginId, action, params } = args
  const service = activeChannelManager?.getService(pluginId)
  if (!service) {
    throw new Error(`Plugin ${pluginId} is not running`)
  }

  switch (action) {
    case 'sendMessage': {
      return await sendChannelMessage({
        pluginId,
        pluginType: typeof params.pluginType === 'string' ? params.pluginType : undefined,
        chatId: typeof params.chatId === 'string' ? params.chatId : '',
        content: typeof params.content === 'string' ? params.content : '',
        isWakeup: params.isWakeup === true,
        taskId: typeof params.taskId === 'string' ? params.taskId : undefined
      })
    }
    case 'replyMessage':
      return await service.replyMessage(params.messageId as string, params.content as string)
    case 'getGroupMessages':
      return await service.getGroupMessages(params.chatId as string, (params.count as number) ?? 20)
    case 'listGroups':
      return await service.listGroups()
    default:
      throw new Error(`Unknown action: ${action}`)
  }
}

export async function autoStartChannels(channelManager: ChannelManager): Promise<void> {
  const channels = await readPlugins()
  const settings = await readGlobalSettings().catch((err) => {
    // Fail closed on purpose: autoStart is decided by the global switch, and a guessed
    // default would reconnect channels the user switched off. Log it, or the whole
    // channel list staying stopped leaves no trace anywhere.
    const msg = extractMessage(err)
    console.error('[Channel Manager] Auto-start skipped (settings unreadable):', msg)
    logError('main', '[Channel Manager] Auto-start skipped (global settings unreadable)', {
      stack: extractStack(err),
      extra: { error: msg }
    })
    return null
  })
  if (!settings?.autoStart) return
  for (const instance of channels.filter((p) => p.enabled)) {
    try {
      await channelManager.startPlugin(instance, notifyRenderer)
      console.log(`[Channel Manager] Auto-started: ${instance.name} (${instance.type})`)
    } catch (err) {
      console.error(`[Channel Manager] Auto-start failed for ${instance.name}:`, err)
    }
  }
}

// ── Registration ──

export function registerPluginHandlers(channelManager: ChannelManager): void {
  setActiveChannelManager(channelManager)
  if (_handlersRegistered) return
  _handlersRegistered = true

  // 插件实例 CRUD / 起停 / 全局设置（已拆出，见文件头）
  registerPluginCrudHandlers(channelManager)

  // 微信扫码登录（已拆出，见文件头）
  registerPluginWeixinLoginHandlers()

  // Unified action dispatch
  registerChannelMessagePackHandler<{
    pluginId: string
    action: string
    params: Record<string, unknown>
  }>('plugin:exec', async ({ pluginId, action, params }) => {
    return await executePluginAction({ pluginId, action, params })
  })

  // ── Plugin Session Management (extracted) ──
  registerPluginSessionHandlers()

  // ── Streaming output IPC (extracted) ──
  registerPluginStreamHandlers(channelManager)
}