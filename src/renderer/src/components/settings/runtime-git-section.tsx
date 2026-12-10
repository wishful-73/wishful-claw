/*
 * 设置 → 运行与性能 → 「Git」段 —— T-617。
 *
 * 为什么要有这一段：以前 agent 跑 git 工具是把字面量 `"git"` 交给操作系统 PATH 去猜。
 * 没装 Git、或装了但没勾「加入 PATH」的机器上，20 个 git 工具一次都跑不通，
 * 而且失败是一句 `The system cannot find the file specified` —— 用户和 agent 都读不出该干什么。
 *
 * 现在 worker 侧 `GitLocator` 按四顺位找：环境变量 `WISHFUL_GIT` → 这里填的路径 →
 * PATH 逐项解出的绝对路径 → Git for Windows / scoop / chocolatey 的常见安装位。
 * 每条都真跑 `git --version`，「文件在」不等于「能用」。
 *
 * 这里**只负责写设置**，不探活：能不能跑只有 worker 判得准（它才是真正 spawn 的那一方），
 * 前端提前拍板只会把「填对了却判错」变成新问题。留空 = 自动探测。
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { Input } from '@renderer/components/ui/input'
import { SettingRow, SettingsSection, SettingHint } from './settings-primitives'

export function RuntimeGitSection(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const gitExecutable = useSettingsStore((state) => state.gitExecutable)
  const updateSettings = useSettingsStore((state) => state.updateSettings)

  // 本地草稿：打到一半的路径不该落盘（否则每敲一个字都写一次 general.json，
  // 中途的半截路径还可能被正在跑的工具读到）。
  const [draft, setDraft] = useState(gitExecutable)
  useEffect(() => {
    setDraft(gitExecutable)
  }, [gitExecutable])

  const commit = (): void => {
    const next = draft.trim()
    if (next !== gitExecutable) {
      updateSettings({ gitExecutable: next })
    }
  }

  return (
    <SettingsSection
      id="sec-runtime-git"
      title={t('runtimePage.git.title', { defaultValue: 'Git' })}
      description={t('runtimePage.git.desc', {
        defaultValue:
          'Agent 的 git 工具要用它。留空时自动探测：PATH、Git for Windows 的安装目录、scoop 与 chocolatey。'
      })}
    >
      <SettingRow
        label={t('runtimePage.git.path', { defaultValue: '可执行文件' })}
        description={t('runtimePage.git.pathHint', {
          defaultValue:
            '一般不用填。装了 Git 却一直报「找不到 git」时，把 git.exe 的完整路径填在这里；填了但跑不起来会自动回落到探测。'
        })}
      >
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.currentTarget.blur()
            }
          }}
          placeholder={t('runtimePage.git.placeholder', {
            defaultValue: '留空 = 自动探测，例如 C:\\Program Files\\Git\\cmd\\git.exe'
          })}
          className="w-[26rem] text-xs"
          spellCheck={false}
        />
      </SettingRow>

      <SettingHint>
        {t('runtimePage.git.hint', {
          defaultValue: '改完对下一次工具调用生效，不需要重启。实际用上哪一份会写进日志（[git] 用这一份）。'
        })}
      </SettingHint>
    </SettingsSection>
  )
}
