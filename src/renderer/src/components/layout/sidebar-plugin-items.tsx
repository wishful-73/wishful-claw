/*
 * T-441：侧栏里的「插件面板入口」—— dsh 的 `sidebar.panellist`。
 *
 * ## 插件在这一座注册的是什么
 *
 * 一个组件 + `{ name:'sidebar.panellist', id, order, label }`。dsh 那边它画的是
 * 侧栏面板列表里的**一项**（图标），点它主区切到 `main` 座里 `key` 相同的那块
 * （image-workbench 就是这么干的：它同时注册 panellist 图标与 main 面板）。
 *
 * ## 为什么点它不直接调插件
 *
 * 切换只是「现在是哪一个插件面板」，状态在 `main-panel-store`。这里只负责按钮与高亮，
 * 面板由 `plugin-panel-dialog.tsx` 在一个大弹窗里画 —— 侧栏不认识任何插件。
 *
 * T-494：这里**不再切主区**。原来点它会顶掉主区，于是切会话等于什么都没发生
 * （老大 2026-11-25：「点了插件市场，我点击其它会话切换不了」）。`toggle` 的语义
 * 没变，只是「开着」现在指的是弹窗开着。
 */

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { resolveList } from '@renderer/lib/slots/registry'
import { crashedSeats } from '@renderer/lib/slots/dsh-slot-names'
import { orderPluginSidebarEntries } from '@renderer/lib/extensions/sidebar-order'
import { useMainPanelStore } from '@renderer/stores/main-panel-store'
import { cn } from '@renderer/lib/utils'

export function SidebarPluginItems(): React.JSX.Element | null {
  const entries = useSlotEntries('sidebar.item')
  const activeKey = useMainPanelStore((s) => s.activeKey)
  const toggle = useMainPanelStore((s) => s.toggle)
  if (entries.length === 0) return null

  return (
    <>
      {orderPluginSidebarEntries(resolveList(entries)).map((entry) => {
        // T-456：这条插件项崩过就不再重试。侧栏是竖排的，一行红字最刺眼，
        // 而崩掉的图标本来就点不进任何东西 —— 安静让位，日志里留一条即可。
        if (crashedSeats.has('sidebar.item', entry.pluginId)) return null
        const Icon = entry.component
        // 配对名：dsh 侧栏项用 `id`、主区面板用 `key`，两个名字必须对上（T-441）
        const key = entry.panelId ?? entry.key ?? entry.pluginId
        const active = activeKey === key
        // 标题由插件给（`label` / `title`），没给就用 id —— 不猜它的界面语言。
        const label = entry.title ?? entry.pluginId
        return (
          <ErrorBoundary
            key={entry.id}
            resetKey={`${entry.pluginId}:${entry.id}:${entries.length}`}
            onError={(error) => {
              if (error === null) return
              crashedSeats.note({
                slot: 'sidebar.item',
                pluginId: entry.pluginId,
                entryId: entry.id,
                reason: `[sidebar.item icon] ${error.message}`
              })
            }}
            fallback={() => (
              <div className="truncate px-2 py-1 text-xs text-destructive">插件 {entry.pluginId} 崩了</div>
            )}
          >
            <button
              type="button"
              title={label}
              onClick={() => toggle(key)}
              className={cn(
                'flex h-8 w-full items-center gap-2 rounded-md px-2 text-[13px] font-medium transition-colors',
                active
                  ? 'bg-accent text-foreground'
                  : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
              )}
            >
              <span className="flex size-4 shrink-0 items-center justify-center">
                <Icon />
              </span>
              <span className="truncate">{label}</span>
            </button>
          </ErrorBoundary>
        )
      })}
    </>
  )
}
