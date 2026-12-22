import { useCallback, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { GitCompare, Maximize2, Minimize2, FolderOpen, MoreHorizontal, ChevronLeft, RotateCcw, Pencil, Eraser, SquareTerminal } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@renderer/components/ui/dropdown-menu'
import { MessageList } from '@renderer/components/chat/MessageList'
import { ComposerBarSeat } from '@renderer/components/chat/InputArea/composer-bar-seat'
// S-207：沙箱临时关闭的倒计时 chip —— 挂在消息区左上角，无豁免时不渲染。
import { SandboxElevationChip } from '@renderer/components/chat/InputArea/sandbox-elevation-chip'
import { RenderDensityToggle } from '@renderer/components/chat/MessageList/RenderDensityToggle'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { resolveSingle } from '@renderer/lib/slots/registry'
import { useChatStore } from '@renderer/stores/chat-store'
import { useUIStore } from '@renderer/stores/ui-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useChatActions, compressSessionContext, type SendMessageOptions } from '@renderer/hooks/use-chat-actions'
import { useTerminalStore } from '@renderer/stores/terminal-store'
import { BottomTerminalDock } from '@renderer/components/terminal/BottomTerminalDock'
import { confirm } from '@renderer/components/ui/confirm-dialog'
import type { EditableUserMessageDraft } from '@renderer/lib/image-attachments'

interface SessionConversationPaneProps {
  sessionId?: string | null
}

/** T-626-29 / T-626-20：本仓无 View 体系，上游 owner 里暂无可落实现的句柄先给稳定空操作。 */
function noop(): void {}

/**
 * T-626-19：上游 `conversation.chat.aside` 的零高度层会发布 `--dsh-chat-aside-gutter`
 * （上游 `ChatView.module.css` 的 `.asideSlot`，让插件按通道宽度给消息列让位）。
 * 本仓消息列宽在 `MessageList/utils.ts`（`MESSAGE_COLUMN_CLASS`），§七 不改列宽逻辑 ⇒
 * 先发布 `0px` 占位并留变量；接入列宽联动时改为实算并删掉这条占位说明。
 */
const CHAT_ASIDE_LAYER_STYLE = { '--dsh-chat-aside-gutter': '0px' } as CSSProperties &
  Record<'--dsh-chat-aside-gutter', string>

export function SessionConversationPane({
  sessionId
}: SessionConversationPaneProps): React.JSX.Element {
  const { t } = useTranslation('layout')
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const resolvedSessionId = sessionId ?? activeSessionId
  const session = useChatStore((s) =>
    s.sessions.find((sess) => sess.id === resolvedSessionId)
  )
  // T-626-42：dsh 的 conversation.composer（chain）—— 只在会话页接；全 null / 空座回落内置输入框。
  const composerEntries = useSlotEntries('conversation.composer')
  // T-626-14：dsh 的 conversation.session.header.corner（single 座）—— 头部浮层最右角控件。
  const headerCornerEntries = useSlotEntries('conversation.session.header.corner')
  // T-626-29：dsh 的 conversation.session.header.views.actions（list 座）—— 会话视图切换动作。
  const headerViewActionsEntries = useSlotEntries('conversation.session.header.views.actions')
  // T-626-19：dsh 的 conversation.chat.aside（single 座）—— 会话级聊天旁栏（零高度绝对定位层）。
  const chatAsideEntries = useSlotEntries('conversation.chat.aside')
  // T-626-20：dsh 的 conversation.view（list 座）—— 会话视图（一次一个）；本地默认视图 id = 'chat'。
  const conversationViewEntries = useSlotEntries('conversation.view')
  const [activeViewId, setActiveViewId] = useState('chat')
  // T-626-22：dsh 的 conversation.session（single 座）—— 会话正文视图区；有注册条目时接管视图区。
  const conversationSessionEntries = useSlotEntries('conversation.session')
  // T-626-23：dsh 的 `conversation.session.header`（会话头部整体，single 座）—— 有注册时在会话页顶部渲染头部行。
  const sessionHeaderEntries = useSlotEntries('conversation.session.header')
  // 受控 open：给插件条目的 onDismiss 一个真正关菜单的句柄（不影响既有菜单项开关）。
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const resetSessionUsageStats = useChatStore((s) => s.resetSessionUsageStats)
  const clearSessionMessages = useChatStore((s) => s.clearSessionMessages)
  const renameSession = useChatStore((s) => s.renameSession)
  const { sendMessage, stopStreaming } = useChatActions()
  const isStreaming = useChatStore((s) =>
    resolvedSessionId ? Boolean(s.streamingMessages[resolvedSessionId]) : false
  )

  // Project info for terminal dock
  const project = useChatStore((s) => {
    if (!session?.projectId) return undefined
    return s.projects.find((p) => p.id === session.projectId)
  })
  const projectWorkingFolder = project?.workingFolder
  const projectId = session?.projectId ?? null
  const projectName = project?.name
  const sshConnectionId = project?.sshConnectionId ?? null

  // Bottom terminal dock state
  const bottomTerminalDockOpen = useUIStore((s) =>
    resolvedSessionId ? Boolean(s.bottomTerminalDockOpenBySessionId[resolvedSessionId]) : false
  )
  const toggleBottomTerminalDock = useUIStore((s) => s.toggleBottomTerminalDock)
  const ensureFilesTab = useUIStore((s) => s.ensureFilesTab)
  const initTerminal = useTerminalStore((s) => s.init)

  // Chat column width preference — persisted in the settings store so it
  // survives refresh/restart; MessageList and InputArea share the same flag
  // so the composer never outgrows the message column.
  const conversationFullWidth = useSettingsStore((s) => s.conversationPanelFullWidth)
  const updateSettings = useSettingsStore((s) => s.updateSettings)

  // Ensure terminal store is initialized (also done in App.tsx, but safe to double-init)
  useState(() => {
    initTerminal()
  })

  const handleSend = useCallback(
    (text: string, _images?: unknown, _options?: unknown) => {
      if (!resolvedSessionId) return
      void sendMessage({
        text,
        images: Array.isArray(_images) ? _images : undefined,
        sessionId: resolvedSessionId,
        opts: _options as SendMessageOptions | undefined
      })
    },
    [resolvedSessionId, sendMessage]
  )

  // S-193：浮窗「更多」里的「删除会话」换成了「重置用量统计」——删会话是破坏性操作，
  // 却挂在会话自身的浮窗上，误触代价太大；这里改成只把底部 token 统计归零。
  const handleResetUsageStats = useCallback(async () => {
    if (!resolvedSessionId) return
    const ok = await confirm({
      title: t('sidebar.resetUsageStatsConfirmTitle', {
        defaultValue: 'Reset token usage for this session?'
      }),
      description: t('sidebar.resetUsageStatsConfirmDesc', {
        defaultValue:
          'The counters under the composer go back to zero. Messages and their per-message token usage stay untouched.'
      }),
      variant: 'destructive'
    })
    if (!ok) return
    await resetSessionUsageStats(resolvedSessionId)
  }, [resolvedSessionId, resetSessionUsageStats, t])

  // S-204：浮窗「更多」补「清空会话」入口 —— 与左侧会话右键的「清空消息」同名同义，
  // 都走 store 的 clearSessionMessages（落库删消息，切走切回不再复活）。删消息不可逆，带二次确认。
  const handleClearSession = useCallback(async () => {
    if (!resolvedSessionId) return
    const ok = await confirm({
      title: t('sidebar.clearSessionConfirmTitle', {
        defaultValue: "Clear this session's messages?"
      }),
      description: t('sidebar.clearSessionConfirmDesc', {
        title: session?.title ?? '',
        defaultValue: 'Every message will be permanently deleted. This cannot be undone.'
      }),
      variant: 'destructive'
    })
    if (!ok) return
    clearSessionMessages(resolvedSessionId)
  }, [resolvedSessionId, session, clearSessionMessages, t])

  const handleRename = useCallback(() => {
    if (!resolvedSessionId || !session) return
    const newName = window.prompt(t('sidebar.rename', { defaultValue: 'Rename' }), session.title)
    if (newName && newName.trim() && newName.trim() !== session.title) {
      renameSession(resolvedSessionId, newName.trim())
    }
  }, [resolvedSessionId, session, renameSession, t])

  const handleToggleTerminal = useCallback((): void => {
    if (resolvedSessionId) {
      toggleBottomTerminalDock(resolvedSessionId)
    }
  }, [resolvedSessionId, toggleBottomTerminalDock])

  // Open the right panel on the Files tab for the current workspace.
  // Sessions without a working folder (global conversations) hide the
  // button entirely instead of pretending the panel has anything to show.
  const handleOpenFilesPanel = useCallback((): void => {
    if (!resolvedSessionId) return
    ensureFilesTab(resolvedSessionId)
  }, [resolvedSessionId, ensureFilesTab])

  // Open the right panel on the Context & Progress tab. The existing summary
  // tab kind is retained so persisted panel state remains compatible.
  const handleOpenSummaryPanel = useCallback((): void => {
    if (!resolvedSessionId) return
    useUIStore.getState().ensureSummaryTab(resolvedSessionId)
  }, [resolvedSessionId])

  // Toggle between the standard 820px message column and full panel width.
  // The chat column is a flex lane, so opening/closing the right panel just
  // re-clamps the available space automatically.
  const handleToggleChatWidth = useCallback((): void => {
    updateSettings({ conversationPanelFullWidth: !conversationFullWidth })
  }, [conversationFullWidth, updateSettings])

  // Manual context compression entry (ContextRing in the composer toolbar).
  // The action returns an explicit compressed/skipped/blocked/failed status.
  const handleCompressContext = useCallback(() => {
    if (!resolvedSessionId) return 'blocked' as const
    return compressSessionContext(resolvedSessionId)
  }, [resolvedSessionId])

  // S-139：编辑用户消息只把内容回填到底部输入框，不动历史消息。
  const handleEditUserMessage = useCallback(
    (_messageId: string, draft: EditableUserMessageDraft): void => {
      const ui = useUIStore.getState()
      ui.setPendingInsertText(draft.text)
      ui.setPendingInsertImages(draft.images.length > 0 ? draft.images : null)
    },
    []
  )

  if (!session) {
    return (
      <div className="flex flex-1 items-center justify-center text-muted-foreground">
        <p className="text-sm">{t('layout.noSessionSelected', { defaultValue: 'No session selected' })}</p>
      </div>
    )
  }

  const hasWorkingFolder = Boolean(session.workingFolder ?? projectWorkingFolder)

  // T-626-20：上游视图 id 在注册选项（本仓 `panelId`）；本仓 `SlotOutlet only` 按条目内部 id 过滤，
  // 故先按视图 id 选中条目，再把它的内部 id 交给 only（直接传 'chat' 匹配不到）；无条目回落内置 MessageList。
  const activeViewEntry = resolveSingle(
    conversationViewEntries.filter((entry) => entry.panelId === activeViewId)
  )
  const openConversationView = (view: string): void => {
    if (conversationViewEntries.some((entry) => entry.panelId === view)) setActiveViewId(view)
  }

  const defaultComposer = (
    <ComposerBarSeat
      composerVariant="composer"
      ownerSessionId={resolvedSessionId ?? undefined}
      onSend={handleSend}
      isStreaming={isStreaming}
      onStop={stopStreaming}
      sessionId={resolvedSessionId ?? undefined}
      workingFolder={session?.workingFolder ?? projectWorkingFolder}
      onCompressContext={handleCompressContext}
      hideWorkingFolderIndicator
      fullWidth={conversationFullWidth}
    />
  )

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* Left: Chat area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* T-626-23：dsh 的 `conversation.session.header`（会话头部整体，single 座）。本仓标题在全局
            TitleBar、动作在右上浮层，无独立会话头部容器；有注册时在会话页顶部渲染插件头部行，
            无条目时不渲染任何节点，现有布局一字不变。 */}
        {sessionHeaderEntries.length > 0 && (
          <SlotOutlet name="conversation.session.header" props={{ sessionId: session.id }} />
        )}
        {/* Messages — the session action block floats over the top-right corner */}
        <div className="relative flex flex-1 min-h-0">
          {/* T-626-22 / T-626-20：dsh 视图区。`conversation.session`（single 座，会话正文视图区）
              有注册条目时由它接管整个视图区（此时不再由本仓挂 `conversation.view`）；否则走 T-626-20 的
              `conversation.view`（list 座，一次一个，默认激活 `chat`）；再无则原样保留内置 `MessageList`。 */}
          {conversationSessionEntries.length > 0 ? (
            <SlotOutlet name="conversation.session" props={{ sessionId: session.id }} />
          ) : activeViewEntry ? (
            <SlotOutlet name="conversation.view" only={activeViewEntry.id}
              props={{
                inspectCall: undefined,
                inspectRequest: undefined,
                viewRequest: null,
                openView: openConversationView,
                completeViewRequest: noop
              }}
            />
          ) : (
            <MessageList
              fullWidth={conversationFullWidth}
              onEditUserMessage={handleEditUserMessage}
            />
          )}

          {/* T-626-19：dsh 的 `conversation.chat.aside`（聊天旁栏，single 座）——不占高的绝对定位
              兄弟层：`z-20` 低于 `z-30` 的 SandboxElevationChip / 右上动作块，整层 `pointer-events-none`
              （插件自己在子元素上开 `pointer-events-auto`）。空会话（无 session 上游早退）/ 无消息时
              不挂载；无条目时不渲染任何节点，现有布局一字不变。 */}
          {chatAsideEntries.length > 0 && session.messages.length > 0 && (
            <div
              className="pointer-events-none absolute inset-x-0 top-0 z-20"
              style={CHAT_ASIDE_LAYER_STYLE}
            >
              <SlotOutlet name="conversation.chat.aside" props={{ sessionId: session.id }} />
            </div>
          )}

          {/* Sandbox elevation chip — top-left, mirroring the action block on the right.
              放在这里而不是输入框上方：输入框那一列已经排了 API Key 提醒 / 排队面板 /
              goal 条 / todo 条，再加一条就把 composer 顶上塞满了。 */}
          <SandboxElevationChip className="absolute left-3 top-3 z-30" />

          {/* Floating vertical session action block — T-667：默认收起，鼠标移入右上角热区才显形。
              热区 = 外层右上角一小块（h-16 w-16 + p-3，贴右、上边缘），不再铺满整条动作块高度；
              块体自身是热区的子元素，鼠标移入块内（即使超出热区）hover 仍成立，
              所以显形后可正常往下移。收起态留一个半透明的「‹」（chevron-left）图标提示这里有待展开的块（T-699），
              鼠标移入后图标让位给动作块；键盘 Tab 聚焦时由 group-focus-within 显形。 */}
          <div className="group/hdr absolute right-0 top-0 z-30 h-16 w-16 p-3">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute right-3 top-3 flex size-7 items-center justify-center rounded-md border border-border/60 bg-background/70 text-muted-foreground/80 opacity-60 shadow-sm backdrop-blur-sm transition-opacity duration-150 group-hover/hdr:opacity-0 group-focus-within/hdr:opacity-0"
            >
              <ChevronLeft className="size-4" />
            </div>
            <div className="flex w-fit flex-col items-center gap-0.5 rounded-lg border border-border/60 bg-background/70 p-0.5 opacity-0 pointer-events-none shadow-sm backdrop-blur-sm transition-opacity duration-150 group-hover/hdr:pointer-events-auto group-hover/hdr:opacity-100 group-focus-within/hdr:pointer-events-auto group-focus-within/hdr:opacity-100">
              {/* Terminal toggle */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    onClick={handleToggleTerminal}
                    className={`
                      flex size-7 items-center justify-center rounded-md transition-colors
                      ${bottomTerminalDockOpen
                        ? 'bg-accent text-foreground'
                        : 'text-muted-foreground/80 hover:bg-accent hover:text-foreground'}
                    `}
                  >
                    <SquareTerminal className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="left">
                  {bottomTerminalDockOpen
                    ? t('layout.hideTerminal', { defaultValue: 'Hide terminal' })
                    : t('layout.showTerminal', { defaultValue: 'Show terminal' })}
                </TooltipContent>
              </Tooltip>

              {/* Open right panel on the Files tab — hidden for sessions
                  without a working folder (global conversations) */}
              {hasWorkingFolder && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      onClick={handleOpenFilesPanel}
                      className="flex size-7 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <FolderOpen className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="left">
                    {t('layout.openFolderPanel', { defaultValue: 'Open files panel' })}
                  </TooltipContent>
                </Tooltip>
              )}

              {/* View context and progress in the right panel */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    onClick={handleOpenSummaryPanel}
                    aria-label={t('layout.viewContextProgress', {
                      defaultValue: 'View context & progress'
                    })}
                    className="flex size-7 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <GitCompare className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="left">
                  {t('layout.viewContextProgress', { defaultValue: 'View context & progress' })}
                </TooltipContent>
              </Tooltip>

              {/* Chat column width toggle */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    onClick={handleToggleChatWidth}
                    className="flex size-7 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
                  >
                    {conversationFullWidth ? (
                      <Minimize2 className="size-4" />
                    ) : (
                      <Maximize2 className="size-4" />
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="left">
                  {conversationFullWidth
                    ? t('layout.standardChatWidth', { defaultValue: 'Restore standard width' })
                    : t('layout.widenChat', { defaultValue: 'Widen chat area' })}
                </TooltipContent>
              </Tooltip>

              {/* 渲染详细度快捷入口（S-225）—— 并进本块而不是另挂浮层：
                  单独 absolute 定位会被本块的 z-30 盖住，见 RenderDensityToggle 文件头。 */}
              <RenderDensityToggle />

              {/* T-626-4：dsh 的 conversation.session.header.actions —— 会话标题旁动作（按钮级，
                  list 座）。空座自动不占位（SlotOutlet 返回 null）。 */}
              <SlotOutlet
                name="conversation.session.header.actions"
                props={{ sessionId: session.id }}
              />

              {/* T-497 #3：dsh 的 conversation.session.header.utilities ——
                  插件往这个竖向动作块里追加自己的按钮。空座自动不占位（SlotOutlet 返回 null），
                  没装插件时这一块与以前一字不差。 */}
              <SlotOutlet name="conversation.session.header.utilities" props={{ sessionId: session.id }} />

              <div className="my-0.5 h-px w-4 bg-border/60" />

              <DropdownMenu open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button className="flex size-7 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground">
                    <MoreHorizontal className="size-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={handleRename}>
                    <Pencil className="mr-2 size-4" />
                    {t('sidebar.rename', { defaultValue: 'Rename' })}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={handleResetUsageStats} className="text-destructive">
                    <RotateCcw className="mr-2 size-4" />
                    {t('sidebar.resetUsageStats', { defaultValue: 'Reset token usage' })}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleClearSession} className="text-destructive">
                    <Eraser className="mr-2 size-4" />
                    {t('sidebar.clearSession', { defaultValue: 'Clear session' })}
                  </DropdownMenuItem>
                  {/* T-626-29：dsh 的 `conversation.session.header.views.actions`（list 座；现有「更多」
                      菜单项之后追加，空座不渲染）。本仓无 View 体系，按 §六/§八 空 entries 最小挂载。 */}
                  {headerViewActionsEntries.length > 0 && (
                    <SlotOutlet
                      name="conversation.session.header.views.actions"
                      props={{
                        entries: [],
                        onOpen: noop,
                        onPinnedChange: noop,
                        onDismiss: () => setMoreMenuOpen(false)
                      }}
                    />
                  )}
                </DropdownMenuContent>
              </DropdownMenu>

              {/* T-626-14：dsh 的 conversation.session.header.corner（头部浮层最右端，single 座；
                  无条目时不渲染任何节点，现有按钮布局不变）。 */}
              {headerCornerEntries.length > 0 && (
                <SlotOutlet name="conversation.session.header.corner" props={{ sessionId: session.id }} />
              )}
            </div>
          </div>
        </div>

        {/* Input */}
        {composerEntries.length > 0 ? (
          <SlotOutlet
            name="conversation.composer"
            props={{
              sessionId: resolvedSessionId ?? undefined,
              session,
              pendingInteraction: undefined
            }}
            fallback={defaultComposer}
          />
        ) : (
          defaultComposer
        )}

        {/* Bottom terminal dock - keep mounted, hide via CSS to preserve state.
            Global conversations (no project) still get a dock: the terminal
            falls back to the user home directory as cwd. */}
        {resolvedSessionId && (
          <div className={bottomTerminalDockOpen ? "shrink-0 border-t" : "hidden"}>
            <BottomTerminalDock
              projectId={projectId ?? ''}
              sessionId={resolvedSessionId}
              projectName={projectName}
              workingFolder={projectWorkingFolder ?? null}
              sshConnectionId={sshConnectionId}
              dockOpen={bottomTerminalDockOpen}
            />
          </div>
        )}
      </div>
    </div>
  )
}
