// 500 行豁免（2026-10-28，行数以实际为准）：contenteditable 编辑器的 selection / IME / undo 三层强耦合在同一 DOM 节点上，拆子组件需把 ref、选区与撤销栈整体透传。
// 豁免依据：AGENTS.md 大文件拆分 第 5 条第 3 类（拆分后需大量 props 透传或 state 搬运的组件）。

import * as React from 'react'
import { cn } from '@renderer/lib/utils'
import { type FileAwareEditorHandle, type FileAwareEditorProps, renderDocument, isSameDocument, parseDomToDocument, getSelectionOffsets, setSelectionFromPoint, setSelectionOffsets, editorDocumentToPlainText, deleteAdjacentChip } from './file-aware-editor-utils'
import { EditorSelectionOffsets } from './file-aware-editor-utils'
import { isImeTailAheadOfState } from './file-aware-editor-ime'
import {
  collapseRestoredHistorySelection,
  isHistoryInputType,
  selectionWasExpandedBeforeMutation
} from './file-aware-editor-undo-selection'

export const FileAwareEditor = React.forwardRef<FileAwareEditorHandle, FileAwareEditorProps>(
  function FileAwareEditor(
    {
      document,
      files,
      disabled = false,
      placeholder,
      suggestionText,
      showSuggestion = false,
      highlightedFileId,
      onDocumentChange,
      onSelectionChange,
      onFocus,
      onBlur,
      onKeyDown,
      onPaste,
      onUserEdit,
      onCompositionStart,
      onCompositionEnd,
      onReferencePreview,
      onReferenceLocate,
      onReferenceDelete,
      onPastedBlockExpand,
      className
    },
    ref
  ) {
    const editorRef = React.useRef<HTMLDivElement>(null)
    const suggestionOverlayRef = React.useRef<HTMLDivElement>(null)
    const selectionRef = React.useRef<EditorSelectionOffsets>({ start: 0, end: 0 })
    // 最近一次用户输入是否发生在「用户自己选中了一段」之上。撤销边界只能看到此刻的
    // selectionRef（删除后已被收成折叠），要靠这个标记区分该保留的还原选区与幻影选区。
    const lastMutationReplacedSelectionRef = React.useRef(false)
    const focusedRef = React.useRef(false)
    const selectionSyncFrameRef = React.useRef<number | null>(null)
    const documentSyncFrameRef = React.useRef<number | null>(null)
    const compositionEndRafRef = React.useRef<number | null>(null)
    const isComposingRef = React.useRef(false)
    const pendingUserInputRef = React.useRef(false)
    /**
     * T-269：上一轮「用户输入」时看到的 `document` 引用。
     *
     * `pendingUserInputRef` 只说「用户刚打过字」，说不出「这一趟是不是用户打字
     * 引起的重渲染」。外部驱动的 state 变化（粘贴折叠、程序化插入）也走同一个
     * `document` prop，用引用比对把它们区分开：数组换新 ⇒ 外部改的，必须渲染。
     */
    const lastUserInputDocumentRef = React.useRef<unknown>(null)
    const pendingRenderAfterCompositionRef = React.useRef(false)
    // 仅在 compositionend 之后为 true，用来把 IME 末字符保护限定在结算窗口内。
    // 不设窗口会误伤「发送后清空输入框」这类 state 变短的程序化重置。
    const imeSettleWindowRef = React.useRef(false)
    const flushDocumentSyncRef = React.useRef<(() => void) | null>(null)
    const [compositionRenderVersion, bumpCompositionRenderVersion] = React.useReducer(
      (version: number) => version + 1,
      0
    )
    const [hasLiveContent, setHasLiveContent] = React.useState(false)
    const handlersRef = React.useRef<
      Pick<
        FileAwareEditorProps,
        'onReferencePreview' | 'onReferenceLocate' | 'onReferenceDelete' | 'onPastedBlockExpand'
      >
    >({})
    const lastRenderedHighlightRef = React.useRef<string | null | undefined>(undefined)

    React.useEffect(() => {
      handlersRef.current = {
        onReferencePreview,
        onReferenceLocate,
        onReferenceDelete,
        onPastedBlockExpand
      }
    }, [onPastedBlockExpand, onReferenceDelete, onReferenceLocate, onReferencePreview])

    const syncLiveContent = React.useCallback(() => {
      const root = editorRef.current
      if (!root) return
      const liveDocument = parseDomToDocument(root)
      const livePlainText = editorDocumentToPlainText(liveDocument, files)
      setHasLiveContent(livePlainText.length > 0)
    }, [files])

    const syncSelection = React.useCallback(() => {
      const root = editorRef.current
      if (!root) return selectionRef.current
      const selection = getSelectionOffsets(root, files, selectionRef.current)
      // 组合期间的实时选区是未上屏文本的下划线区间，不是用户选区。原样存下后，
      // 结算引发的重渲染会把它回画到长度已经变化的文本上（观感＝撤销后莫名选中）。
      // 只保留区间末端，即上屏后光标该在的位置。
      selectionRef.current = isComposingRef.current
        ? { start: selection.end, end: selection.end }
        : selection
      onSelectionChange?.(selectionRef.current)
      return selectionRef.current
    }, [files, onSelectionChange])

    const scheduleSelectionSync = React.useCallback(() => {
      if (selectionSyncFrameRef.current !== null) {
        window.cancelAnimationFrame(selectionSyncFrameRef.current)
      }
      selectionSyncFrameRef.current = window.requestAnimationFrame(() => {
        selectionSyncFrameRef.current = null
        syncSelection()
      })
    }, [syncSelection])


    React.useEffect(() => {
      const handleSelectionChange = (): void => {
        const root = editorRef.current
        const selection = window.getSelection()
        if (!root || !selection || selection.rangeCount === 0) return
        const range = selection.getRangeAt(0)
        if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return
        scheduleSelectionSync()
      }

      window.document.addEventListener('selectionchange', handleSelectionChange)
      return () => {
        window.document.removeEventListener('selectionchange', handleSelectionChange)
        // T-269：取消后必须把 ref 归位。`scheduleDocumentSync` 的入口是
        // `if (documentSyncFrameRef.current !== null) return` —— 只 cancel
        // 不置 null，那一帧的回调永远不会跑（`pendingUserInputRef = false`
        // 就在它里面），此后所有 `scheduleDocumentSync` 都被入口挡掉，
        // `pendingUserInputRef` 永久停在 true。这个组件会随会话切换反复
        // 重建，实测能稳定复现「粘贴块再也出不来」。
        if (selectionSyncFrameRef.current !== null) {
          window.cancelAnimationFrame(selectionSyncFrameRef.current)
          selectionSyncFrameRef.current = null
        }
        if (documentSyncFrameRef.current !== null) {
          window.cancelAnimationFrame(documentSyncFrameRef.current)
          documentSyncFrameRef.current = null
          pendingUserInputRef.current = false
        }
        if (compositionEndRafRef.current !== null) {
          window.cancelAnimationFrame(compositionEndRafRef.current)
          compositionEndRafRef.current = null
        }
      }
    }, [scheduleSelectionSync])

    const flushDocumentSync = React.useCallback(() => {
      const root = editorRef.current
      if (!root) return
      const nextDocument = parseDomToDocument(root)
      if (!isSameDocument(nextDocument, document)) {
        onDocumentChange(nextDocument)
      }
    }, [document, onDocumentChange])

    flushDocumentSyncRef.current = flushDocumentSync

    React.useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          const root = editorRef.current
          if (!root) return
          root.focus()
          focusedRef.current = true
          const selection = window.getSelection()
          const hasEditorSelection =
            selection &&
            selection.rangeCount > 0 &&
            root.contains(selection.getRangeAt(0).startContainer) &&
            root.contains(selection.getRangeAt(0).endContainer)
          if (!hasEditorSelection) {
            setSelectionOffsets(root, selectionRef.current.start, selectionRef.current.end)
          }
        },
        focusAtEnd: () => {
          const root = editorRef.current
          if (!root) return
          root.focus()
          focusedRef.current = true
          const plainText = editorDocumentToPlainText(document, files)
          selectionRef.current = { start: plainText.length, end: plainText.length }
          setSelectionOffsets(root, plainText.length, plainText.length)
          onSelectionChange?.(selectionRef.current)
        },
        setSelectionOffsets: (start, end = start) => {
          const root = editorRef.current
          if (!root) return
          selectionRef.current = { start, end }
          setSelectionOffsets(root, start, end)
          onSelectionChange?.(selectionRef.current)
        },
        getSelectionOffsets: () => {
          const root = editorRef.current
          if (!root) return selectionRef.current
          return getSelectionOffsets(root, files, selectionRef.current)
        },
        getDocumentSnapshot: () => {
          const root = editorRef.current
          if (!root) return document
          return parseDomToDocument(root)
        },
        flushPendingInput: () => {
          if (documentSyncFrameRef.current !== null) {
            window.cancelAnimationFrame(documentSyncFrameRef.current)
            documentSyncFrameRef.current = null
          }
          if (compositionEndRafRef.current !== null) {
            window.cancelAnimationFrame(compositionEndRafRef.current)
            compositionEndRafRef.current = null
          }
          isComposingRef.current = false
          pendingRenderAfterCompositionRef.current = false
          pendingUserInputRef.current = false
          imeSettleWindowRef.current = false
          flushDocumentSyncRef.current?.()
        },
        getScrollMetrics: () => {
          const root = editorRef.current
          return {
            scrollHeight: root?.scrollHeight ?? 0,
            clientHeight: root?.clientHeight ?? 0
          }
        },
        scrollToReference: (fileId: string) => {
          const root = editorRef.current
          if (!root) return false
          const target = root.querySelector(
            `[data-file-id="${CSS.escape(fileId)}"]`
          ) as HTMLElement | null
          if (!target) return false
          target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          return true
        }
      }),
      [document, files, onSelectionChange]
    )

    React.useLayoutEffect(() => {
      const root = editorRef.current
      if (!root) return

      if (isComposingRef.current) {
        pendingRenderAfterCompositionRef.current = true
        return
      }

      // T-269：`pendingUserInputRef` 的本意是「用户正在打字，DOM 是权威，
      // 别用 state 覆盖还没上屏的输入」。但它原来**无条件**早退，把
      // 「外部驱动的 state 变化」也一起挡了 —— 长文本粘贴折叠成粘贴块
      // （`replaceSelectionWithText` → `setDocumentNodes`）正是这一类：
      // state 已经换成 pasted 节点，DOM 还是旧的 `<br>`，渲染被挡 ⇒
      // 用户看到「Ctrl+V 毫无反应」，实测 chipCount 恒为 0。
      //
      // 判据用 `document` 的引用：外部驱动的 setState 一定换新数组
      // （`replaceEditorRange` / `deserializeEditorState` 都返回新数组），
      // 而用户打字时 state 是从 DOM 解析出来的，DOM 与 state 一致，
      // 下面 `isSameDocument` 会自己挡住重绘，不会覆盖输入。
      const documentChangedExternally = lastUserInputDocumentRef.current !== document
      if (pendingUserInputRef.current && !documentChangedExternally) {
        return
      }
      lastUserInputDocumentRef.current = document

      const currentDocument = parseDomToDocument(root)
      const highlightChanged = lastRenderedHighlightRef.current !== highlightedFileId
      const shouldRender = highlightChanged || !isSameDocument(currentDocument, document)

      if (!shouldRender) {
        imeSettleWindowRef.current = false
        return
      }

      if (
        imeSettleWindowRef.current &&
        isImeTailAheadOfState(root, currentDocument, document, files)
      ) {
        // 采纳 DOM：把末字符回写进 state。若本次还有 highlight 变化，回写引发的
        // 重渲染会再进一趟本 effect，那时 state 已与 DOM 一致，正常走 renderDocument。
        imeSettleWindowRef.current = false
        flushDocumentSyncRef.current?.()
        return
      }

      imeSettleWindowRef.current = false
      renderDocument(root, document, files, {
        ...handlersRef.current,
        highlightedFileId
      })
      lastRenderedHighlightRef.current = highlightedFileId
      syncLiveContent()

      if (!focusedRef.current) return
      const selection = selectionRef.current
      setSelectionOffsets(root, selection.start, selection.end)
    }, [compositionRenderVersion, document, files, highlightedFileId, syncLiveContent])

    const scheduleDocumentSync = React.useCallback(() => {
      if (documentSyncFrameRef.current !== null) return
      documentSyncFrameRef.current = window.requestAnimationFrame(() => {
        documentSyncFrameRef.current = null
        if (isComposingRef.current) {
          pendingRenderAfterCompositionRef.current = true
          return
        }
        syncSelection()
        flushDocumentSync()
        pendingUserInputRef.current = false
      })
    }, [flushDocumentSync, syncSelection])

    const handleInput = React.useCallback(
      (event: React.FormEvent<HTMLDivElement>) => {
        onUserEdit?.()
        const nativeEvent = event.nativeEvent as Event & {
          inputType?: string
          isComposing?: boolean
        }
        const isCompositionInput =
          nativeEvent.isComposing === true ||
          nativeEvent.inputType === 'insertCompositionText' ||
          nativeEvent.inputType === 'deleteCompositionText'
        pendingUserInputRef.current = true
        if (isCompositionInput) isComposingRef.current = true
        if (isHistoryInputType(nativeEvent.inputType)) {
          const undoRestoredUserSelection = lastMutationReplacedSelectionRef.current
          lastMutationReplacedSelectionRef.current = false
          if (
            !undoRestoredUserSelection &&
            selectionRef.current.start === selectionRef.current.end
          ) {
            collapseRestoredHistorySelection(event.currentTarget)
          }
        }
        syncLiveContent()
        if (isComposingRef.current) return
        scheduleDocumentSync()
      },
      [onUserEdit, scheduleDocumentSync, syncLiveContent]
    )

    const handleBeforeInput = React.useCallback((event: React.FormEvent<HTMLDivElement>) => {
      onUserEdit?.()
      const nativeEvent = event.nativeEvent as Event & {
        inputType?: string
        isComposing?: boolean
      }
      const isCompositionInput =
        nativeEvent.isComposing === true ||
        nativeEvent.inputType === 'insertCompositionText' ||
        nativeEvent.inputType === 'deleteCompositionText'
      pendingUserInputRef.current = true
      const wasComposing = isComposingRef.current
      if (isCompositionInput) isComposingRef.current = true
      // 撤销门控只认「用户真实留下的展开选区」。组合会话开始后的后续 beforeinput
      // 读到的是输入法下划线区间（恒非折叠），不是用户选区——若让它覆盖标记，
      // 撤销会被误判成「用户选中内容的还原」而跳过收起
      // （粘贴 1234 → IME 输入你好 → 撤销，「34」残留选中即此因）。
      // 组合的第一拍（wasComposing 尚为 false）例外：那时选区还是变更前的用户状态，
      // 「选中一段 → 输入替换 → 撤销还原整段选中」依赖这次记录。
      if (
        !isHistoryInputType(nativeEvent.inputType) &&
        (!isCompositionInput || !wasComposing)
      ) {
        lastMutationReplacedSelectionRef.current = selectionWasExpandedBeforeMutation(
          event.currentTarget
        )
      }
      syncLiveContent()
      if (!isComposingRef.current) scheduleDocumentSync()
    }, [onUserEdit, scheduleDocumentSync, syncLiveContent])

    const handleCompositionStartInternal = React.useCallback(
      (event: React.CompositionEvent<HTMLDivElement>) => {
        onUserEdit?.()
        isComposingRef.current = true
        imeSettleWindowRef.current = false
        if (documentSyncFrameRef.current !== null) {
          window.cancelAnimationFrame(documentSyncFrameRef.current)
          documentSyncFrameRef.current = null
        }
        pendingUserInputRef.current = true
        syncLiveContent()
        onCompositionStart?.(event)
      },
      [onCompositionStart, onUserEdit, syncLiveContent]
    )

    const handleCompositionUpdateInternal = React.useCallback(() => {
      onUserEdit?.()
      pendingRenderAfterCompositionRef.current = true
      syncLiveContent()
    }, [onUserEdit, syncLiveContent])

    const scheduleCompositionSettle = React.useCallback(() => {
      if (documentSyncFrameRef.current !== null) {
        window.cancelAnimationFrame(documentSyncFrameRef.current)
        documentSyncFrameRef.current = null
      }
      if (compositionEndRafRef.current !== null) {
        window.cancelAnimationFrame(compositionEndRafRef.current)
      }
      imeSettleWindowRef.current = true
      compositionEndRafRef.current = window.requestAnimationFrame(() => {
        syncLiveContent()
        flushDocumentSync()
        scheduleSelectionSync()
        // 挡板再留一帧。Windows 部分输入法在 compositionend 之后才把末字符写进
        // DOM，同帧解除挡板会让紧随其后的布局 effect 按落后的 state 重建 DOM。
        compositionEndRafRef.current = window.requestAnimationFrame(() => {
          compositionEndRafRef.current = null
          isComposingRef.current = false
          pendingUserInputRef.current = false
          if (pendingRenderAfterCompositionRef.current) {
            pendingRenderAfterCompositionRef.current = false
            bumpCompositionRenderVersion()
          }
        })
      })
    }, [flushDocumentSync, scheduleSelectionSync, syncLiveContent])

    const scheduleCompositionCommit = React.useCallback(
      (event: React.CompositionEvent<HTMLDivElement>) => {
        onUserEdit?.()
        pendingUserInputRef.current = true
        onCompositionEnd?.(event)
        scheduleCompositionSettle()
      },
      [onCompositionEnd, onUserEdit, scheduleCompositionSettle]
    )

    /**
     * T-269②：退格 / 删除删不掉 chip。
     *
     * ## 为什么不用 `onBeforeInput`
     *
     * chip 是 `contenteditable="false"` 的 `<span>`。Chromium 对它只做「把光标
     * 挪到它前面」，不删 —— 用户必须点 × 才能去掉，粘贴块也一样。
     *
     * 原打算在 `handleBeforeInput` 里拦 `deleteContentBackward`，实测**这条
     * 路走不通**：原生 `beforeinput` 事件确实派发了（探针抓得到），但 React 的
     * `onBeforeInput` 一次都没进 —— 该合成事件在 contenteditable 上注册得并不可靠。
     *
     * `onKeyDown` 是确定能收到的，所以在这里拦。拦下后要 `preventDefault`，
     * 否则原生退格还会再走一遍。
     */
    const handleKeyDownInternal = React.useCallback(
      (event: React.KeyboardEvent<HTMLDivElement>) => {
        const isBackspace = event.key === 'Backspace'
        const isDelete = event.key === 'Delete'
        if (
          (isBackspace || isDelete) &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.nativeEvent.isComposing
        ) {
          const inputType = isBackspace ? 'deleteContentBackward' : 'deleteContentForward'
          if (deleteAdjacentChip(event.currentTarget, inputType)) {
            event.preventDefault()
            syncLiveContent()
            scheduleDocumentSync()
            return
          }
        }
        onKeyDown?.(event)
      },
      [onKeyDown, scheduleDocumentSync, syncLiveContent]
    )

    const handleCompositionEndInternal = React.useCallback(
      (event: React.CompositionEvent<HTMLDivElement>) => {
        scheduleCompositionCommit(event)
      },
      [scheduleCompositionCommit]
    )

    React.useEffect(() => {
      const root = editorRef.current
      if (!root) return
      const handleCompositionCancel = (): void => {
        onUserEdit?.()
        scheduleCompositionSettle()
      }
      root.addEventListener('compositioncancel', handleCompositionCancel)
      return () => {
        root.removeEventListener('compositioncancel', handleCompositionCancel)
      }
    }, [onUserEdit, scheduleCompositionSettle])

    const plainText = React.useMemo(
      () => editorDocumentToPlainText(document, files),
      [document, files]
    )
    const hasContent = document.length > 0 && plainText.length > 0
    const showPlaceholder = !hasContent && !hasLiveContent && Boolean(placeholder)

    return (
      <div className={cn('relative flex min-h-0 min-w-0 flex-col overflow-hidden', className)}>
        {showPlaceholder && (
          <div className="composer-editor-placeholder pointer-events-none absolute inset-0 p-2 pb-12 pr-3 text-base md:text-sm">
            {placeholder}
          </div>
        )}
        {showSuggestion && suggestionText && plainText.length > 0 && (
          <div
            ref={suggestionOverlayRef}
            className="composer-editor-suggestion pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words p-2 pb-12 pr-3 text-base md:text-sm"
          >
            <span className="invisible">{plainText}</span>
            <span>{suggestionText}</span>
          </div>
        )}
        <div
          ref={editorRef}
          contentEditable={!disabled}
          suppressContentEditableWarning
          spellCheck={false}
          data-gramm="false"
          className="composer-editor-content block min-h-[60px] min-w-0 max-h-full flex-1 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words p-2 pb-12 pr-3 text-base outline-none md:text-sm"
          style={{ scrollbarGutter: 'stable' }}
          onBeforeInput={handleBeforeInput}
          onInput={handleInput}
          onKeyDown={handleKeyDownInternal}
          onPaste={onPaste}
          onFocus={() => {
            focusedRef.current = true
            onFocus?.()
            scheduleSelectionSync()
          }}
          onBlur={() => {
            focusedRef.current = false
            // 失焦时 compositionend 可能不触发（Windows 上点走会吞掉），挡板卡在
            // true 会让布局 effect 永久早退、编辑器不再反映任何 prop 变化。复位前
            // 若仍在结算窗口，先把 DOM 里已上屏的末字符收进 state，避免失焦丢字。
            if (imeSettleWindowRef.current) {
              imeSettleWindowRef.current = false
              flushDocumentSyncRef.current?.()
            }
            isComposingRef.current = false
            pendingUserInputRef.current = false
            onBlur?.()
          }}
          onClick={() => {
            scheduleSelectionSync()
          }}
          onKeyUp={() => {
            scheduleSelectionSync()
          }}
          onMouseDown={(event) => {
            if (event.button !== 2) return
            setSelectionFromPoint(event.currentTarget, event.clientX, event.clientY)
            scheduleSelectionSync()
          }}
          onDragOver={(event) => {
            if (disabled) return
            if (setSelectionFromPoint(event.currentTarget, event.clientX, event.clientY)) {
              syncSelection()
            }
          }}
          onDrop={(event) => {
            if (disabled) return
            if (setSelectionFromPoint(event.currentTarget, event.clientX, event.clientY)) {
              syncSelection()
            }
          }}
          onMouseUp={() => {
            scheduleSelectionSync()
          }}
          onContextMenu={(event) => {
            setSelectionFromPoint(event.currentTarget, event.clientX, event.clientY)
            scheduleSelectionSync()
          }}
          onScroll={(event) => {
            if (!suggestionOverlayRef.current) return
            suggestionOverlayRef.current.scrollTop = event.currentTarget.scrollTop
            suggestionOverlayRef.current.scrollLeft = event.currentTarget.scrollLeft
          }}
          onCompositionStart={handleCompositionStartInternal}
          onCompositionUpdate={handleCompositionUpdateInternal}
          onCompositionEnd={handleCompositionEndInternal}
          role="textbox"
          aria-multiline="true"
        />
      </div>
    )
  }
)
