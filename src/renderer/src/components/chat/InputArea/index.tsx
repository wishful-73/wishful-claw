// 超标待拆分（2026-11-27，行数以实际为准）：输入区容器把「编辑区（mention / 拖拽 / 粘贴）/ 尾巴工具条 / 附件与草稿状态」三块写在同一文件，三块订阅的是不同 store。工具条已独立成 `composer-toolbar.tsx`，下一步按同一边界把编辑区与附件区各自成文件，容器只留布局与状态接线。
// InputArea: main composer component with editor, toolbar, and controls

import * as React from 'react'
import type { SendMessageOptions } from '@renderer/hooks/use-chat-actions'
import { useDebouncedTokens } from '@renderer/hooks/use-estimated-tokens'
import { usePromptRecommendation } from '@renderer/hooks/use-prompt-recommendation'
import { useChatStore } from '@renderer/stores/chat-store'
import { useComposerModeState } from './use-composer-mode-state'
import { useComposerInteractions } from './use-composer-interactions'
import { useComposerEvents } from './use-composer-events'
import { useTranslation } from 'react-i18next'
import { type ImageAttachment } from '@renderer/lib/image-attachments'
import { type FileAwareEditorHandle } from '../file-aware-editor-utils'
import { GoalSessionBar } from '@renderer/components/goal/GoalSessionControls'
import { useGoalStore } from '@renderer/stores/goal-store'
import { SessionTodoPanel } from '../SessionTodoPanel'
import { cn } from '@renderer/lib/utils'
import type { AppPluginId } from '@renderer/lib/app-plugin/types'
import {
  getHomeInputDraftKey, getProjectInputDraftKey, getSessionInputDraftKey,
  type InputDraftContext
} from '@renderer/lib/input-drafts'
import { useInputDraftPersistence } from '@renderer/hooks/use-input-draft-persistence'

// Extracted modules
import { InputAreaProps } from './types'
import {
  MIN_INPUT_HEIGHT, DEFAULT_SESSION_INPUT_HEIGHT, placeholderKeys, defaultRecommendationKeys
} from './types'
import {
  summarizeQueuedMessage, selectedFileItemToReference
} from './utils'
import { ComposerStatusIndicator } from './runtime-status'
import { ComposerRuntimeStatusFooter } from './composer-runtime-status-footer'
import { useComposerHeight } from './use-composer-height'
import { useImageAttachments } from './use-image-attachments'
import { useQueuedMessages } from './use-queued-messages'
import { usePromptOptimizer } from './use-prompt-optimizer'
import { QueuedMessagesPanel } from './queued-messages-panel'
import { ImagePreviewStrip } from './image-preview-strip'
import { InputAreaBanners } from './input-area-banners'
import { ComposerToolbar } from './composer-toolbar'
import { useComposerKeydown } from './use-composer-keydown'
import { useDragDrop } from './use-drag-drop'
import { useComposerEditor } from './use-composer-editor'
import { useSlashCommands } from './use-slash-commands'
import { useFileSearch } from './use-file-search'
import { useContextCompression } from './use-context-compression'
import { ComposerEditorArea } from './composer-editor-area'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { useInputAreaSelectors } from './use-input-area-selectors'
import { useInputAreaEffects } from './use-input-area-effects'

export function InputArea({
  sessionId, onSend, onStop, onSelectFolder, isStreaming = false, workingFolder,
  hideWorkingFolderIndicator = false, hideWorkingFolderPicker = false, onCompressContext,
  disabled = false, draftKeyOverride, suppressPendingQueue = false,
  hideGoalSessionBar = false, hideModeSwitch = false, modelRoute = 'main',
  readOnlyModel, attachedFooter = false, fullWidth = false
}: InputAreaProps): React.JSX.Element {
  const { t } = useTranslation('chat')
  const defaultSessionInputHeight = Math.max(DEFAULT_SESSION_INPUT_HEIGHT, MIN_INPUT_HEIGHT)

  const sel = useInputAreaSelectors({ sessionId: sessionId ?? undefined, workingFolder: workingFolder as any, modelRoute })
  const {
    chatView, isHomeComposer,
    language: currentLanguage,
    clarifyAutoAcceptRecommended, animationsEnabled,
    supportsVision, composerModelCfg, composerAutoModelLabel,
    mode, openSettings, openFilePreview,
    activeProjectId, activeSessionId, hasMessages, clearSessionMessages,
    draftSessionId, targetSession, projectScoped,
    planMode, hasActiveGoal, pendingReviewPlanId, hasApiKey
  } = sel
  const needsWorkingFolder = projectScoped && !workingFolder && Boolean(onSelectFolder)

  const [selectedSkill, setSelectedSkill] = React.useState<string | null>(null)
  const [autoAcceptCountdown, setAutoAcceptCountdown] = React.useState<number | null>(null)
  const [pendingGoalMode, setPendingGoalMode] = React.useState(false)
  const removePersistedDraftRef = React.useRef<(() => void) | null>(null)
  const flyoutPointerRef = React.useRef<{ x: number; y: number } | null>(null)
  const slashListRef = React.useRef<HTMLDivElement | null>(null)
  const fileListRef = React.useRef<HTMLDivElement | null>(null)
  const draftReadyKeyRef = React.useRef<string | null>(null)
  const userEditedDraftKeyRef = React.useRef<string | null>(null)
  const editorRef = React.useRef<FileAwareEditorHandle | null>(null)
  const draftSaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [attachedImages, setAttachedImages] = React.useState<ImageAttachment[]>([])
  const [previewImage, setPreviewImage] = React.useState<ImageAttachment | null>(null)
  const [pendingImageReads, setPendingImageReads] = React.useState(0)

  const {
    documentNodes, setDocumentNodes,
    selectedFiles, setSelectedFiles,
    highlightedFileId, setHighlightedFileId,
    editorSelection, setEditorSelection,
    text, finalSerializedText,
    documentRef, selectedFilesRef,
    applyEditorStateFromSerializedText, setText, focusInputAtEnd,
    replaceSelectionWithText, addFilesToEditor,
    getLiveEditorState, resetComposer,
    handleEditorDocumentChange, handleRemoveFileReference,
    expandPastedBlock
  } = useComposerEditor({
    workingFolder, editorRef, attachedImages,
    draftSaveTimerRef,
    removePersistedDraft: () => removePersistedDraftRef.current?.(),
    setSelectedSkill, setAttachedImages, setPreviewImage
  })

  const getSessionMessages = React.useCallback(
    () => useChatStore.getState().getSessionMessages(activeSessionId ?? ''),
    [activeSessionId]
  )

  const {
    rootRef, containerRef, imagePreviewRef, bottomToolbarRef,
    inputHeight, autoInputHeight, autoMaxInputHeight, handleDragStart
  } = useComposerHeight({
    isSessionComposer: chatView === 'session' || Boolean(sessionId),
    defaultSessionInputHeight, editorRef,
    attachedImagesCount: attachedImages.length, selectedSkill,
    documentNodes, selectedFiles
  })

  const {
    isOptimizing, optimizingText, optimizationOptions, showOptimizationDialog,
    setShowOptimizationDialog, selectedOptionIndex, setSelectedOptionIndex,
    handleSelectOption, handleCancelOptimization
  } = usePromptOptimizer({ text, currentLanguage: currentLanguage as 'en' | 'zh', setText, focusInputAtEnd })
  const isOptimizingLocked = isOptimizing || showOptimizationDialog

  const {
    fileSearchLoading,
    selectedFileSearchIndex, setSelectedFileSearchIndex,
    activeFileMention, fileMenuOpen, insertSelectedFile,
    fileMenuRows, applyFileMenuRow, atTriggerTimedOut
  } = useFileSearch({
    text, editorSelection, projectScoped, workingFolder,
    selectedFilesRef, replaceSelectionWithText,
    setSelectedSkill, fileListRef
  })

  const hasFileReferences = React.useMemo(() => selectedFiles.length > 0, [selectedFiles])
  const recommendationFallback = t(defaultRecommendationKeys[mode as never])
  const shouldAutoAcceptRecommendation =
    mode === 'clarify' && clarifyAutoAcceptRecommended && !disabled && !isOptimizingLocked && !isStreaming
  const getCaretAtEnd = React.useCallback(() => {
    return editorSelection.start === editorSelection.end && editorSelection.end === text.length
  }, [editorSelection.end, editorSelection.start, text.length])
  const {
    suggestionText, effectivePlaceholder, acceptSuggestion,
    cancelPendingRequest: cancelPromptRecommendation,
    handleFocus: handleRecommendationFocus, handleBlur: handleRecommendationBlur,
    handleSelectionChange: handleRecommendationSelectionChange,
    handleCompositionStart: handleRecommendationCompositionStart,
    handleCompositionEnd: handleRecommendationCompositionEnd
  } = usePromptRecommendation({
    mode, sessionId: activeSessionId, text, getRecentMessages: getSessionMessages,
    selectedSkill, images: attachedImages, disabled: disabled || isOptimizingLocked,
    isStreaming, fallbackSuggestion: recommendationFallback, getCaretAtEnd
  })

  const activeDraftKey = React.useMemo(() => {
    if (draftKeyOverride) return draftKeyOverride
    if (draftSessionId) return getSessionInputDraftKey(draftSessionId)
    if (activeProjectId) return getProjectInputDraftKey(activeProjectId)
    return getHomeInputDraftKey()
  }, [activeProjectId, draftKeyOverride, draftSessionId])

  const draftContext = React.useMemo<InputDraftContext>(() => {
    const wf = workingFolder ?? null
    if (draftKeyOverride) return { scope: draftKeyOverride.startsWith('subagent:') ? 'subagent' : 'custom', sessionId: draftSessionId, projectId: activeProjectId, mode, workingFolder: wf }
    if (draftSessionId) return { scope: 'session', sessionId: draftSessionId, projectId: activeProjectId, mode, workingFolder: wf }
    if (activeProjectId) return { scope: 'project', projectId: activeProjectId, mode, workingFolder: wf }
    return { scope: 'home', mode, workingFolder: wf }
  }, [activeProjectId, draftKeyOverride, draftSessionId, mode, workingFolder])

  const handleUserEdit = React.useCallback(() => {
    userEditedDraftKeyRef.current = activeDraftKey
  }, [activeDraftKey])

  React.useEffect(() => {
    if (userEditedDraftKeyRef.current !== activeDraftKey) {
      userEditedDraftKeyRef.current = null
    }
  }, [activeDraftKey])

  const {
    hydrated: inputDraftHydrated, loadedDraft: persistedDraft,
    saveDraft: savePersistedDraft, removeDraft: removePersistedDraft
  } = useInputDraftPersistence({ draftKey: activeDraftKey, context: draftContext })
  removePersistedDraftRef.current = removePersistedDraft

  const {
    slashQuery, slashMenuOpen, slashSuggestionsLoading,
    filteredSlashSuggestions, selectedSlashIndex, setSelectedSlashIndex,
    insertPluginPrompt, applySlashSuggestion,
    dismissSlashMenu, slashTriggerTimedOut
  } = useSlashCommands({
    text, workingFolder, activeProjectId,
    editorRef, editorSelection, selectedFiles, selectedFilesRef, documentRef,
    applyEditorStateFromSerializedText, focusInputAtEnd,
    setSelectedSkill, setSelectedFiles, setDocumentNodes, slashListRef
  })

  const hasPendingGoalMode = pendingGoalMode && !hasActiveGoal && !useGoalStore.getState().goalProgressBySession[draftSessionId ?? '']
  const goalModeEnabled = hasActiveGoal || pendingGoalMode
  const composerWidthClass = fullWidth ? 'mx-auto w-full max-w-none' : 'mx-auto w-full max-w-[820px]'

  ;(useInputAreaEffects as any)({
    draftSessionId, hasActiveGoal, workingFolder, isHomeComposer,
    shouldAutoAcceptRecommendation, suggestionText, text, acceptSuggestion,
    applyEditorStateFromSerializedText, selectedFiles, focusInputAtEnd, handleRecommendationSelectionChange,
    inputDraftHydrated, persistedDraft, activeDraftKey, finalSerializedText,
    userEditedDraftKeyRef,
    attachedImages, selectedSkill, savePersistedDraft,
    setPendingGoalMode, setAutoAcceptCountdown,
    setAttachedImages, setPreviewImage, setSelectedSkill, setHighlightedFileId, setEditorSelection,
    editorRef, rootRef, draftSaveTimerRef, draftReadyKeyRef, isStreaming, disabled, replaceSelectionWithText,
  })

  const { addImages, removeImage, getPastedImageFiles, handleAttachMedia } = useImageAttachments({
    supportsVision, t, addFilesToEditor, setAttachedImages, setPreviewImage, setPendingImageReads
  })

  const {
    queuedMessages, queueClearConfirmOpen, setQueueClearConfirmOpen,
    removeQueuedMessage, takeBackQueuedMessage, clearQueuedMessagesForActiveSession,
    handleClearQueuedMessages, resumeQueuedMessages, isQueueDispatchPaused,
    canInsertQueuedMessageNow, insertQueuedMessageNow
  } = useQueuedMessages({
    activeSessionId, suppressPendingQueue, t
  })

  const { handlePreviewFile, handleLocateFileReference, handlePaste, handleEditorSelectionChange } = useComposerInteractions({
    selectedFilesRef, editorRef, editorSelection, setEditorSelection, setHighlightedFileId,
    openFilePreview, replaceSelectionWithText, getPastedImageFiles, addImages,
    handleRecommendationSelectionChange
  })

  const {
    effectiveCollabMode, effectivePermissionMode,
    handleCollabModeChange, handlePlanModeChange, handleGoalModeChange,
    permissionMode, handleSelectPermissionMode
  } = useComposerModeState({
    projectScoped, draftSessionId, resetKey: activeDraftKey, targetSession,
    disabled, isStreaming, isOptimizingLocked, pendingImageReads,
    hasActiveGoal, focusInputAtEnd, setPendingGoalMode, t
  })

  const handleSend = React.useCallback((): void => {
    // Commit the browser DOM before reading/resetting the controlled editor.
    // This closes the rAF gap that can otherwise lose or duplicate the final key.
    editorRef.current?.flushPendingInput()
    const liveEditorState = getLiveEditorState()
    // T-13: send the serialized text so long pastes stay collapsed as
    // `<pasted-block>` chips in the transcript; the model payload expands them
    // back to the verbatim text in useChatActions.
    const serializedText = liveEditorState.serializedText.trim()
    if (!serializedText && attachedImages.length === 0) return
    if (disabled || needsWorkingFolder || pendingImageReads > 0) return
    const hasLeadingSlashCommand = liveEditorState.plainText.trimStart().startsWith('/')
    const message = selectedSkill && !hasLeadingSlashCommand ? `[Skill: ${selectedSkill}]\n${serializedText}` : serializedText
    const sendOptions: SendMessageOptions = { clearCompletedTasksOnTurnStart: true, enablePlanMode: planMode || undefined }
    const selectedFileReferences = liveEditorState.selectedFiles.map(selectedFileItemToReference)
    if (selectedFileReferences.length > 0) sendOptions.selectedFileReferences = selectedFileReferences
    sendOptions.sessionMode = goalModeEnabled ? 'goal' : (!projectScoped ? 'global' : 'normal')
    sendOptions.collaborationMode = effectiveCollabMode
    sendOptions.permissionMode = effectivePermissionMode
    onSend?.(message, attachedImages.length > 0 ? attachedImages : undefined, sendOptions)
    resetComposer()
  }, [getLiveEditorState, attachedImages, disabled, needsWorkingFolder, pendingImageReads,
      goalModeEnabled, projectScoped, effectiveCollabMode, effectivePermissionMode,
      cancelPromptRecommendation, selectedSkill, onSend, planMode, resetComposer, t, editorRef])

  const handleKeyDown = useComposerKeydown({
    isOptimizingLocked, fileMenuOpen, slashMenuOpen, fileMenuRows,
    applyFileMenuRow, selectedFileSearchIndex,
    setSelectedFileSearchIndex, filteredSlashSuggestions, selectedSlashIndex, setSelectedSlashIndex,
    activeFileMention, editorRef, setEditorSelection, applySlashSuggestion,
    dismissSlashMenu,
    acceptSuggestion, applyEditorStateFromSerializedText, selectedFiles, focusInputAtEnd,
    handleRecommendationSelectionChange, handleSend
  })

  const { dragging, dropZoneRef, handleDragOver, handleDragLeave, handleDropWrapped } = useDragDrop({ addFilesToEditor })

  /**
   * 一个 DOM 节点挂两个 ref。
   *
   * `containerRef` 归 `useComposerHeight` 量高度用，`dropZoneRef` 归 `useDragDrop`
   * 判壳侧拖放的落点（T-200）。合成回调而不是多包一层 div：多一层会改变
   * `offsetHeight` 的参照，高度计算和拖拽把手都会跟着漂。
   */
  const composerShellRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node
      dropZoneRef.current = node
    },
    [containerRef, dropZoneRef]
  )
  const { contextCompressionStatus, isContextCompressing, handleCompressContext, contextCompressionStatusLabel } = useContextCompression({ onCompressContext, t })

  useComposerEvents(setText, focusInputAtEnd)

  const editorPlaceholder = pendingReviewPlanId
    ? t('input.placeholderPlanReview', { defaultValue: 'Enter suggestions for this plan...' })
    : (effectivePlaceholder ?? t(placeholderKeys[mode as never] ?? 'input.placeholder'))

  const composerIconControlClass = 'composer-control rounded-xl'
  const debouncedTokens = useDebouncedTokens(finalSerializedText)
  // T-626-12：输入框浮层座位（list）。空座不渲染。
  const overlayEntries = useSlotEntries('conversation.input.overlay')
  // T-626-18：dsh 的 conversation.input.placeholder（chain，按 sessionId 选路）。
  const placeholderEntries = useSlotEntries('conversation.input.placeholder')
  // T-626-13：草稿附件栏 / 拖放目标座位（single）。有插件条目时由插件接管附件展示。
  const attachmentEntries = useSlotEntries('conversation.input.attachments')
  const composerRunStatus = { isStreaming, draftInputTokens: debouncedTokens, isOptimizing, pendingImageReads, contextCompressionStatus, contextCompressionStatusLabel }

  return (
    <div ref={rootRef} data-tour="composer" className={cn('px-4 py-3', attachedFooter ? 'pb-0' : 'pb-4')}>
      <InputAreaBanners
        hasApiKey={hasApiKey}
        needsWorkingFolder={needsWorkingFolder}
        onSelectFolder={onSelectFolder}
        mode={mode}
        planMode={planMode}
        projectScoped={projectScoped}
        draftSessionId={draftSessionId}
        workingFolder={workingFolder}
        hideWorkingFolderIndicator={hideWorkingFolderIndicator}
        hasPendingGoalMode={hasPendingGoalMode}
        composerWidthClass={composerWidthClass}
        openSettings={(tab) => openSettings(tab as never)}
      />

      <QueuedMessagesPanel
        queuedMessages={queuedMessages} composerWidthClass={composerWidthClass} animationsEnabled={animationsEnabled}
        takeBackQueuedMessage={takeBackQueuedMessage} removePendingSessionMessage={removeQueuedMessage}
        isQueueDispatchPaused={isQueueDispatchPaused} resumeQueuedMessages={resumeQueuedMessages}
        handleClearQueuedMessages={handleClearQueuedMessages} queueClearConfirmOpen={queueClearConfirmOpen}
        setQueueClearConfirmOpen={setQueueClearConfirmOpen} clearQueuedMessagesForActiveSession={clearQueuedMessagesForActiveSession}
        canInsertNow={canInsertQueuedMessageNow} handleInsertNow={insertQueuedMessageNow}
        summarizeQueuedMessage={summarizeQueuedMessage}
      />

      {!hideGoalSessionBar && draftSessionId && (
        <GoalSessionBar sessionId={draftSessionId} className={cn('mb-2', fullWidth && 'max-w-none')} />
      )}

      <SessionTodoPanel projectScoped={projectScoped} draftSessionId={draftSessionId} className={composerWidthClass} />

      <div className={composerWidthClass}>
        <div
          ref={composerShellRef}
          className={cn(
            'composer-shell relative flex flex-col transition-[box-shadow,border-color] duration-200',
            fileMenuOpen || slashMenuOpen ? 'overflow-visible' : 'overflow-hidden',
            attachedFooter && 'composer-shell--attached-footer',
            dragging && 'ring-2 ring-primary/50'
          )}
          data-composer-variant="session"
          style={inputHeight !== null ? { height: inputHeight } : { height: autoInputHeight, maxHeight: autoMaxInputHeight }}
        >
          {chatView === 'session' || Boolean(sessionId) ? (
            <div className="composer-drag-handle flex h-3 cursor-row-resize items-center justify-center" onMouseDown={handleDragStart}>
              <div className="composer-drag-grip h-1 w-11 rounded-full" />
            </div>
          ) : null}
          {draftSessionId && <ComposerStatusIndicator sessionId={draftSessionId} {...composerRunStatus} />}
          {attachmentEntries.length > 0 ? (
            /* T-626-13：dsh 的 conversation.input.attachments（单座，插件接管附件栏） */
            <SlotOutlet
              name="conversation.input.attachments"
              props={{
                sessionId: draftSessionId,
                attachments: attachedImages,
                canAcceptDrop: !disabled,
                onAddFiles: addFilesToEditor,
                onRemoveAttachment: removeImage,
                uploads: {},
                onRetryFile: () => {}
              }}
            />
          ) : (
            <ImagePreviewStrip
              attachedImages={attachedImages}
              animationsEnabled={animationsEnabled}
              imagePreviewRef={imagePreviewRef}
              setPreviewImage={setPreviewImage}
              removeImage={removeImage}
              previewImage={previewImage}
            />
          )}
          <ComposerEditorArea
            dragging={dragging}
            handleDragOver={handleDragOver}
            handleDragLeave={handleDragLeave}
            handleDropWrapped={handleDropWrapped}
            editorRef={editorRef}
            documentNodes={documentNodes}
            selectedFiles={selectedFiles}
            disabled={disabled}
            isOptimizingLocked={isOptimizingLocked}
            isOptimizing={isOptimizing}
            selectedSkill={selectedSkill}
            onClearSelectedSkill={() => setSelectedSkill(null)}
            attachedImages={attachedImages}
            supportsVision={supportsVision}
            placeholder={
              placeholderEntries.length > 0 && draftSessionId && !pendingReviewPlanId ? (
                <SlotOutlet
                  name="conversation.input.placeholder"
                  props={{ sessionId: draftSessionId }}
                  fallback={editorPlaceholder}
                />
              ) : (
                editorPlaceholder
              )
            }
            suggestionText={suggestionText}
            showSuggestion={Boolean(suggestionText && text.length > 0 && !hasFileReferences && !activeFileMention && !slashMenuOpen)}
            shouldAutoAcceptRecommendation={shouldAutoAcceptRecommendation}
            autoAcceptCountdown={autoAcceptCountdown}
            hasFileReferences={hasFileReferences}
            highlightedFileId={highlightedFileId}
            onDocumentChange={handleEditorDocumentChange}
            onSelectionChange={handleEditorSelectionChange}
            onUserEdit={handleUserEdit}
            onFocus={handleRecommendationFocus}
            onBlur={handleRecommendationBlur}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onCompositionStart={handleRecommendationCompositionStart}
            onCompositionEnd={() => handleRecommendationCompositionEnd()}
            onReferencePreview={handlePreviewFile}
            onReferenceLocate={handleLocateFileReference}
            onReferenceDelete={handleRemoveFileReference}
            onPastedBlockExpand={expandPastedBlock}
            showOptimizationDialog={showOptimizationDialog}
            setShowOptimizationDialog={setShowOptimizationDialog}
            optimizationOptions={optimizationOptions}
            optimizingText={optimizingText}
            selectedOptionIndex={selectedOptionIndex}
            setSelectedOptionIndex={setSelectedOptionIndex}
            onUseOption={handleSelectOption}
            onCancelOptimization={handleCancelOptimization}
            fileMenuOpen={fileMenuOpen}
            fileSearchLoading={fileSearchLoading}
            fileMenuRows={fileMenuRows}
            applyFileMenuRow={applyFileMenuRow}
            atTriggerTimedOut={atTriggerTimedOut}
            selectedFileSearchIndex={selectedFileSearchIndex}
            setSelectedFileSearchIndex={setSelectedFileSearchIndex}
            flyoutPointerRef={flyoutPointerRef}
            insertSelectedFile={insertSelectedFile}
            needsWorkingFolder={needsWorkingFolder}
            onSelectFolder={onSelectFolder}
            slashMenuOpen={slashMenuOpen}
            slashQuery={slashQuery}
            slashSuggestionsLoading={slashSuggestionsLoading}
            filteredSlashSuggestions={filteredSlashSuggestions}
            selectedSlashIndex={selectedSlashIndex}
            setSelectedSlashIndex={setSelectedSlashIndex}
            slashListRef={slashListRef}
            applySlashSuggestion={applySlashSuggestion}
            slashTriggerTimedOut={slashTriggerTimedOut}
          />
          <ComposerToolbar
            readOnlyModel={readOnlyModel}
            modelRoute={modelRoute}
            draftSessionId={draftSessionId}
            disabled={disabled}
            isStreaming={isStreaming}
            setSelectedSkill={setSelectedSkill}
            insertPluginPrompt={(id, _focus) => insertPluginPrompt(id as AppPluginId)}
            handleAttachMedia={handleAttachMedia}
            activeProjectId={activeProjectId}
            mode={mode}
            hideModeSwitch={hideModeSwitch}
            planMode={planMode}
            goalModeEnabled={goalModeEnabled}
            planModeDisabled={disabled || isStreaming || !projectScoped}
            goalModeDisabled={disabled || isStreaming || isOptimizingLocked || pendingImageReads > 0}
            onPlanModeChange={handlePlanModeChange}
            onGoalModeChange={handleGoalModeChange}
            draftSessionIdCollab={draftSessionId}
            collabModeDisabled={disabled || isStreaming || isOptimizingLocked || pendingImageReads > 0}
            collabModeOverride={effectiveCollabMode}
            onCollabModeChange={projectScoped ? handleCollabModeChange : undefined}
            onSelectFolder={onSelectFolder}
            hideWorkingFolderPicker={hideWorkingFolderPicker}
            isOptimizingLocked={isOptimizingLocked}
            permissionMode={permissionMode}
            showPermissionControl={!targetSession?.pluginId}
            onSelectPermissionMode={handleSelectPermissionMode}
            onOpenSettings={(tab) => openSettings(tab as never)}
            onStop={onStop}
            onSend={handleSend}
            finalSerializedText={finalSerializedText}
            attachedImagesCount={attachedImages.length}
            needsWorkingFolder={needsWorkingFolder}
            pendingImageReads={pendingImageReads}
            onCompressContext={onCompressContext ? handleCompressContext : undefined}
            isContextCompressing={isContextCompressing}
            showInlineClearConversation={false}
            hasMessages={hasMessages}
            activeSessionId={activeSessionId}
            queuedMessagesCount={queuedMessages.length}
            onClearSession={clearSessionMessages}
            composerIconControlClass={composerIconControlClass}
            toolbarRef={bottomToolbarRef}
          />
          {/* T-626-12：dsh 的 conversation.input.overlay（输入框浮层位） */}
          {overlayEntries.length > 0 && (
            <SlotOutlet name="conversation.input.overlay" props={{ sessionId: draftSessionId }} />
          )}
          {/* T-497：dsh 的 composer dock 条（composer-plus 的工具排就落在这里） */}
          <ComposerDockRow sessionId={draftSessionId} />
        </div>
        {draftSessionId && (
          <ComposerRuntimeStatusFooter
            sessionId={draftSessionId}
            model={composerModelCfg}
            autoModelLabel={composerAutoModelLabel}
            {...composerRunStatus}
          />
        )}
      </div>
    </div>
  )
}

// Re-export RuntimeTokenStatistics for external consumers
export { RuntimeTokenStatistics } from './runtime-status'

/**
 * T-497 #1 / #2：`conversation.composer.dock` 与 `conversation.input.dock`。
 *
 * dsh 里这是**两个不同座位**（工具排 / 输入区附加条），合成一个会让「注进 A 却画在 B」
 * 变成静默错位，所以两个名字各留一个出口，只是并排在同一条里。
 *
 * 空座整体不占位：两边都没条目时返回 null —— 没装插件的输入框必须和以前一字不差。
 */
function ComposerDockRow({ sessionId }: { sessionId: string | null | undefined }): React.JSX.Element | null {
  const composerDock = useSlotEntries('conversation.composer.dock')
  const inputDock = useSlotEntries('conversation.input.dock')
  if (composerDock.length === 0 && inputDock.length === 0) return null
  return (
    <div className="composer-dock flex flex-wrap items-center gap-1 px-2 pb-2">
      <SlotOutlet name="conversation.composer.dock" props={{ sessionId }} />
      <SlotOutlet name="conversation.input.dock" props={{ sessionId }} />
    </div>
  )
}
