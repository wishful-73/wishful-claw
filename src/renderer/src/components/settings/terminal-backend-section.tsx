/*
 * 设置 → 运行与性能 → 「终端后端」段 —— T-539 刀 4。
 *
 * 为什么单独一个文件：`RuntimePanel.tsx` 贴着 500 行门禁（AGENTS.md §大文件拆分），
 * 这一段又和它旁边的两个运行时段落同性质（写一次设置、重启生效），做成子组件最省。
 *
 * 两个取值都只是往 settings/general.json 里写一个字段：
 *   - `worker`  → worker 里的 C# ConPTY（MiniPty，双轨期默认）
 *   - `sidecar` → sidecar 里的 node-pty（旧路，一行没删）
 *
 * 壳侧在**第一次用到终端**时读一次就缓存 —— 会话一旦起在哪边就不能换边（同一个 tab
 * 一半在 sidecar 一半在 worker 是错数据），所以文案写的是「重启后生效」，
 * 而不是给一个其实不会立刻变的开关。`WISHFUL_TERMINAL_BACKEND` 环境变量优先于这里，
 * 那是诊断 / 临时回退用的口子。
 */
import { useTranslation } from 'react-i18next'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { SettingsSection, SettingRow } from './settings-primitives'

const TERMINAL_BACKENDS = ['worker', 'sidecar'] as const

export function TerminalBackendSection(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const terminalBackend = useSettingsStore((s) => s.terminalBackend)
  const updateSettings = useSettingsStore((s) => s.updateSettings)

  return (
    <SettingsSection
      id="sec-runtime-terminal-backend"
      title={t('runtimePage.terminalBackend.title')}
      description={t('runtimePage.terminalBackend.desc')}
    >
      <SettingRow
        label={t('runtimePage.terminalBackend.title')}
        description={t('runtimePage.terminalBackend.hint')}
        control={
          <div className="flex gap-1.5">
            {TERMINAL_BACKENDS.map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => updateSettings({ terminalBackend: value })}
                className={cn(
                  'rounded-md border px-2.5 py-1 text-[11px] transition-colors',
                  terminalBackend === value
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground'
                )}
              >
                {t(`runtimePage.terminalBackend.${value}`)}
              </button>
            ))}
          </div>
        }
      />
    </SettingsSection>
  )
}
