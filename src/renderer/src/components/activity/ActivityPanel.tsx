import { useActivityStore } from '@renderer/stores/activity-store'
import { useUIStore } from '@renderer/stores/ui-store'
import { useTranslation } from 'react-i18next'
import { Activity, History } from 'lucide-react'

export function ActivityPanel() {
  const { t } = useTranslation('chat')
  const activities = useActivityStore((s) => s.activities)
  const currentIteration = useActivityStore((s) => s.currentIteration)
  const clearActivities = useActivityStore((s) => s.clearActivities)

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

      {/* Activity list */}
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

  return (
    <div className="flex items-start gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/50 transition-colors">
      <span className="mt-0.5 shrink-0">{icon}</span>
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
      </div>
      <span className="shrink-0 text-[10px] text-muted-foreground">
        {new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
      </span>
    </div>
  )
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
