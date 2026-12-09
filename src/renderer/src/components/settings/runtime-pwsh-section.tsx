/*
 * 设置 → 运行与性能 → 「PowerShell 7 运行时」段 —— T-527 刀 4。
 *
 * 为什么单独一个文件：与 `runtime-node-section.tsx` 同一个理由 —— `RuntimePanel.tsx`
 * 已经很长，这一段自带状态与四条通道，塞回去只会更快撞上 500 行门禁。
 *
 * 为什么要有这一段：官方从 7.7 起不再发 MSI，「装个 PowerShell 7」这件事对普通用户
 * 已经没有一条干净的路。壳自己托管官方 zip 到数据目录，不需要管理员、不动系统 PATH。
 *
 * 与 Node 段唯一的差别：装完不会自动改用户的 shell 选择 —— 用哪个 shell 是
 * 「终端与 SSH」那边的决定，这里只负责「有得用」。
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
  cancelRuntimePwsh,
  ensureRuntimePwsh,
  refreshRuntimePwsh,
  useRuntimePwsh
} from '@renderer/lib/runtime/pwsh-runtime'
import { SettingRow, SettingsSection, SettingHint } from './settings-primitives'
import { RuntimeJobProgress, isRuntimeJobActive } from './runtime-job-progress'

/** `runtime-pwsh:check` 的返回形状（Rust 侧 `check()` 一一对应）。 */
interface RuntimeCheck {
  installedVersion: string | null
  latestVersion: string | null
  hasUpdate: boolean
  error: string | null
}

export function RuntimePwshSection(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const runtime = useRuntimePwsh()
  const [check, setCheck] = useState<RuntimeCheck | null>(null)
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const installed = runtime?.installed === true
  /** 数据目录里也有我们自己那份 —— 只有它才能「重新安装 / 卸载」（T-625）。 */
  const managed = runtime?.managed === true
  // T-532：进度与「忙」看的是**壳侧的 job**，不是这次点击的往返。`ensureRuntimePwsh`
  // 一返回就结束了，而下载在后面继续跑 —— 只信 `busy` 的话，按钮会立刻恢复成
  // 「安装」、用户再点一下，看起来就是「点了没反应」。
  const jobActive = isRuntimeJobActive(runtime?.job)
  const job = runtime?.job ?? null
  // T-532：取消 / 失败是「刚刚那一次」的结论，不是当前事实。两者同时出现时
  // 段里会读到「已取消 已是最新版本。」—— 读起来像自相矛盾，所以有终止态就先不说话。
  const jobSettled = job !== null && (job.stage === 'cancelled' || job.stage === 'error')

  const checkUpdate = async (): Promise<void> => {
    setChecking(true)
    try {
      const raw = await ipcClient.invoke('runtime-pwsh:check', {})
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
   * 装 / 重装共用一条路。
   *
   * 与 Node 段不同**不停 sidecar**：那是 node 进程，跟 pwsh 无关；占着旧目录的
   * 是用户的终端，由壳侧那条「删不掉，先关终端」的可读错误兜住。
   */
  const install = async (version: string | null, force: boolean): Promise<void> => {
    setBusy(true)
    setActionError(null)
    try {
      const result = await ensureRuntimePwsh(version ?? undefined, force ? { force: true } : undefined)
      // T-532：`ensureRuntimePwsh` 把异常吞成 `{ started: false, reason }` ——
      // 不看返回值的话，「立刻失败」和「正在下载」在界面上长得一模一样。
      if (result.started === false && result.reason) {
        setActionError(result.reason)
      }
      await refreshRuntimePwsh()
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
      await ipcClient.invoke('runtime-pwsh:remove', {})
      await refreshRuntimePwsh()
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

  /** T-625：「已就绲」不够，得说清是哪一份 —— 系统装的、设置里选的、还是我们下的。 */
  const sourceText =
    runtime?.source === 'system'
      ? t('runtimePage.pwsh.sourceSystem', { defaultValue: '系统已装' })
      : runtime?.source === 'settings'
        ? t('runtimePage.pwsh.sourceSettings', { defaultValue: '设置里选的那份' })
        : runtime?.source === 'data'
          ? t('runtimePage.pwsh.sourceData', { defaultValue: '数据目录里那份' })
          : ''

  const versionText = installed
    ? [runtime?.version || t('runtimePage.pwsh.missing', { defaultValue: '未准备' }), sourceText]
        .filter(Boolean)
        .join(' · ')
    : t('runtimePage.pwsh.missing', { defaultValue: '未准备' })

  return (
    <SettingsSection
      id="sec-runtime-pwsh"
      title={t('runtimePage.pwsh.title', { defaultValue: 'PowerShell 7 运行时' })}
      description={t('runtimePage.pwsh.desc', {
        defaultValue:
          '官方从 7.7 起不再发安装包。这里直接取官方 zip，装在数据目录里，不需要管理员，也不动系统 PATH。'
      })}
    >
      <SettingRow
        label={t('runtimePage.pwsh.version', { defaultValue: '当前版本' })}
        description={t('runtimePage.pwsh.versionHint', {
          defaultValue:
            '装好后到「终端与 SSH」把 shell 选成 pwsh 即可；没装时那边仍用 Windows PowerShell 5.1。'
        })}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">{versionText}</span>
          {/* T-532：不再因为 `busy` 禁掉检查 —— 下载期间它是唯一的「问问现在到底什么状态」入口。 */}
          <Button size="sm" variant="outline" disabled={checking} onClick={() => void checkUpdate()}>
            {checking
              ? t('runtimePage.pwsh.checking', { defaultValue: '检查中…' })
              : t('runtimePage.pwsh.check', { defaultValue: '检查更新' })}
          </Button>
          {check?.hasUpdate === true && check.latestVersion ? (
            <Button size="sm" disabled={busy} onClick={() => void install(check.latestVersion, true)}>
              {busy
                ? t('runtimePage.pwsh.updating', { defaultValue: '更新中…' })
                : t('runtimePage.pwsh.update', {
                    defaultValue: `更新到 ${check.latestVersion}`,
                    version: check.latestVersion
                  })}
            </Button>
          ) : null}
        </div>
      </SettingRow>

      {runtime?.root ? (
        <SettingRow
          label={t('runtimePage.pwsh.location', { defaultValue: '安装位置' })}
          description={t('runtimePage.pwsh.locationHint', {
            defaultValue:
              '只在这个目录里，删掉它就等于「没装过」；系统里的 PowerShell 5.1 与已装的第三方 pwsh 都不受影响。'
          })}
        >
          <div className="flex flex-wrap items-center gap-2">
            <code className="max-w-[22rem] truncate text-xs text-muted-foreground" title={runtime.root}>
              {runtime.root}
            </code>
            <Button size="sm" variant="outline" onClick={openFolder}>
              {t('runtimePage.pwsh.openFolder', { defaultValue: '打开目录' })}
            </Button>
          </div>
        </SettingRow>
      ) : null}

      <SettingRow
        label={t('runtimePage.pwsh.maintenance', { defaultValue: '维护' })}
        description={t('runtimePage.pwsh.maintenanceHint', {
          defaultValue:
            '「重新安装」用于修掉被清理软件吞掉或残缺的运行时；「卸载」只删这个运行时，正常的终端会回落到 Windows PowerShell 5.1。'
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
              ? t('runtimePage.pwsh.installing', { defaultValue: '安装中…' })
              : managed
                ? t('runtimePage.pwsh.reinstall', { defaultValue: '重新安装' })
                : t('runtimePage.pwsh.install', { defaultValue: '安装' })}
          </Button>
          {jobActive ? (
            <Button size="sm" variant="ghost" onClick={() => void cancelRuntimePwsh()}>
              {t('runtimePage.pwsh.cancelInstall', { defaultValue: '取消安装' })}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !managed}
            onClick={() => setRemoveOpen(true)}
          >
            {t('runtimePage.pwsh.remove', { defaultValue: '卸载' })}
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
            ? t('runtimePage.pwsh.latest', { defaultValue: '已是最新版本。' })
            : /* T-532：没装的时候壳侧也返回 `hasUpdate: false`，把「没装」写成
                 「已是最新版本」正是那句最容易被当成「装好了」的谎。 */
              t('runtimePage.pwsh.notInstalled', {
                defaultValue: '还没有可用的 PowerShell 7 运行时。装好后这里会显示版本号。'
              })}
        </SettingHint>
      ) : null}

      <AlertDialog open={removeOpen} onOpenChange={(value) => { if (!value) setRemoveOpen(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('runtimePage.pwsh.removeTitle', { defaultValue: '卸载 PowerShell 7 运行时？' })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('runtimePage.pwsh.removeDesc', {
                defaultValue:
                  '只删数据目录里的 PowerShell 7 运行时。选了 pwsh 的终端与 Agent 会自动回落到 Windows PowerShell 5.1，其他设置都不动。'
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t('runtimePage.pwsh.cancel', { defaultValue: '取消' })}
            </AlertDialogCancel>
            <AlertDialogAction onClick={() => void removeRuntime()}>
              {busy
                ? t('runtimePage.pwsh.removing', { defaultValue: '卸载中…' })
                : t('runtimePage.pwsh.remove', { defaultValue: '卸载' })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  )
}
