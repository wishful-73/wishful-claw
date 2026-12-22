import { useState } from 'react'
import { useActivityStore } from '@renderer/stores/activity-store'
import { useUIStore } from '@renderer/stores/ui-store'
import { useTranslation } from 'react-i18next'
import { Activity, History } from 'lucide-react'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { resolveKeyed } from '@renderer/lib/slots/registry'

export function ActivityPanel() {
  const { t } = useTranslation('chat')
  const activities = useActivityStore((s) => s.activities)
  const currentIteration = useActivityStore((s) => s.currentIteration)
  const clearActivities = useActivityStore((s) => s.clearActivities)
  // T-626-30：dsh 的 `conversation.session.panel.section`（会话侧面板·分段，list 座）。
  // 本仓无 Session panel 宿主，右栏活动面板作最小近似；空列表不渲染，无插件时界面不变。
  const sectionEntries = useSlotEntries('conversation.session.panel.section')
  // T-626-31：dsh 的 `conversation.session.panel.environment.row`（会话侧面板·环境行，list 座）。
  // 依赖 T-626-30 同一侧面板宿主；空列表不渲染，owner props 同 section。
  const environmentRowEntries = useSlotEntries('conversation.session.panel.environment.row')
  // T-626-32：dsh 的 `conversation.session.panel.section.actions`（段落标题尾部，keyed 座，按 section id 派发）。
  const sectionActionEntries = useSlotEntries('conversation.session.panel.section.actions')
  // SessionPanelSectionOwnerProps 近似：本仓无 overlay 宿主，dismissOverlay 为 no-op。
  const sectionOwnerProps = {
    presentation: 'panel' as const,
    dismissOverlay: (): void => {}
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-card/50 right-panel-flat">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5">
          <Activity className="h-3.5 w-3.5 text-muted-foreground" />
          <span className="text-xs font-medium">Activity</span>
          {currentIteration > 0 && (
            <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
              iter {currentIteration}
            </span>
          )}
        </div>
        <div className="flex items-center gap-0.5">
          <button
            onClick={() => useUIStore.getState().openTimelinePanel()}
            className="rounded p-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            title={t('rightPanel.timeline', { ns: 'layout', defaultValue: 'Agent timeline' })}
          >
            <History className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={clearActivities}
            className="rounded p-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            title="Clear"
          >
            Clear
          </button>
        </div>
      </div>

      {/* T-626-30 / 32：会话侧面板自定义分段（空列表不渲染）——按 entry 逐条；
          段落标题尾部（keyed by section id）有注册时在分段前渲染尾部控件。 */}
      {sectionEntries.map((entry) => {
        const sectionId = entry.panelId ?? String(entry.seq)
        const hasSectionActions = resolveKeyed(sectionActionEntries, sectionId) !== null
        return (
          <div key={entry.id} className="space-y-1.5 border-b border-border px-3 py-2">
            {hasSectionActions && (
              <div className="flex items-center justify-end">
                <SlotOutlet
                  name="conversation.session.panel.section.actions"
                  entryKey={sectionId}
                  props={{ sectionId }}
                />
              </div>
            )}
            <SlotOutlet name="conversation.session.panel.section" only={entry.id} props={sectionOwnerProps} />
          </div>
        )
      })}

      {/* Activity list */}

      {/* T-626-31：内置 Environment 分段的行座位（空列表不渲染，owner props 同 section）。 */}
      {environmentRowEntries.length > 0 && (
        <div className="space-y-1.5 border-b border-border px-3 py-2">
          <SlotOutlet name="conversation.session.panel.environment.row" props={sectionOwnerProps} />
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-3 py-2 space-y-1.5">
        {activities.length === 0 ? (
          <div className="text-xs text-muted-foreground py-4 text-center">No activity yet</div>
        ) : (
          activities.map((item) => <ActivityItemRow key={item.id} item={item} t={t} />)
        )}
      </div>
    </div>
  )
}

function ActivityItemRow({
  item,
  t
}: {
  item: ReturnType<typeof useActivityStore.getState>['activities'][number]
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  const icon = getActivityIcon(item.type)
  const label = getActivityLabel(item.type, t)
  const itemStatus = getActivityItemStatus(item.type)
  // T-626-33：dsh 的 `conversation.session.panel.activity.icon`（活动 16px 装饰图标，keyed 座，按 activity id 派发）。
  const activityIconEntries = useSlotEntries('conversation.session.panel.activity.icon')
  const hasActivityIconOverride = resolveKeyed(activityIconEntries, item.id) !== null
  // T-626-34：dsh 的 `conversation.session.panel.activity.item.actions`（活动条目行尾动作，keyed 座，按 activity id 派发）。
  const itemActionEntries = useSlotEntries('conversation.session.panel.activity.item.actions')
  const hasItemActionOverride = resolveKeyed(itemActionEntries, item.id) !== null
  // T-626-35：dsh 的 `conversation.session.panel.activity.item.content`（展开正文，keyed 座，仅展开时挂载）。
  const contentEntries = useSlotEntries('conversation.session.panel.activity.item.content')
  const hasItemContentOverride = resolveKeyed(contentEntries, item.id) !== null
  const [expanded, setExpanded] = useState(false)
  // T-626-36：dsh 的 `conversation.session.panel.activity.item.details`（HoverCard 详情正文，keyed 座，
  // 按 activity id 派发）。本仓无 HoverCard 宿主，按最小近似直接渲染在正文之下（命中才渲染）。
  const detailsEntries = useSlotEntries('conversation.session.panel.activity.item.details')
  const hasItemDetailsOverride = resolveKeyed(detailsEntries, item.id) !== null
  // T-626-37：dsh 的 `conversation.session.panel.activity.item.status`（每项状态图标覆盖，keyed 座，inline）。
  // 未占用时沿用内置类型图标（本仓默认状态字形）。
  const itemStatusEntries = useSlotEntries('conversation.session.panel.activity.item.status')
  const hasItemStatusOverride = resolveKeyed(itemStatusEntries, item.id) !== null

  return (
    <div className="flex items-start gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/50 transition-colors">
      {/* T-626-37：每项状态图标覆盖（keyed by activity id；未占用时不渲染，沿用内置图标）。 */}
      {hasItemStatusOverride && (
        <span className="mt-0.5 shrink-0">
          <SlotOutlet
            name="conversation.session.panel.activity.item.status"
            entryKey={item.id}
            props={{ itemId: item.id, status: itemStatus }}
          />
        </span>
      )}
      <span className="mt-0.5 shrink-0">
        {hasActivityIconOverride ? (
          <SlotOutlet
            name="conversation.session.panel.activity.icon"
            entryKey={item.id}
            props={{ itemId: item.id, type: item.type }}
          />
        ) : (
          icon
        )}
      </span>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="font-medium">{label}</span>
          {item.iteration !== undefined && (
            <span className="text-muted-foreground">#{item.iteration}</span>
          )}
        </div>
        {item.details && (
          <p className="text-muted-foreground truncate">{item.details}</p>
        )}
        {item.debugInfo && (
          <div className="mt-0.5 space-y-0.5">
            <p className="text-muted-foreground truncate text-[10px]">{item.debugInfo.url}</p>
            {item.debugInfo.model && (
              <p className="text-muted-foreground text-[10px]">{item.debugInfo.model}</p>
            )}
          </div>
        )}
        {/* T-626-35：展开正文座位（仅命中且展开时挂载；无插件时不渲染开关）。 */}
        {hasItemContentOverride && (
          <div className="mt-0.5">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="text-[10px] text-muted-foreground transition-colors hover:text-foreground"
            >
              {expanded ? '▾' : '▸'}
            </button>
            {expanded && (
              <SlotOutlet
                name="conversation.session.panel.activity.item.content"
                entryKey={item.id}
                props={{ itemId: item.id }}
              />
            )}
          </div>
        )}
        {/* T-626-36：活动条目详情正文（keyed by activity id；无 HoverCard 宿主，此处为最小近似）。 */}
        {hasItemDetailsOverride && (
          <div className="mt-0.5">
            <SlotOutlet
              name="conversation.session.panel.activity.item.details"
              entryKey={item.id}
              props={{ itemId: item.id, status: itemStatus }}
            />
          </div>
        )}
      </div>
      <span className="shrink-0 text-[10px] text-muted-foreground">
        {new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
      </span>
      {/* T-626-34：行尾可选动作控件（命中时追加；本仓行内无 goto 箭头，无插件时不渲染）。 */}
      {hasItemActionOverride && (
        <span className="shrink-0">
          <SlotOutlet
            name="conversation.session.panel.activity.item.actions"
            entryKey={item.id}
            props={{ itemId: item.id, status: itemStatus, dismissOverlay: (): void => {} }}
          />
        </span>
      )}
    </div>
  )
}

/** T-626-34/37：本仓对上游 `SessionPanelActivityItemStatus` 的近似派生（按 activity 类型）。 */
function getActivityItemStatus(type: string): 'running' | 'completed' {
  switch (type) {
    case 'tool_use_streaming_start':
    case 'tool_call_start':
      return 'running'
    default:
      return 'completed'
  }
}

function getActivityIcon(type: string): string {
  switch (type) {
    case 'iteration_start': return '▶'
    case 'iteration_end': return '■'
    case 'context_compression_started':
    case 'context_compression_start':
    case 'context_compressed': return '⤢'
    case 'request_debug': return '⚙'
    case 'tool_use_streaming_start':
    case 'tool_call_start':
    case 'tool_call_result': return '⚙'
    default: return '•'
  }
}

function getActivityLabel(
  type: string,
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  switch (type) {
    case 'iteration_start': return t('activity.iterationStarted', { defaultValue: 'Iteration Started' })
    case 'iteration_end': return t('activity.iterationEnded', { defaultValue: 'Iteration Ended' })
    case 'context_compression_started':
    case 'context_compression_start':
      return t('input.compressingContext', { defaultValue: 'Compressing context...' })
    case 'context_compressed':
      return t('input.contextCompressed', { defaultValue: 'Context compressed' })
    case 'request_debug': return t('activity.requestSent', { defaultValue: 'Request Sent' })
    case 'tool_use_streaming_start': return t('activity.toolCallStarted', { defaultValue: 'Tool Call Started' })
    case 'tool_call_start': return t('activity.toolExecuting', { defaultValue: 'Tool Executing' })
    case 'tool_call_result': return t('activity.toolResult', { defaultValue: 'Tool Result' })
    default: return type
  }
}
