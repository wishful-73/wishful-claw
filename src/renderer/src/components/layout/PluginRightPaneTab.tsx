/**
 * T-478：右侧栏里一个插件 tab 的内容。
 *
 * ## 两段注册在这里合上
 *
 * 插件先 `sidebarRightTabs.register({ id, kind, title })`（tab 类型，`RightPanel` 拿它画 tab 按钮），
 * 再 `ctx.slots.register({ name: 'sidebar.right.pane.tab', key: id }, Component)`（tab 身体）。
 * 本组件按 `key === tabId` 从座位里取那一条渲染 —— 找不到就画一句人话，
 * 不画空白：空白会让人以为「插件装坏了」，而这通常是插件只注册了类型、没注册身体。
 *
 * 崩溃兜底走 T-456 的老机制（`ErrorBoundary` + 红条），不新造一套：侧栏里炸一个插件
 * 不该把整个右侧栏打成白屏。
 */

import { useCallback, useMemo } from 'react'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { crashedSeats } from '@renderer/lib/slots/dsh-slot-names'

const SLOT = 'sidebar.right.pane.tab'

export function PluginRightPaneTab({ tabId }: { tabId: string }): React.JSX.Element | null {
  const entries = useSlotEntries(SLOT)
  const entry = useMemo(() => entries.find((item) => item.key === tabId), [entries, tabId])

  const onError = useCallback(
    (error: Error | null) => {
      if (entry === undefined) return
      const first = crashedSeats.note({
        slot: SLOT,
        pluginId: entry.pluginId,
        entryId: entry.id,
        reason: error?.message ?? '未知错误'
      })
      if (first) {
        console.warn(`[dsh-slots] ${entry.pluginId} 在右侧栏 tab「${tabId}」崩溃：${error?.message ?? '未知错误'}`)
      }
    },
    [entry, tabId]
  )

  if (entry === undefined) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        插件注册了这个右侧栏 tab，但没注册它的内容（座位 {SLOT}）。
      </div>
    )
  }

  const Item = entry.component
  return (
    <ErrorBoundary
      resetKey={`${entry.pluginId}:${entry.id}:${entries.length}`}
      onError={onError}
      fallback={(error) => (
        <div className="m-3 rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          插件 {entry.pluginId} 的右侧栏面板崩了：{error?.message ?? '未知错误'}
        </div>
      )}
    >
      <Item {...(entry.composeProps?.() ?? {})} />
    </ErrorBoundary>
  )
}
