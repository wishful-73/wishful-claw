import { useEffect, useMemo, useState } from 'react'
import { FolderOpen, FolderPlus, Puzzle, Save, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Switch } from '@renderer/components/ui/switch'
import { confirm } from '@renderer/components/ui/confirm-dialog'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { IPC } from '@renderer/lib/ipc/channels'
import { refreshExtensionTools } from '@renderer/lib/extensions/extension-tools'
import { unimplementedSlots } from '@renderer/lib/slots/dsh-slot-names'
import { inputTriggerLedger } from '@renderer/lib/plugins/dsh-input-trigger-ledger'
import { SlotOutlet } from '@renderer/lib/slots/slot-outlet'
import {
  acknowledgeExtensionInstall,
  isInstallAcknowledged,
  readExtensionInstallPreview,
  type ExtensionInstallPreview
} from '@renderer/lib/extensions/extension-install-guard'
import { useExtensionStore } from '@renderer/stores/extension-store'
import { checkExtensionUpdate, updateSpecOf, type UpdateCheckResult } from '@renderer/lib/extensions/update-check'
import { ExtensionAssets } from './extension-assets'
import { ExtensionInstallDialog } from './extension-install-dialog'
import { PluginAssetsStorage } from './plugin-assets-storage'
import type { ExtensionInstance } from '../../../../shared/extension-types'

/**
 * 这个插件有没有「装了但壳还没接」的东西（T-393 的账本，T-443 从插件中心搬到这里）。
 *
 * 两条都是静默失败：插件以为挂上了，用户看不到任何变化。账本只记不报，没人读就是又一层的静默 ——
 * 所以摆在插件名旁边。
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
 * T-533：这个目录是不是 dsh 包（有 `package.json`）。
 *
 * 判据只取「能不能读到一份包清单」—— 其余（是不是 dsh 插件、行 id 合不合规、入口在不在）
 * 全交给安装流水线自己的预检，这里不重复判一遍，否则两处规则会走散（T-389 的老教训）。
 * 读不到就回退老的手写 `extension.json` 路，不把老扩展弄成孤儿。
 */
async function isDshPackageFolder(folder: string): Promise<boolean> {
  const manifestPath = `${folder.replace(/[\\/]+$/, '')}/package.json`
  try {
    const raw = (await ipcClient.invoke(IPC.FS_READ_FILE, { path: manifestPath })) as string
    return typeof raw === 'string' && raw.trim().startsWith('{')
  } catch {
    return false
  }
}

function ExtensionDetail({
  extension,
  onClose
}: {
  extension: ExtensionInstance
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation('settings')
  const updateExtension = useExtensionStore((state) => state.updateExtension)
  const removeExtension = useExtensionStore((state) => state.removeExtension)
  const openExtensionFolder = useExtensionStore((state) => state.openExtensionFolder)
  const loadExtensions = useExtensionStore((state) => state.loadExtensions)
  const [config, setConfig] = useState(extension.config)
  const [saving, setSaving] = useState(false)
  // T-459：更新三态。`null` = 还没查过。
  const [check, setCheck] = useState<UpdateCheckResult | null>(null)
  const [checking, setChecking] = useState(false)
  const [updatingRequestId, setUpdatingRequestId] = useState<string | null>(null)

  useEffect(() => setConfig(extension.config), [extension.config])

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      const result = await updateExtension(extension.id, { config })
      if (!result.success) throw new Error(result.error ?? '保存扩展配置失败')
      await refreshExtensionTools()
      toast.success(t('extension.saved', { defaultValue: '扩展配置已保存' }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!(await confirm({
      title: t('extension.removeConfirm', { defaultValue: '移除这个扩展？' }),
      description: extension.manifest.name,
      variant: 'destructive'
    }))) return
    const result = await removeExtension(extension.id)
    if (!result.success) {
      toast.error(result.error ?? '移除扩展失败')
      return
    }
    if (result.cleanupWarnings && result.cleanupWarnings.length > 0) {
      toast.warning(t('extension.removeCleanupPending', {
        defaultValue: '扩展已移除，部分缓存文件被占用，重启后自动清理。'
      }))
    }
    await refreshExtensionTools()
    onClose()
    toast.success(t('extension.removed', { defaultValue: '扩展已移除' }))
  }

  const runCheck = async (): Promise<void> => {
    setChecking(true)
    try {
      setCheck(await checkExtensionUpdate(extension.manifest.source, extension.manifest.version))
    } finally {
      setChecking(false)
    }
  }

  /**
   * 更新 = 按原来源再装一次（T-459 定：不另写下载器，复用已经跑通的安装管线）。
   * spec 收成裸包名，否则会把同一个旧版本再装一遍。
   */
  const runUpdate = (): void => {
    const source = extension.manifest.source
    if (!source || updatingRequestId !== null) return
    const requestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req-${Date.now()}`
    setUpdatingRequestId(requestId)
    void ipcClient
      .invoke('extension-js:install-from-spec', { requestId, spec: updateSpecOf(source) })
      .catch((error: unknown) => {
        setUpdatingRequestId(null)
        toast.error(error instanceof Error ? error.message : String(error))
      })
  }

  // 装完/装坏都要收尾：安装器的终态是广播，不是返回値。
  useEffect(() => {
    if (updatingRequestId === null) return
    const off = ipcClient.on('extension:install-progress', (payload: unknown) => {
      const data = payload as { requestId?: string; phase?: string; note?: string; error?: string }
      if (data?.requestId !== updatingRequestId) return
      if (data.phase === 'done') {
        setUpdatingRequestId(null)
        setCheck(null)
        toast.success(t('extension.updateDone', { defaultValue: '已更新，重启后新版本生效' }))
        void loadExtensions()
        void refreshExtensionTools()
        return
      }
      if (data.phase === 'failed' || data.phase === 'cancelled') {
        setUpdatingRequestId(null)
        toast.error(data.note ?? data.error ?? '更新没成功')
      }
    })
    return off
  }, [updatingRequestId, loadExtensions, t])

  return (
    <div className="space-y-4 rounded-xl border border-border/60 bg-card/40 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold">{extension.manifest.name}</h2>
          <p className="text-xs text-muted-foreground">{extension.id} · v{extension.manifest.version}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose}>返回列表</Button>
      </div>
      {extension.manifest.description ? <p className="text-sm text-muted-foreground">{extension.manifest.description}</p> : null}
      <div className="flex flex-wrap gap-2 text-xs">
        <Badge variant={extension.enabled ? 'secondary' : 'outline'}>{extension.enabled ? '已启用' : '已禁用'}</Badge>
        <Badge variant="outline">{extension.manifest.tools.length} 个工具</Badge>
        <Badge variant="outline">{extension.manifest.components?.length ?? 0} 个组件</Badge>
        {/* T-459：从哪儿装的 —— 没这个字段就如实说「来源未知」，不编一个。 */}
        <Badge variant="outline" className="max-w-[22rem] truncate" title={extension.manifest.source?.spec ?? ''}>
          {extension.manifest.source ? `来源：${extension.manifest.source.spec}` : '来源未知（手动拷入）'}
        </Badge>
      </div>
      {(extension.manifest.configSchema ?? []).length > 0 ? (
        <div className="grid gap-3 md:grid-cols-2">
          {(extension.manifest.configSchema ?? []).map((field) => (
            <label key={field.key} className="grid gap-1.5 text-sm">
              <span className="text-xs font-medium text-muted-foreground">{field.label}{field.required ? ' *' : ''}</span>
              <Input
                type={field.type === 'secret' ? 'password' : 'text'}
                value={config[field.key] ?? field.defaultValue ?? ''}
                placeholder={field.placeholder}
                onChange={(event) => setConfig((current) => ({ ...current, [field.key]: event.target.value }))}
              />
              {field.description ? <span className="text-xs text-muted-foreground">{field.description}</span> : null}
            </label>
          ))}
        </div>
      ) : null}
      {(extension.manifest.assets ?? []).length > 0 ? (
        <ExtensionAssets assets={extension.manifest.assets ?? []} />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void save()} disabled={saving}><Save className="mr-2 size-3.5" />保存配置</Button>
        <Button size="sm" variant="outline" onClick={() => void openExtensionFolder(extension.id)}><FolderOpen className="mr-2 size-3.5" />打开目录</Button>
        {/* T-459：只有查得了的来源才给按钮；查不了的只有一个「来源未知」徽章，不弄假开关。 */}
        {extension.manifest.source ? (
          <Button size="sm" variant="outline" onClick={() => void runCheck()} disabled={checking}>
            {checking ? '检查中…' : '检查更新'}
          </Button>
        ) : null}
        <Button size="sm" variant="destructive" onClick={() => void remove()}><Trash2 className="mr-2 size-3.5" />移除</Button>
      </div>
      {check ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {check.status === 'update-available' ? (
            <>
              <span className="text-muted-foreground">
                v{check.current} → <span className="font-medium text-foreground">v{check.latest}</span>
              </span>
              <Button size="sm" onClick={runUpdate} disabled={updatingRequestId !== null}>
                {updatingRequestId !== null ? '更新中…' : '更新'}
              </Button>
            </>
          ) : check.status === 'up-to-date' ? (
            <span className="text-muted-foreground">已是最新（v{check.latest}）</span>
          ) : (
            <span className="text-muted-foreground">
              {check.status === 'error' ? '这次没查到：' : ''}
              {check.reason ?? '不支持自动检查'}
            </span>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function ExtensionPanel(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const extensions = useExtensionStore((state) => state.extensions)
  const loaded = useExtensionStore((state) => state.loaded)
  const loadExtensions = useExtensionStore((state) => state.loadExtensions)
  const installFromFolder = useExtensionStore((state) => state.installFromFolder)
  const updateExtension = useExtensionStore((state) => state.updateExtension)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [preview, setPreview] = useState<ExtensionInstallPreview | null>(null)
  const [pendingPath, setPendingPath] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  /** T-533：正在跑的那次 spec 安装；广播按它过滤（与 ExtensionDetail 的更新同一个形状）。 */
  const [installingRequestId, setInstallingRequestId] = useState<string | null>(null)

  useEffect(() => { void loadExtensions() }, [loadExtensions])

  /**
   * T-492：市场装的插件账在 dshmarket 手里 —— 这一页（设置 → 插件 → 自定义扩展）
   * **只列我们自己的**（老大 11-25 15:17）。市场那边由「插件市场(DSH)」自己画。
   *
   * 为什么过滤放在这里而不是后端：`extension:list` 是所有消费方唯一的事实源，
   * 市场页得靠它答「官方市场装没装」。后端把市场条目剔掉，那边就永远判「没装」
   * （老大 11-25 16:02 报的那个）—— 两个问题本来就该是两份数据。
   */
  const ownExtensions = useMemo(
    () => extensions.filter((extension) => extension.marketManaged !== true),
    [extensions]
  )

  const selected = ownExtensions.find((extension) => extension.id === selectedId) ?? null

  const runInstall = async (sourcePath: string): Promise<void> => {
    setInstalling(true)
    try {
      const installed = await installFromFolder(sourcePath)
      if (!installed.success) {
        toast.error(installed.error ?? '安装扩展失败')
        return
      }
      await refreshExtensionTools()
      toast.success(t('extension.installed', { defaultValue: '扩展已安装' }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setInstalling(false)
    }
  }

  /**
   * T-533 刀 1：dsh 形态的包装法与市场/agent 完全同一条流水线。
   *
   * 走 `extension-js/install-from-spec`（`path` 形状）而不是老的 C# 目录拷贝：
   * 只有这条路会写 profile 的 `dependency` + 建链接 + 从包的 `package.json` 投影出 `extension.json`
   * —— 也就是「装完能被市场认成已安装、能拿到行 id 与座位」的那条。
   *
   * 与 `ExtensionDetail` 的更新一样，只受理不等到底：终态看 `extension:install-progress`。
   */
  const runInstallFromSpec = async (sourcePath: string): Promise<void> => {
    const requestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req-${Date.now()}`
    setInstalling(true)
    setInstallingRequestId(requestId)
    try {
      await ipcClient.invoke('extension-js/install-from-spec', { requestId, spec: sourcePath })
    } catch (error) {
      setInstalling(false)
      setInstallingRequestId(null)
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  // 装完/装坏都要收尾：终态是广播，不是返回値（T-389）。
  useEffect(() => {
    if (installingRequestId === null) return
    const off = ipcClient.on('extension:install-progress', (payload: unknown) => {
      const data = payload as { requestId?: string; phase?: string; note?: string; error?: string }
      if (data?.requestId !== installingRequestId) return
      if (data.phase === 'done') {
        setInstalling(false)
        setInstallingRequestId(null)
        toast.success(
          t('extension.installedToMarket', {
            defaultValue: '已安装 · 去「插件市场 → 已安装」里就能看到它'
          })
        )
        void loadExtensions()
        void refreshExtensionTools()
        return
      }
      if (data.phase === 'failed' || data.phase === 'cancelled') {
        setInstalling(false)
        setInstallingRequestId(null)
        toast.error(data.note ?? data.error ?? '安装没成功')
      }
    })
    return off
  }, [installingRequestId, loadExtensions, t])

  const install = async (): Promise<void> => {
    const result = (await ipcClient.invoke(IPC.FS_SELECT_FOLDER)) as { canceled?: boolean; path?: string }
    if (result.canceled || !result.path) return

    // T-533：dsh 包走同一条流水线（装完落进插件市场）；老的 extension.json 扩展照旧。
    if (await isDshPackageFolder(result.path)) {
      await runInstallFromSpec(result.path)
      return
    }

    let next: ExtensionInstallPreview
    try {
      next = await readExtensionInstallPreview(result.path)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
      return
    }
    // 勾过一次就不再问（S-244 §4.1）—— 同一个插件更新也认这条，避免每次都拦一下
    if (isInstallAcknowledged(next.id)) {
      await runInstall(result.path)
      return
    }
    setPendingPath(result.path)
    setPreview(next)
  }

  const confirmInstall = async (): Promise<void> => {
    if (!pendingPath || !preview) return
    acknowledgeExtensionInstall(preview.id)
    const target = pendingPath
    setPreview(null)
    setPendingPath(null)
    await runInstall(target)
  }

  const toggle = async (extension: ExtensionInstance, enabled: boolean): Promise<void> => {
    const result = await updateExtension(extension.id, { enabled })
    if (!result.success) {
      toast.error(result.error ?? '更新扩展失败')
      return
    }
    await refreshExtensionTools()
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-5 px-8 pb-16 pt-8">
        <div className="flex items-start justify-between gap-3">
          <div><h1 className="text-xl font-semibold">{t('extension.title', { defaultValue: '自定义扩展' })}</h1><p className="mt-1 text-sm text-muted-foreground">{t('extension.subtitle', { defaultValue: '安装和管理为 Agent 提供工具与组件的本地扩展。' })}</p></div>
          <Button className="gap-2" onClick={() => void install()} disabled={installing}>
            <FolderPlus className="size-4" />{installing ? '安装中…' : '安装目录'}
          </Button>
        </div>
        {selected ? <ExtensionDetail extension={selected} onClose={() => setSelectedId(null)} /> : !loaded ? (
        <div className="rounded-xl border p-6 text-sm text-muted-foreground">加载中…</div>
      ) : ownExtensions.length === 0 ? (
        <div className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground"><Puzzle className="mx-auto mb-3 size-8" />暂无已安装扩展</div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {ownExtensions.map((extension) => {
            const pending = pendingOf(extension.id)
            return (
            <section key={extension.id} className="rounded-xl border border-border/60 bg-background p-4">
              <button className="w-full text-left" onClick={() => setSelectedId(extension.id)}>
                <div className="flex items-start gap-3">
                  <Puzzle className="mt-0.5 size-5 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <h3 className="truncate font-medium">{extension.manifest.name}</h3>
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
                    <p className="truncate text-xs text-muted-foreground">{extension.id} · v{extension.manifest.version}</p>
                  </div>
                </div>
                {extension.manifest.description ? <p className="mt-3 line-clamp-2 text-sm text-muted-foreground">{extension.manifest.description}</p> : null}
                {(extension.manifest.assets ?? []).length > 0 ? (
                  <ExtensionAssets assets={extension.manifest.assets ?? []} compact />
                ) : null}
              </button>
              {/* T-497 #6：每个插件行的附加位（dshmarket 在这里标记「市场装的」/放自己的操作）。
                  空座渲染 null，没插件用它时这一行与以前一致。 */}
              <SlotOutlet name="settings.plugin.item" props={{ extensionId: extension.id }} />
              <div className="mt-3 flex items-center justify-between border-t pt-3"><span className="text-xs text-muted-foreground">{extension.manifest.tools.length} 个工具</span><Switch checked={extension.enabled} onCheckedChange={(enabled) => void toggle(extension, enabled)} /></div>
            </section>
            )
          })}
        </div>
      )}
        <PluginAssetsStorage />
        {/* T-443：「插件自己的配置区」从插件中心弹窗搬到这里（原已安装页底部那个出口）。
            它跟扩展列表是一件事，摆在列表下面最顺手 —— 550C 的开机动画 / 登录授权就在这座。 */}
        <SlotOutlet name="plugins.bundle.config" />
      </div>
      <ExtensionInstallDialog
        preview={preview}
        pending={installing}
        onCancel={() => { setPreview(null); setPendingPath(null) }}
        onConfirm={() => void confirmInstall()}
      />
    </div>
  )
}
