import * as React from 'react'
import type { FileAwareEditorHandle } from '../file-aware-editor-utils'
import type { SelectedFileItem } from '@renderer/lib/select-file-editor'
import { buildPastedBlockLabel, createPastedBlockTag } from '@renderer/lib/select-file-tags'
import { writeLog } from '@renderer/lib/error-logger'

type EditorSelection = { start: number; end: number }

/**
 * A paste longer than either bound collapses into a chip instead of expanding
 * inline. Either bound alone is enough — 2000 short lines or 20 very long ones
 * both wreck the composer.
 */
const PASTE_COLLAPSE_CHAR_THRESHOLD = 2000
const PASTE_COLLAPSE_LINE_THRESHOLD = 20

function shouldCollapsePaste(text: string): boolean {
  if (text.length > PASTE_COLLAPSE_CHAR_THRESHOLD) return true
  let lines = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1
      if (lines > PASTE_COLLAPSE_LINE_THRESHOLD) return true
    }
  }
  return false
}

const clipboardTextToHtml = (text: string): string =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>')

/**
 * Flattens an HTML clipboard flavour into plain text.
 *
 * `textContent` alone concatenates adjacent blocks with no separator — a copied
 * `<ul><li>a</li><li>b</li></ul>` would collapse to `ab` — so block boundaries are turned
 * into newlines first, then runs of blank lines are squeezed back down.
 */
function htmlToPlainText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const body = doc.body
  if (!body) return ''
  for (const br of Array.from(body.querySelectorAll('br'))) {
    br.replaceWith('\n')
  }
  for (const block of Array.from(
    body.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, pre, blockquote')
  )) {
    block.append('\n')
  }
  return (body.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Picks the paste payload off the clipboard.
 *
 * Plain text is preferred. When the source offered only HTML the HTML is flattened instead —
 * that is the case that used to look like "Ctrl+V does nothing", because `handlePaste` bailed
 * out before `preventDefault` and left the default insertion to be swallowed by the
 * controlled editor. The clipboard-enhancer path never hit it, since it writes plain text
 * back via `clipboard.writeText`.
 *
 * `htmlToText` is injectable purely so this stays unit-testable: node has no `DOMParser`.
 */
export function composePastedText(
  plain: string | null | undefined,
  html: string | null | undefined,
  htmlToText: (html: string) => string = htmlToPlainText
): string {
  if (plain) return plain
  if (!html) return ''
  return htmlToText(html)
}

interface UseComposerInteractionsOptions {
  selectedFilesRef: React.MutableRefObject<SelectedFileItem[]>
  editorRef: React.MutableRefObject<FileAwareEditorHandle | null>
  editorSelection: EditorSelection
  setEditorSelection: React.Dispatch<React.SetStateAction<EditorSelection>>
  setHighlightedFileId: (fileId: string | null) => void
  openFilePreview: (path: string) => void
  replaceSelectionWithText: (text: string, selection: EditorSelection) => void
  getPastedImageFiles: (items: DataTransfer) => File[]
  addImages: (files: File[]) => void | Promise<void>
  handleRecommendationSelectionChange: () => void
}

export function useComposerInteractions({
  selectedFilesRef,
  editorRef,
  editorSelection,
  setEditorSelection,
  setHighlightedFileId,
  openFilePreview,
  replaceSelectionWithText,
  getPastedImageFiles,
  addImages,
  handleRecommendationSelectionChange
}: UseComposerInteractionsOptions) {
  const handlePreviewFile = React.useCallback((fileId: string): void => {
    const file = selectedFilesRef.current.find((item) => item.id === fileId)
    if (file) openFilePreview(file.previewPath)
  }, [openFilePreview, selectedFilesRef])

  const handleLocateFileReference = React.useCallback((fileId: string): void => {
    setHighlightedFileId(fileId)
    editorRef.current?.scrollToReference(fileId)
    editorRef.current?.focus()
  }, [editorRef, setHighlightedFileId])

  /**
   * T-562：粘贴落地校验 —— 只在「没落地」时才动。
   *
   * `execCommand('insertHTML')` 返回 true 只代表命令被受理，不代表节点活到了下一帧：
   * 这个编辑器是受控的，同一帧里布局 effect 会按 state 重绘（`replaceChildren`），
   * 把刚插进去的节点整体抹掉。用户侧看到的就是「第一次 Ctrl+V 毫无反应，
   * 必须再按一次」—— 第二次之所以成功，是因为那时 DOM 与 state 已经对齐。
   *
   * 所以在一帧之后回读 DOM：内容在，什么都不做，也不写日志；内容不在，
   * 落一条 warn 留证据，并立刻改走受控替换把这段补上，用户不必再按一次。
   *
   * 判据取粘贴文本的头部片段而不是长度 —— 长度相等不代表内容对，头部命中则基本可以
   * 认定插入生效。片段不足 4 个字符时放弃校验：短文本（比如单个字母）与已有内容
   * 撞车的概率高于收益，误判成「已落地」的后果也就是维持现状。
   */
  const verifyPasteLanded = React.useCallback(
    (plainText: string): void => {
      const needle = plainText.trim().slice(0, 12)
      if (needle.length < 4) return
      window.requestAnimationFrame(() => {
        const editor = editorRef.current
        if (!editor) return
        const snapshot = editor.getDocumentSnapshot()
        if (JSON.stringify(snapshot).includes(needle)) return
        const selection = editor.getSelectionOffsets()
        void writeLog('warn', '[paste] Ctrl+V 插入未落地，已用受控替换补写', undefined, {
          plainLength: plainText.length,
          needle,
          selection,
          snapshotLen: snapshot.length
        })
        replaceSelectionWithText(plainText, selection)
      })
    },
    [editorRef, replaceSelectionWithText]
  )

  const handlePaste = React.useCallback((event: React.ClipboardEvent<HTMLDivElement>): void => {
    const imageFiles = getPastedImageFiles(event.clipboardData)
    if (imageFiles.length > 0) {
      event.preventDefault()
      void addImages(imageFiles)
      return
    }

    // Plain text is the common case. An HTML-only clipboard (a manual Ctrl+V from a rich
    // source) used to fall straight into `return` *without* preventDefault, leaving the
    // browser's default insertion to be swallowed by this controlled editor — which is
    // exactly what "Ctrl+V does nothing" looked like. The clipboard-enhancer path never hit
    // it, because it writes plain text back via `clipboard.writeText` (S-100).
    const plainText = composePastedText(
      event.clipboardData.getData('text/plain'),
      event.clipboardData.getData('text/html')
    )
    if (!plainText) return

    event.preventDefault()

    // T-269：先把 DOM 里还没同步进 state 的输入收进来，再走 state 替换。
    //
    // 「打字 → 立刻粘贴」时 `handleInput` 排的那一拍 rAF 还没跑，state 落后于
    // DOM；此时 `replaceSelectionWithText` 基于落后一拍的 document 做区间替换，
    // 刚打的字会被整段替换掉。会话中途组件重建后 `documentSyncFrameRef` 卡在
    // 非空值（见 FileAwareEditor 的 cleanup），这一幕还会永久化。
    editorRef.current?.flushPendingInput()
    editorRef.current?.focus()

    // Long paste: collapse into a chip. Goes through the normal controlled
    // replacement path (the tag deserializes into a pasted node), because
    // insertHTML would bypass the document state entirely.
    if (shouldCollapsePaste(plainText)) {
      const selection = editorRef.current?.getSelectionOffsets() ?? editorSelection
      replaceSelectionWithText(
        createPastedBlockTag({
          label: buildPastedBlockLabel(plainText),
          text: plainText
        }),
        selection
      )
      return
    }

    try {
      // 不用 insertText：它把换行交给 Blink 拆成 <div> 块，解析器只补块后换行会吞掉换行，
      // 且选区未变更的连续 insertText 会被并入同一撤销组。
      const inserted = document.execCommand('insertHTML', false, clipboardTextToHtml(plainText))
      if (inserted) {
        verifyPasteLanded(plainText)
        return
      }
    } catch {
      // Fall through to the controlled editor replacement path.
    }
    const selection = editorRef.current?.getSelectionOffsets() ?? editorSelection
    replaceSelectionWithText(plainText, selection)
  }, [addImages, editorRef, editorSelection, getPastedImageFiles, replaceSelectionWithText, verifyPasteLanded])

  const handleEditorSelectionChange = React.useCallback((selection: EditorSelection): void => {
    setEditorSelection((current) => current.start === selection.start && current.end === selection.end ? current : selection)
    handleRecommendationSelectionChange()
  }, [handleRecommendationSelectionChange, setEditorSelection])

  return { handlePreviewFile, handleLocateFileReference, handlePaste, handleEditorSelectionChange }
}
