import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOpen, Puzzle, RefreshCw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@renderer/components/ui/button'
import { Switch } from '@renderer/components/ui/switch'
import { confirm } from '@renderer/components/ui/confirm-dialog'
import { refreshExtensionTools } from '@renderer/lib/extensions/extension-tools'
import { unimplementedSlots } from '@renderer/lib/slots/dsh-slot-names'
import { inputTriggerLedger } from '@renderer/lib/plugins/dsh-input-trigger-ledger'
import { useExtensionStore } from '@renderer/stores/extension-store'
import type { ExtensionInstance } from '../../../../shared/extension-types'

/**
 * 这个插件有没有「装了但壳还没接」的东西。
 *
 * 两条都是 T-393 要治的静默失败：插件以为挂上了，用户看不到任何变化。
 * 账本只记不报，没人读就是又一层的静默 —— 所以在这里读一次，摆在插件名旁边。
 *
 * - **补全源**（T-395）：`/` 与 `@` 的源收下了，但 composer 还没有候选弹层。
 * - **未实现座位**（T-396）：插件往一个我们没有的座位上画，`mark('ok')` 但界面上什么都没有。
 */
function pendingOf(pluginId: string): { triggers: number; slots: string[] } {
  return {
    triggers: inputTriggerLedger.countOf(pluginId),
    slots: unimplementedSlots
      .entries()
      .filter((entry) => entry.pluginIds.includes(pluginId))
      .map((entry) => entry.dshName)
  }
}

/**
 * 插件中心的「已安装」页。
 *
 * 数据面一行新 store 都不加：`extension-store` 已经有列表、启停、卸载、打开目录
 * （`stores/extension-store.ts:109-177`）。启停后必须 `refreshExtensionTools()`，
 * 否则 `use_capability` 那边的工具清单要等下一次重载才跟得上（照 `ExtensionPanel.tsx:181-188`）。
 */
export function PluginCenterInstalled(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const extensions = useExtensionStore((state) => state.extensions)
  const loaded = useExtensionStore((state) => state.loaded)
  const loadExtensions = useExtensionStore((state) => state.loadExtensions)
  const updateExtension = useExtensionStore((state) => state.updateExtension)
  const removeExtension = useExtensionStore((state) => state.removeExtension)
  const openExtensionFolder = useExtensionStore((state) => state.openExtensionFolder)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    void loadExtensions()
  }, [loadExtensions])

  const toggle = async (extension: ExtensionInstance, enabled: boolean): Promise<void> => {
    setBusyId(extension.id)
    try {
      const result = await updateExtension(extension.id, { enabled })
      if (!result.success) {
        toast.error(result.error ?? t('extension.updateFailed', { defaultValue: '更新扩展失败' }))
        return
      }
      await refreshExtensionTools()
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (extension: ExtensionInstance): Promise<void> => {
    const ok = await confirm({
      title: t('extension.removeConfirm', { defaultValue: '移除这个扩展？' }),
      description: extension.manifest.name,
      variant: 'destructive'
    })
    if (!ok) return
    setBusyId(extension.id)
    try {
      const result = await removeExtension(extension.id)
      if (!result.success) {
        toast.error(result.error ?? t('extension.removeFailed', { defaultValue: '移除扩展失败' }))
        return
      }
      await refreshExtensionTools()
      toast.success(t('extension.removed', { defaultValue: '扩展已移除' }))
    } finally {
      setBusyId(null)
    }
  }

  if (!loaded) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        <RefreshCw className="mr-2 size-3.5 animate-spin" />
        {t('pluginCenter.loading', { defaultValue: '正在读取已安装插件…' })}
      </div>
    )
  }

  if (extensions.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
        <Puzzle className="size-9 text-muted-foreground/40" />
        <p className="text-sm font-medium">{t('pluginCenter.installedEmpty', { defaultValue: '还没有装任何插件' })}</p>
        <p className="max-w-[360px] text-xs text-muted-foreground">
          {t('pluginCenter.installedEmptyHint', {
            defaultValue: '切到「市场」看看能装什么，或者让 agent 帮你装一个。'
          })}
        </p>
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto px-3 py-2">
      {extensions.map((extension) => {
        const tools = extension.manifest.tools.length
        const busy = busyId === extension.id
        const pending = pendingOf(extension.id)
        return (
          <div
            key={extension.id}
            className="flex items-start gap-3 rounded-lg px-3 py-3 transition-colors hover:bg-muted/50"
          >
            <Puzzle className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-medium">{extension.manifest.name}</span>
                {!extension.enabled && (
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {t('extension.disabled', { defaultValue: '已禁用' })}
                  </span>
                )}
                {pending.triggers > 0 && (
                  <span
                    className="shrink-0 rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-600 dark:text-sky-400"
                    title={t('pluginCenter.triggerSourcesHint', {
                      defaultValue:
                        '插件注册的 / 补全源已经接进输入框的候选弹层；@ 的插件源还没接（@ 现在只走文件搜索）'
                    })}
                  >
                    {t('pluginCenter.triggerSources', {
                      count: pending.triggers,
                      defaultValue: '补全源 {{count}} · / 已接，@ 未接'
                    })}
                  </span>
                )}
                {pending.slots.length > 0 && (
                  <span
                    className="shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400"
                    title={pending.slots.join('\n')}
                  >
                    {t('pluginCenter.unimplementedSlots', {
                      count: pending.slots.length,
                      defaultValue: '{{count}} 个座位没实现'
                    })}
                  </span>
                )}
              </div>
              <p className="truncate text-xs text-muted-foreground">
                {extension.id} · v{extension.manifest.version} ·{' '}
                {t('pluginCenter.toolCount', { count: tools, defaultValue: '{{count}} 个工具' })}
              </p>
              {extension.manifest.description ? (
                <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{extension.manifest.description}</p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-7"
                title={t('extension.openFolder', { defaultValue: '打开目录' })}
                onClick={() => void openExtensionFolder(extension.id)}
              >
                <FolderOpen className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-7"
                title={t('extension.remove', { defaultValue: '移除' })}
                disabled={busy}
                onClick={() => void remove(extension)}
              >
                <Trash2 className="size-3.5" />
              </Button>
              <Switch
                checked={extension.enabled}
                disabled={busy}
                onCheckedChange={(enabled) => void toggle(extension, enabled)}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}
