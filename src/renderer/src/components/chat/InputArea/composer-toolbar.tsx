import * as React from 'react'
import { Send, FolderOpen, AlertTriangle } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useTranslation } from 'react-i18next'
import { SkillsMenu } from '../SkillsMenu'
import { CollabModeSwitcher, type CollabMode } from '../CollabModeSwitcher'
import { ModelSwitcher } from '../ModelSwitcher'
import { PersonaSwitcher } from '../PersonaSwitcher'
import { ContextRing } from './context-ring'
import { ReadOnlyModelBadge } from './badges'
import { PermissionControl } from './permission-control'
import { ClearConversationDialog } from './clear-conversation-dialog'
import { useStopRequestState } from './use-stop-request'
import type { MessageRequestModelMeta } from '@renderer/lib/api/types'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'

// T-626-3：conversation.input.activity 的 owner 回调 —— 模块级常量（不要内联箭头），
// 每次 render 新引用会让插件 effect 反复重跑。本壳不实现「展开时收起附件控件」。
const noopActiveChange = (_active: boolean): void => {}

interface ComposerToolbarProps {
  // Model
  readOnlyModel?: MessageRequestModelMeta | null
  modelRoute: 'main' | 'fast'
  draftSessionId: string | null

  // Collab mode
  draftSessionIdCollab?: string | null
  collabModeDisabled?: boolean
  onCollabModeChange?: (mode: CollabMode) => void
  collabModeOverride?: CollabMode

  disabled: boolean
  isStreaming: boolean

  // Skills menu
  setSelectedSkill: (name: string | null) => void
  insertPluginPrompt: (pluginId: string, focus?: boolean) => void
  handleAttachMedia: () => void
  activeProjectId: string | null
  mode: string
  hideModeSwitch: boolean
  planMode: boolean
  goalModeEnabled: boolean
  planModeDisabled: boolean
  goalModeDisabled: boolean
  onPlanModeChange: (enabled: boolean) => void
  onGoalModeChange: (enabled: boolean) => void

  // Folder
  onSelectFolder?: () => void
  hideWorkingFolderPicker: boolean

  // Optimize (only the lock is left: it still gates send + editor)
  isOptimizingLocked: boolean

  // Permission
  permissionMode: 'default' | 'fullAccess'
  showPermissionControl: boolean
  onSelectPermissionMode: (mode: 'default' | 'fullAccess') => Promise<void>
  onOpenSettings: (tab: string) => void

  // Send
  onStop?: () => void
  onSend: () => void
  finalSerializedText: string
  attachedImagesCount: number
  needsWorkingFolder: boolean
  pendingImageReads: number

  // Context ring
  onCompressContext?: () => void
  isContextCompressing: boolean

  // Clear conversation
  showInlineClearConversation: boolean
  hasMessages: boolean
  activeSessionId: string | null
  queuedMessagesCount: number
  onClearSession: (sessionId: string) => void

  // Styling
  composerIconControlClass: string

  // Ref for height measurement
  toolbarRef?: React.Ref<HTMLDivElement>
}

export function ComposerToolbar(props: ComposerToolbarProps) {
  const { t } = useTranslation('chat')
  const {
    readOnlyModel, modelRoute, draftSessionId,
    draftSessionIdCollab, collabModeDisabled, onCollabModeChange, collabModeOverride,
    disabled, isStreaming,
    setSelectedSkill, insertPluginPrompt, handleAttachMedia,
    activeProjectId, mode, hideModeSwitch, planMode, goalModeEnabled,
    planModeDisabled, goalModeDisabled, onPlanModeChange, onGoalModeChange,
    onSelectFolder, hideWorkingFolderPicker,
    isOptimizingLocked,
    permissionMode, showPermissionControl, onSelectPermissionMode, onOpenSettings,
    onStop, onSend, finalSerializedText, attachedImagesCount, needsWorkingFolder, pendingImageReads,
    onCompressContext, isContextCompressing,
    showInlineClearConversation, hasMessages, activeSessionId, queuedMessagesCount, onClearSession,
    composerIconControlClass, toolbarRef
  } = props

  const composerVariant = 'session'
  // T-626-1：conversation.input.model 是 single 座 —— 有插件条目就画座位（取代内置），
  // 否则回落 ModelSwitcher；只读态（readOnlyModel !== undefined）永远优先于本座。
  const modelSlotEntries = useSlotEntries('conversation.input.model')
  // T-626-2：conversation.input.permission 是 single 座 —— 有插件条目就画座位（取代内置），
  // 否则回落 PermissionControl；宿主开关 showPermissionControl 仍然把关。
  const permissionSlotEntries = useSlotEntries('conversation.input.permission')
  // T-626-9：conversation.input.plan 是 single 座 —— 有插件条目就在工具条左组画座位；
  // 内置计划开关仍在 `+` 菜单里，不注册进座位（空座不渲染，没插件时工具条不变）。
  const planSlotEntries = useSlotEntries('conversation.input.plan')
  // T-626-47：conversation.hero.agentPreset 是 single 座 —— 仅无 session 草稿态（draftSessionId == null）
  // 且有条目时替换 PersonaSwitcher；普通会话工具栏与无插件时保持不变。
  const heroAgentPresetEntries = useSlotEntries('conversation.hero.agentPreset')

  const skillsMenuControl = (
    <SkillsMenu
      onSelectSkill={(name) => {
        setSelectedSkill(name)
      }}
      onSelectPlugin={(pluginId) => {
        insertPluginPrompt(pluginId)
      }}
      onAttachMedia={() => void handleAttachMedia()}
      disabled={disabled || isStreaming}
      projectId={activeProjectId ?? undefined}
      showChannels={mode !== 'chat'}
      triggerClassName={composerIconControlClass}
      menuClassName="composer-flyout"
      showModeToggles={!hideModeSwitch}
      planModeEnabled={planMode}
      goalModeEnabled={goalModeEnabled}
      planModeDisabled={planModeDisabled}
      goalModeDisabled={goalModeDisabled}
      onPlanModeChange={goalModeEnabled ? undefined : onPlanModeChange}
      onGoalModeChange={onGoalModeChange}
    />
  )


  const folderControl = onSelectFolder && !hideWorkingFolderPicker && (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className={composerIconControlClass}
          onClick={onSelectFolder}
        >
          <FolderOpen className="size-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t('input.selectFolder')}</TooltipContent>
    </Tooltip>
  )

  const permissionControl = (
    <PermissionControl
      permissionMode={permissionMode}
      onSelectMode={onSelectPermissionMode}
      onOpenSettings={(tab) => onOpenSettings(tab as never)}
    />
  )

  // 运行中只要输入框里有内容（文字或附件），按钮就该是「发送」，消息由上游排队等当前轮跑完；
  // 只有输入框为空时才是「终止」。
  const hasSendableContent = Boolean(finalSerializedText.trim()) || attachedImagesCount > 0
  const isStopAction = isStreaming && !hasSendableContent
  // S-309 §4.3 第 3 条：停止要有回执。点了先显示「停止中」，5 秒还没停下来就说明
  // 这一下没停住 —— 以前点下去界面毫无变化，用户分不清是停了自己没看见，还是压根没停。
  const { state: stopState, requestStop } = useStopRequestState({ isStreaming, onStop })
  const stopFailed = isStopAction && stopState === 'failed'
  const stopPending = isStopAction && stopState === 'stopping'

  const stopTooltip = stopFailed
    ? t('input.stopFailedTooltip')
    : stopPending
      ? t('input.stoppingTooltip')
      : t('input.stopTooltip')

  const sendControl = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="default"
          className="composer-send rounded-xl px-3.5 transition-[filter,box-shadow] duration-200"
          data-composer-variant={composerVariant}
          data-tone={isStopAction ? (stopFailed ? 'danger' : 'warning') : undefined}
          onMouseDown={(event) => {
            event.preventDefault()
          }}
          onClick={isStopAction ? requestStop : onSend}
          disabled={
            isStopAction
              ? stopPending
              : !hasSendableContent ||
                disabled ||
                needsWorkingFolder ||
                pendingImageReads > 0 ||
                isOptimizingLocked
          }
          aria-label={isStopAction ? stopTooltip : t('input.sendTooltip')}
        >
          {isStopAction ? (
            stopFailed ? (
              <>
                <AlertTriangle className="mr-1.5 size-3.5" />
                <span>{t('input.stopFailed')}</span>
              </>
            ) : (
              <>
                <Spinner className="mr-1.5 size-3.5" />
                <span>{stopPending ? t('input.stopping') : t('action.stop', { ns: 'common' })}</span>
              </>
            )
          ) : (
            <>
              <span>{t(draftSessionId ? 'action.send' : 'action.start', { ns: 'common' })}</span>
              <Send className="ml-1.5 size-3.5" />
            </>
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {isStopAction ? stopTooltip : t('input.sendTooltip')}
      </TooltipContent>
    </Tooltip>
  )

  return (
    <div
      ref={toolbarRef}
      className="composer-toolbar relative z-20 mt-1 shrink-0 flex items-center justify-between gap-1 px-2 pb-2"
    >
      <div className="flex w-full items-center justify-between gap-1">
        {/* 左侧组：控件自带 px-2，间距收到 0.5 由它们自己的内边距承担分隔 */}
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto pr-1 [scrollbar-width:none]">
          {onCollabModeChange && (
            <div className="shrink-0">
              <CollabModeSwitcher
                sessionId={draftSessionIdCollab}
                disabled={collabModeDisabled || isStreaming}
                modeOverride={collabModeOverride}
                onModeChange={onCollabModeChange}
              />
            </div>
          )}
          <div className="shrink-0">
            {readOnlyModel !== undefined ? (
              <ReadOnlyModelBadge model={readOnlyModel} />
            ) : modelSlotEntries.length > 0 ? (
              <SlotOutlet
                name="conversation.input.model"
                props={{ sessionId: draftSessionId, locked: isOptimizingLocked || isStreaming }}
              />
            ) : (
              <ModelSwitcher modelRoute={modelRoute} sessionId={draftSessionId} />
            )}
          </div>
          {/* T-511 §八：dsh 的 conversation.input.model.label —— 插件在模型按钮旁显示自己的标识
              （如倍率/来源）。空座返回 null，没插件时这一排与以前一字不差。 */}
          <SlotOutlet name="conversation.input.model.label" props={{ sessionId: draftSessionId }} />
          {/* T-626-3：dsh 的 conversation.input.activity —— 模型选择器后的紧凑活动位。空座返回 null，
              onActiveChange 传稳定 no-op（不实现展开时收起附件控件的让位）。 */}
          <SlotOutlet
            name="conversation.input.activity"
            props={{
              sessionId: draftSessionId,
              locked: isOptimizingLocked || isStreaming,
              onActiveChange: noopActiveChange
            }}
          />
          <div className="shrink-0">
            {draftSessionId == null && heroAgentPresetEntries.length > 0 ? (
              <SlotOutlet name="conversation.hero.agentPreset" />
            ) : (
              <PersonaSwitcher sessionId={draftSessionId} />
            )}
          </div>
          {/* T-626-9：dsh 的 `conversation.input.plan` —— 工具条左组（`+` 菜单之前）。
              空座不渲染，没插件时这一排与以前一字不差。 */}
          {planSlotEntries.length > 0 && (
            <SlotOutlet
              name="conversation.input.plan"
              props={{ sessionId: draftSessionId, locked: isOptimizingLocked || isStreaming }}
            />
          )}
          {skillsMenuControl}
          {folderControl}
          {/* T-391 刀 2：市场插件把入口图标 inject 到 conversation.input.left —— 就落在这里。 */}
          <SlotOutlet name="composer.input.left" props={{ sessionId: draftSessionId }} />
        </div>

        {/* 右侧组是图标按钮，没有 px-2 兜底，留一点间隔免得 hover 底色块粘连 */}
        <div className="flex shrink-0 items-center gap-1">
          {/* T-394 刀 B：dsh 的 conversation.input.right —— 成对插件把动作按钮放这里（发送键之前）。 */}
          <SlotOutlet name="composer.input.right" props={{ sessionId: draftSessionId }} />
          <ClearConversationDialog
            show={showInlineClearConversation}
            hasMessages={hasMessages}
            isStreaming={isStreaming}
            activeSessionId={activeSessionId}
            queuedMessagesCount={queuedMessagesCount}
            onClearSession={onClearSession}
          />

          <ContextRing
            sessionId={draftSessionId}
            onCompressContext={onCompressContext}
            isCompressing={isContextCompressing}
          />
          {showPermissionControl
            ? permissionSlotEntries.length > 0
              ? (
                <SlotOutlet
                  name="conversation.input.permission"
                  props={{ sessionId: draftSessionId, locked: isOptimizingLocked || isStreaming }}
                />
              )
              : permissionControl
            : null}
          {sendControl}
        </div>
      </div>
    </div>
  )
}
