import * as React from 'react'
import type { TFunction } from 'i18next'
import { confirm } from '@renderer/components/ui/confirm-dialog'
import { useChatStore } from '@renderer/stores/chat-store'

// Permission modes were simplified to two tiers: default (ask for risky
// tools) and fullAccess (YOLO — auto-approve everything). The legacy
// whitelist tier is no longer selectable; existing whitelist settings in
// the store are ignored (kept for migration compatibility only).

export type PermissionMode = 'default' | 'fullAccess'

/**
 * T-595：把新档位推给 worker —— 正在跑的那一轮参数是 `agent/run` 时的整份快照，
 * 只改内存和数据库它看不到，于是「运行中切 YOLO 不生效，必须停下重发」。
 *
 * 失败只记日志、不弹错：数据库已经写过了，下一轮自然按新档走，
 * 不该因为「这条推送没送到」让用户以为切换失败。
 */
async function pushRuntimePermissionMode(
  sessionId: string,
  mode: PermissionMode
): Promise<void> {
  try {
    await window.api.workerRequest('agent/update-permission', {
      sessionId,
      permissionMode: mode
    })
  } catch (error) {
    console.warn('[permission-mode] 同步运行中权限档失败（不影响下一轮）:', error)
  }
}

interface UsePermissionModeOptions {
  sessionId: string | null
  permissionMode: PermissionMode
  onPendingModeChange?: (mode: PermissionMode) => void
  t: TFunction
}

export function usePermissionMode(opts: UsePermissionModeOptions) {
  const handleSelectPermissionMode = React.useCallback(
    async (mode: PermissionMode): Promise<void> => {
      if (mode === opts.permissionMode) return
      if (mode === 'fullAccess') {
        const ok = await confirm({
          title: opts.t('permission.fullAccessConfirmTitle'),
          description: opts.t('permission.fullAccessConfirmDesc'),
          confirmLabel: opts.t('permission.fullAccessConfirmAction'),
          variant: 'destructive'
        })
        if (!ok) return
      }
      if (opts.sessionId) {
        useChatStore.getState().updateSessionPermissionMode(opts.sessionId, mode)
        void pushRuntimePermissionMode(opts.sessionId, mode)
      } else {
        opts.onPendingModeChange?.(mode)
      }
    },
    [opts]
  )

  return { permissionMode: opts.permissionMode, handleSelectPermissionMode }
}
