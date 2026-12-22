/**
 * T-626-83：dsh `settings.onboarding` 座位宿主（`list` / `root`）。
 *
 * 上游（`ui-settings-general/src/client/SettingsRoot.tsx:124-140`、`:271-276`）：
 * 主会话还是空白时，从 `settings.onboarding` 条目里取**第一条未完成的**整屏挂出
 * （`renderSlot('settings.onboarding', ownerProps, { only: step.id })`），
 * owner props `{ stepId, explicit, complete, openSection }`；条目自己决定显不显示，
 * 调 `complete()` 交棒给下一条；`onboardingActive` 变 false 时清空完成集合。
 *
 * 本仓的「主会话空白」= 首页（`ChatHomePage`）：挂在那里，切进会话即卸载，
 * 与上游「开始对话就不再打扰」一致。完成集合和上游一样只在内存（`useState`）——
 * 条目自己持久化它的确认状态（如欢迎语版本），宿主不替它记。
 */
import { useCallback, useMemo, useState } from 'react'
import { resolveList } from '@renderer/lib/slots/registry'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { useUIStore } from '@renderer/stores/ui-store'
import { normalizeSettingsTab } from '@renderer/stores/ui-types'

export function OnboardingStepHost(): React.JSX.Element | null {
  const entries = useSlotEntries('settings.onboarding')
  const ordered = useMemo(() => resolveList(entries), [entries])
  const [completed, setCompleted] = useState<ReadonlySet<string>>(() => new Set())
  const step = ordered.find((entry) => !completed.has(entry.id))
  const stepId = step?.id
  const complete = useCallback(() => {
    if (stepId === undefined) return
    setCompleted((prev) => (prev.has(stepId) ? prev : new Set([...prev, stepId])))
  }, [stepId])
  const openSection = useCallback((id: string) => {
    // 上游 `openSection(id)`：包件报的是 dsh 段 id，本仓页签 id 不同，认不出的就当默认页签（不抛）。
    useUIStore.getState().openSettings(normalizeSettingsTab(id))
  }, [])
  if (step === undefined) return null
  return (
    <SlotOutlet
      name="settings.onboarding"
      only={step.id}
      props={{ stepId: step.id, explicit: false, complete, openSection }}
    />
  )
}
