/**
 * 渠道插件的 CRUD 注册表：provider 列表 / 实例增删改查 / 起停 / 全局设置 / 任务完成。
 *
 * 从 channel-plugin-handlers.ts 拆出来的（T-238）。拆的理由：这一族全是
 * 「读 plugins.json → 改 → 写回」的同构操作，与登录扫码、消息发送是三条互不相干的链路；
 * 而原注册表 316 行混在一起，找一个 handler 要翻过另外两族。
 */

import type { ChannelInstance, GlobalChannelSettings } from '../../channels/channel-types'
import type { ChannelManager } from '../../channels/channel-manager'
import {
  registerChannelMessagePackHandler,
  assertNativeMutation,
  requestNativeDb,
  readPlugins,
  readGlobalSettings,
  writeGlobalSettings,
  writePlugins,
  notifyRenderer,
  nanoid,
  CHANNEL_PROVIDERS,
  type NativePluginSessionMutationResult
} from './channel-handler-utils'
import { extractMessage } from '../../lib/logger'
import { completeChannelAutoReplyTask } from '../../channels/auto-reply'
import { DEFAULT_WEIXIN_BASE_URL } from '../../channels/providers/weixin/weixin-login'

export function registerPluginCrudHandlers(channelManager: ChannelManager): void {
  registerChannelMessagePackHandler<undefined>('plugin:list-providers', async () => {
    return CHANNEL_PROVIDERS
  })


  // List persisted plugin instances (global, not per-project)
  registerChannelMessagePackHandler<undefined>('plugin:list', async () => {
    let plugins = await readPlugins()
    let changed = false

    // 剔除结构无效的条目（T-167）。
    //
    // 下面的去重按 `type` 判定，而空对象 `{}` 的 `type` 是 `undefined`，
    // 作为「第一次出现」被留下 —— 之后 schema 同步那段又因为找不到 descriptor 而 continue，
    // 脏数据于是永远出不去。
    //
    // 后果比想象的重：渲染层 `channel.name.charAt(0)` 直接抛 TypeError，
    // 整个设置页被 ErrorBoundary 接管，用户只能重启应用。
    const beforeInvalid = plugins.length
    plugins = plugins.filter(
      (p) => p && typeof p === 'object' && typeof p.type === 'string' && p.type.length > 0
    )
    if (plugins.length !== beforeInvalid) changed = true

    // Deduplicate: keep only one instance per provider type (prefer projectId=null).
    // Old OpenCowork data may have per-project instances that should be removed.
    plugins.sort((a, b) => {
      if (a.projectId && !b.projectId) return 1
      if (!a.projectId && b.projectId) return -1
      return 0
    })
    const _seenTypes = new Set<string>()
    const _deduped = plugins.filter((p) => {
      if (_seenTypes.has(p.type)) return false
      _seenTypes.add(p.type)
      return true
    })
    if (_deduped.length !== plugins.length) {
      plugins = _deduped
      changed = true
    }

    // Auto-seed: ensure each provider type has exactly one global instance
    for (const descriptor of CHANNEL_PROVIDERS) {
      const existing = plugins.find((p) => p.type === descriptor.type)
      if (!existing) {
        const config: Record<string, string> = {}
        for (const field of descriptor.configSchema) {
          config[field.key] =
            descriptor.type === 'weixin-official' && field.key === 'baseUrl'
              ? DEFAULT_WEIXIN_BASE_URL
              : ''
        }
        plugins.push({
          id: nanoid(),
          type: descriptor.type,
          name: descriptor.displayName,
          enabled: false,
          builtin: true,
          config,
          createdAt: Date.now(),
          projectId: null
        })
        changed = true
      } else {
        // Migrate: clear projectId from existing instances (global mode)
        if (existing.projectId) {
          existing.projectId = null
          changed = true
        }
        if (!existing.builtin) {
          existing.builtin = true
          changed = true
        }
        if (existing.name !== descriptor.displayName) {
          existing.name = descriptor.displayName
          changed = true
        }
      }
    }

    // Sync config schema and clean up stale keys
    for (const p of plugins) {
      const desc = CHANNEL_PROVIDERS.find((d) => d.type === p.type)
      if (!desc) continue
      const schemaKeys = new Set(desc.configSchema.map((f) => f.key))
      for (const field of desc.configSchema) {
        if (!(field.key in p.config)) {
          p.config[field.key] =
            desc.type === 'weixin-official' && field.key === 'baseUrl'
              ? DEFAULT_WEIXIN_BASE_URL
              : ''
          changed = true
        }
      }
      if (desc.type === 'weixin-official' && !p.config.baseUrl) {
        p.config.baseUrl = DEFAULT_WEIXIN_BASE_URL
        changed = true
      }
      for (const key of Object.keys(p.config)) {
        if (!schemaKeys.has(key)) {
          delete p.config[key]
          changed = true
        }
      }
      for (const key of Object.keys(p)) {
        if (
          ![
            'id', 'type', 'name', 'enabled', 'builtin', 'config', 'createdAt',
            'projectId', 'providerId', 'model'
          ].includes(key)
        ) {
          delete (p as unknown as Record<string, unknown>)[key]
          changed = true
        }
      }
    }

    // Sort by CHANNEL_PROVIDERS order
    plugins.sort((a, b) => {
      const ai = CHANNEL_PROVIDERS.findIndex((d) => d.type === a.type)
      const bi = CHANNEL_PROVIDERS.findIndex((d) => d.type === b.type)
      if (ai === -1 && bi === -1) return 0
      if (ai === -1) return 1
      if (bi === -1) return -1
      return ai - bi
    })

    if (changed) await writePlugins(plugins)
    return plugins
  })

  // Add a new plugin instance
  registerChannelMessagePackHandler<ChannelInstance>('plugin:add', async (instance) => {
    const plugins = await readPlugins()
    plugins.push(instance)
    await writePlugins(plugins)
    return { success: true }
  })

  // Update a plugin instance
  registerChannelMessagePackHandler<{ id: string; patch: Partial<ChannelInstance> }>(
    'plugin:update',
    async ({ id, patch }) => {
      const plugins = await readPlugins()
      const idx = plugins.findIndex((p) => p.id === id)
      if (idx === -1) return { success: false, error: 'Plugin not found' }
      const next = { ...plugins[idx], ...patch }
      if ('providerId' in patch && patch.providerId == null) {
        next.model = null
      }
      plugins[idx] = next
      await writePlugins(plugins)

      if ('providerId' in patch || 'model' in patch) {
        try {
          const providerId = next.providerId ?? null
          const modelId = providerId ? (next.model ?? null) : null
          assertNativeMutation(
            await requestNativeDb<NativePluginSessionMutationResult>(
              'db/plugin-sync-session-models',
              { pluginId: id, providerId, modelId }
            ),
            'Sync channel session model'
          )
        } catch (err) {
          console.error('[Channels] Failed to sync channel session model:', err)
        }
      }

      return { success: true }
    }
  )

  // Remove a plugin instance
  registerChannelMessagePackHandler<string>('plugin:remove', async (id) => {
    const allPlugins = await readPlugins()
    const target = allPlugins.find((p) => p.id === id)
    if (target?.builtin) {
      return { success: false, error: 'Built-in plugins cannot be removed' }
    }
    await channelManager.stopPlugin(id)
    const plugins = allPlugins.filter((p) => p.id !== id)
    await writePlugins(plugins)
    try {
      assertNativeMutation(
        await requestNativeDb<NativePluginSessionMutationResult>('db/plugin-remove-data', {
          pluginId: id
        }),
        'Remove channel data'
      )
    } catch (err) {
      console.error('[Channels] Failed to cascade-delete sessions:', err)
    }
    return { success: true }
  })

  // Start / Stop / Status
  registerChannelMessagePackHandler<string>('plugin:start', async (id) => {
    const plugins = await readPlugins()
    const instance = plugins.find((p) => p.id === id)
    if (!instance) return { success: false, error: 'Plugin not found' }
    try {
      await channelManager.startPlugin(instance, notifyRenderer)
      return { success: true }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  registerChannelMessagePackHandler<string>('plugin:stop', async (id) => {
    await channelManager.stopPlugin(id)
    return { success: true }
  })

  registerChannelMessagePackHandler<string>('plugin:status', async (id) => {
    return channelManager.getStatus(id)
  })

  // ── Global channel settings (Worker-owned; one set for every channel) ──

  registerChannelMessagePackHandler<undefined>('plugin:settings-get', async () => {
    return await readGlobalSettings()
  })

  registerChannelMessagePackHandler<GlobalChannelSettings>(
    'plugin:settings-set',
    async (settings) => {
      try {
        return { settings: await writeGlobalSettings(settings) }
      } catch (err) {
        return { error: extractMessage(err) }
      }
    }
  )

  registerChannelMessagePackHandler<{ taskId: string }>(
    'plugin:session-task-complete',
    async ({ taskId }) => ({ success: completeChannelAutoReplyTask(taskId) })
  )

}
