/*
 * 设置 → 运行与性能 → 「Node 运行时」段 —— T-526 刀 5。
 *
 * 为什么单独一个文件：`RuntimePanel.tsx` 本来已经贴着 500 行门禁（AGENTS.md §大文件拆分），
 * 这一段又是自带状态与三条通道的完整小功能，塞回去只会让它更接近必须拆的程度。
 *
 * 三个动作分得很清：
 *   1. 显示当前版本（读壳侧 `runtime-node:status`，判据是解释器在位）；
 *   2. 检查更新（`runtime-node:check`，拿不到版本表时说「不知道」，不谎称「已是最新」）；
 *   3. 一键更新（**先停 sidecar** 再换目录，T-377 口径）。
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { ensureRuntimeNode, refreshRuntimeNode, useRuntimeNode } from '@renderer/lib/runtime/node-runtime'
import { SettingRow, SettingsSection, SettingHint } from './settings-primitives'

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
  const [updating, setUpdating] = useState(false)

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
   * 更新：**先停 sidecar** 再换目录。
   *
   * node.exe 被占着的时候 Windows 上删不掉旧目录，换版本会直接失败 ——
   * 那看起来像磁盘问题，其实是顺序问题。停完不主动重启：下次要用时懒启动会自己拉起，
   * 现在拉起来只是白占 40–60 MB。
   */
  const update = async (): Promise<void> => {
    const target = check?.latestVersion
    if (target === null || target === undefined) return
    setUpdating(true)
    try {
      await ipcClient.invoke('sidecar:stop', {})
      await ensureRuntimeNode(target)
      await refreshRuntimeNode()
    } finally {
      setUpdating(false)
      await checkUpdate()
    }
  }

  const versionText = runtime?.installed
    ? runtime.version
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
          {check?.hasUpdate === true ? (
            <Button size="sm" disabled={updating} onClick={() => void update()}>
              {updating
                ? t('runtimePage.node.updating', { defaultValue: '更新中…' })
                : t('runtimePage.node.update', { defaultValue: `更新到 ${check.latestVersion}` })}
            </Button>
          ) : null}
        </div>
      </SettingRow>
      {check?.error ? (
        <SettingHint>{check.error}</SettingHint>
      ) : check !== null && !check.hasUpdate ? (
        <SettingHint>{t('runtimePage.node.latest', { defaultValue: '已是最新版本。' })}</SettingHint>
      ) : null}
    </SettingsSection>
  )
}
