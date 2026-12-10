/*
 * 设置 → 运行与性能 → 「Node 运行时」段 —— T-526 刀 5 / 刀 7。
 *
 * 为什么单独一个文件：`RuntimePanel.tsx` 本来已经贴着 500 行门禁（AGENTS.md §大文件拆分），
 * 这一段又是自带状态与四条通道的完整小功能，塞回去只会让它更接近必须拆的程度。
 *
 * 动作分得很清：
 *   1. 显示当前版本（读壳侧 `runtime-node:status`，判据是解释器在位）；
 *   2. 检查更新（`runtime-node:check`，拿不到版本表时说「不知道」，不谎称「已是最新」）；
 *   3. 一键更新 / 重新安装（**先停 sidecar** 再换目录，T-377 口径）；
 *   4. 卸载（`runtime-node:remove`，壳侧自己先停 sidecar 再删）。
 *
 * 为什么「重新安装」要单独一个按钮：运行时目录是用户可以手工删的，清理软件也会吞文件。
 * 那时候 `status` 说「没装」、但残留目录还在，光点「更新」是够不着它的 ——
 * 必须有一个「以当前版本为准，推倒重来」的动作。
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@renderer/components/ui/alert-dialog'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import {
  cancelRuntimeNode,
  ensureRuntimeNode,
  refreshRuntimeNode,
  useRuntimeNode
} from '@renderer/lib/runtime/node-runtime'
import { SettingRow, SettingsSection, SettingHint } from './settings-primitives'
import { RuntimeJobProgress, isRuntimeJobActive } from './runtime-job-progress'

/** `runtime-node:check` 的返回形状（Rust 侧 `check()` 一一对应）。 */
interface RuntimeCheck {
  installedVersion: string | null
  latestVersion: string | null
  hasUpdate: boolean
  error: string | null
}

export function RuntimeNodeSection(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const runtime = useRuntimeNode()
  const [check, setCheck] = useState<RuntimeCheck | null>(null)
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  /** 维护动作失败的原因。跟 `check.error` 分开：一个说「查不到新版本」，一个说「这次动作没成」。 */
  const [actionError, setActionError] = useState<string | null>(null)

  const installed = runtime?.installed === true
  /** 数据目录里也有我们自己那份 —— 只有它才能「重新安装 / 卸载」。T-625：判据放宽后，
   * 「能用」可能用的是本机装的，删别人的东西不是我们能干的。 */
  const managed = runtime?.managed === true
  /** 「正在用哪一份」的人话。没有这一行，用户只会看到「已就绪」但不知道用的是谁。 */
  const sourceText =
    runtime?.source === 'local'
      ? t('runtimePage.node.sourceLocal', { defaultValue: '本机已装' })
      : runtime?.source === 'explicit'
        ? t('runtimePage.node.sourceExplicit', { defaultValue: '手动指定（WISHFUL_CLAW_NODE）' })
        : runtime?.source === 'bundled'
          ? t('runtimePage.node.sourceBundled', { defaultValue: '安装目录里那份' })
          : runtime?.source === 'data'
            ? t('runtimePage.node.sourceData', { defaultValue: '数据目录里那份' })
            : ''
  // T-532：与 pwsh 段同一口径 —— 「忙」看壳侧的 job，不看本次往返的 busy。
  const jobActive = isRuntimeJobActive(runtime?.job)
  const job = runtime?.job ?? null
  // T-532：与 pwsh 段同一口径 —— 取消 / 失败是「刚刚那一次」的结论，不是当前事实。
  const jobSettled = job !== null && (job.stage === 'cancelled' || job.stage === 'error')

  const checkUpdate = async (): Promise<void> => {
    setChecking(true)
    try {
      const raw = await ipcClient.invoke('runtime-node:check', {})
      if (typeof raw !== 'object' || raw === null) return
      const value = raw as Record<string, unknown>
      setCheck({
        installedVersion: typeof value.installedVersion === 'string' ? value.installedVersion : null,
        latestVersion: typeof value.latestVersion === 'string' ? value.latestVersion : null,
        hasUpdate: value.hasUpdate === true,
        error: typeof value.error === 'string' ? value.error : null
      })
    } catch (error) {
      setCheck({
        installedVersion: null,
        latestVersion: null,
        hasUpdate: false,
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      setChecking(false)
    }
  }

  /**
   * 装 / 重装共用一条路：**先停 sidecar** 再换目录。
   *
   * node.exe 被占着的时候 Windows 上删不掉旧目录，换版本会直接失败 ——
   * 那看起来像磁盘问题，其实是顺序问题。停完不主动重启：下次要用时懒启动会自己拉起，
   * 现在拉起来只是白占 40–60 MB。
   */
  const install = async (version: string | null, force: boolean): Promise<void> => {
    setBusy(true)
    setActionError(null)
    try {
      await ipcClient.invoke('sidecar:stop', {})
      const result = await ensureRuntimeNode(version ?? undefined, force ? { force: true } : undefined)
      // T-532：`ensureRuntimeNode` 把异常吞成 `{ started: false, reason }`，不看返回值
      // 就会把「立刻失败」显示成「什么都没发生」。
      if (result.started === false && result.reason) {
        setActionError(result.reason)
      }
      await refreshRuntimeNode()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
      await checkUpdate()
    }
  }

  const removeRuntime = async (): Promise<void> => {
    setBusy(true)
    setActionError(null)
    try {
      // 壳侧已经先停 sidecar 再删；这里不重复停 —— 一条通道一个责任人。
      const raw = await ipcClient.invoke('runtime-node:remove', {})
      if (typeof raw === 'object' && raw !== null) {
        // 壳侧直接把新的 status 回来了，省一次往返。
        await refreshRuntimeNode()
      }
      setCheck(null)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
      setRemoveOpen(false)
    }
  }

  const openFolder = (): void => {
    if (!runtime?.root) return
    void ipcClient.invoke('shell:openPath', { path: runtime.root }).catch((error) => {
      setActionError(error instanceof Error ? error.message : String(error))
    })
  }

  const versionText = installed
    ? [runtime?.version || t('runtimePage.node.missing', { defaultValue: '未准备' }), sourceText]
        .filter(Boolean)
        .join(' · ')
    : t('runtimePage.node.missing', { defaultValue: '未准备' })

  return (
    <SettingsSection
      id="sec-runtime-node"
      title={t('runtimePage.node.title', { defaultValue: 'Node 运行时' })}
      description={t('runtimePage.node.desc', {
        defaultValue:
          '插件市场与沟通渠道用的 Node，装在数据目录里，不动系统环境。安装包不再自带它（省 87 MB）。'
      })}
    >
      <SettingRow
        label={t('runtimePage.node.version', { defaultValue: '当前版本' })}
        description={t('runtimePage.node.versionHint', {
          defaultValue: '插件与渠道都跑在它上面；更新后它们会自动重启。'
        })}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">{versionText}</span>
          <Button size="sm" variant="outline" disabled={checking} onClick={() => void checkUpdate()}>
            {checking
              ? t('runtimePage.node.checking', { defaultValue: '检查中…' })
              : t('runtimePage.node.check', { defaultValue: '检查更新' })}
          </Button>
          {check?.hasUpdate === true && check.latestVersion ? (
            <Button size="sm" disabled={busy || jobActive} onClick={() => void install(check.latestVersion, true)}>
              {jobActive
                ? t('runtimePage.node.updating', { defaultValue: '更新中…' })
                : t('runtimePage.node.update', {
                    defaultValue: `更新到 ${check.latestVersion}`,
                    version: check.latestVersion
                  })}
            </Button>
          ) : null}
        </div>
      </SettingRow>

      {runtime?.root ? (
        <SettingRow
          label={t('runtimePage.node.location', { defaultValue: '安装位置' })}
          description={t('runtimePage.node.locationHint', {
            defaultValue: '只在这个目录里，删掉它就等于「没装过」；系统里的 node 和已装插件都不受影响。'
          })}
        >
          <div className="flex flex-wrap items-center gap-2">
            <code className="max-w-[22rem] truncate text-xs text-muted-foreground" title={runtime.root}>
              {runtime.root}
            </code>
            <Button size="sm" variant="outline" onClick={openFolder}>
              {t('runtimePage.node.openFolder', { defaultValue: '打开目录' })}
            </Button>
          </div>
        </SettingRow>
      ) : null}

      {installed && !managed && runtime?.exe ? (
        <SettingRow
          label={t('runtimePage.node.inUse', { defaultValue: '使用中的解释器' })}
          description={t('runtimePage.node.inUseHint', {
            defaultValue:
              '这一份不是我们装的，所以这里只能「改用自带运行时」，不会去删它；想用自带那份点下面的「安装」。'
          })}
        >
          <code className="max-w-[26rem] truncate text-xs text-muted-foreground" title={runtime.exe}>
            {runtime.exe}
          </code>
        </SettingRow>
      ) : null}

      <SettingRow
        label={t('runtimePage.node.maintenance', { defaultValue: '维护' })}
        description={t('runtimePage.node.maintenanceHint', {
          defaultValue:
            '「重新安装」用于修掉被清理软件吞掉或残缺的运行时；「卸载」只删这个运行时，插件与渠道的配置都留着，下次用到会重新准备。'
        })}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={busy || jobActive}
            onClick={() => void install(runtime?.version || null, true)}
          >
            {jobActive
              ? t('runtimePage.node.installing', { defaultValue: '安装中…' })
              : managed
                ? t('runtimePage.node.reinstall', { defaultValue: '重新安装' })
                : t('runtimePage.node.install', { defaultValue: '安装' })}
          </Button>
          {jobActive ? (
            <Button size="sm" variant="ghost" onClick={() => void cancelRuntimeNode()}>
              {t('runtimePage.node.cancelInstall', { defaultValue: '取消安装' })}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !managed}
            onClick={() => setRemoveOpen(true)}
          >
            {t('runtimePage.node.remove', { defaultValue: '卸载' })}
          </Button>
        </div>
      </SettingRow>

      {/* T-532：壳侧一直在发 `{ stage, received, total }`，以前这里一个字节都不显示。 */}
      {job !== null && job.stage ? <RuntimeJobProgress job={job} /> : null}

      {actionError ? (
        <SettingHint>
          <span className="text-destructive">{actionError}</span>
        </SettingHint>
      ) : check?.error ? (
        <SettingHint>{check.error}</SettingHint>
      ) : check !== null && !check.hasUpdate && !jobActive && !jobSettled ? (
        <SettingHint>
          {installed
            ? t('runtimePage.node.latest', { defaultValue: '已是最新版本。' })
            : t('runtimePage.node.notInstalled', {
                defaultValue: '还没有可用的 Node 运行时。装好后这里会显示版本号。'
              })}
        </SettingHint>
      ) : null}

      <AlertDialog open={removeOpen} onOpenChange={(value) => { if (!value) setRemoveOpen(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('runtimePage.node.removeTitle', { defaultValue: '卸载 Node 运行时？' })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('runtimePage.node.removeDesc', {
                defaultValue:
                  '只删数据目录里的 Node 运行时。已装的插件、渠道配置都不动；下次打开插件市场或启动渠道时会重新提示准备。'
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t('runtimePage.node.cancel', { defaultValue: '取消' })}
            </AlertDialogCancel>
            <AlertDialogAction onClick={() => void removeRuntime()}>
              {busy
                ? t('runtimePage.node.removing', { defaultValue: '卸载中…' })
                : t('runtimePage.node.remove', { defaultValue: '卸载' })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  )
}
