import * as React from 'react'
import type { SelectedFileItem } from '@renderer/lib/select-file-editor'
import type { SlashSuggestionItem } from './types'
import type { FileMenuRow } from './use-file-search'

interface UseComposerKeydownOptions {
  isOptimizingLocked: boolean
  fileMenuOpen: boolean
  slashMenuOpen: boolean
  /** T-398 刀 D：`@` 菜单真实可选行（文件 + 插件候选），上/下与回车全走这张表。 */
  fileMenuRows: FileMenuRow[]
  applyFileMenuRow: (row: FileMenuRow | undefined) => void
  selectedFileSearchIndex: number
  setSelectedFileSearchIndex: React.Dispatch<React.SetStateAction<number>>
  filteredSlashSuggestions: SlashSuggestionItem[]
  selectedSlashIndex: number
  setSelectedSlashIndex: React.Dispatch<React.SetStateAction<number>>
  activeFileMention: { start: number } | null
  editorRef: React.RefObject<{ focus: () => void; setSelectionOffsets: (start: number, end: number) => void } | null>
  setEditorSelection: (selection: { start: number; end: number }) => void
  applySlashSuggestion: (item: SlashSuggestionItem) => void
  /** T-398 判据 3：Esc 关菜单，不动文本。 */
  dismissSlashMenu: () => void
  acceptSuggestion: () => string | null
  applyEditorStateFromSerializedText: (text: string, files: SelectedFileItem[]) => void
  selectedFiles: SelectedFileItem[]
  focusInputAtEnd: () => void
  handleRecommendationSelectionChange: () => void
  handleSend: () => void
}

export function useComposerKeydown(opts: UseComposerKeydownOptions) {
  return React.useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>): void => {
      const {
        isOptimizingLocked,
        fileMenuOpen, slashMenuOpen,
        selectedFileSearchIndex, setSelectedFileSearchIndex,
        fileMenuRows, applyFileMenuRow,
        filteredSlashSuggestions, selectedSlashIndex, setSelectedSlashIndex,
        activeFileMention, editorRef, setEditorSelection,
        applySlashSuggestion, dismissSlashMenu,
        acceptSuggestion, applyEditorStateFromSerializedText,
        selectedFiles, focusInputAtEnd, handleRecommendationSelectionChange, handleSend
      } = opts

      // keyCode 229 marks the keydown that starts an IME composition
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || isOptimizingLocked) return

      if (fileMenuOpen) {
        if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowDown') {
          e.preventDefault()
          setSelectedFileSearchIndex((prev) =>
            fileMenuRows.length === 0 ? 0 : (prev + 1) % fileMenuRows.length
          )
          return
        }
        if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowUp') {
          e.preventDefault()
          setSelectedFileSearchIndex((prev) =>
            fileMenuRows.length === 0
              ? 0
              : (prev - 1 + fileMenuRows.length) % fileMenuRows.length
          )
          return
        }
        if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'Tab' || e.key === 'Enter')) {
          const selectedRow = fileMenuRows[selectedFileSearchIndex]
          if (selectedRow) {
            e.preventDefault()
            applyFileMenuRow(selectedRow)
            return
          }
        }
        if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'Escape') {
          e.preventDefault()
          const nextCursor = activeFileMention?.start ?? 0
          editorRef.current?.focus()
          editorRef.current?.setSelectionOffsets(nextCursor, nextCursor)
          setEditorSelection({ start: nextCursor, end: nextCursor })
          handleRecommendationSelectionChange()
          return
        }
      }

      if (slashMenuOpen) {
        if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowDown') {
          e.preventDefault()
          setSelectedSlashIndex((prev) =>
            filteredSlashSuggestions.length === 0 ? 0 : (prev + 1) % filteredSlashSuggestions.length
          )
          return
        }
        if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowUp') {
          e.preventDefault()
          setSelectedSlashIndex((prev) =>
            filteredSlashSuggestions.length === 0
              ? 0
              : (prev - 1 + filteredSlashSuggestions.length) % filteredSlashSuggestions.length
          )
          return
        }
        if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'Tab' || e.key === 'Enter')) {
          const selectedSuggestion = filteredSlashSuggestions[selectedSlashIndex]
          if (selectedSuggestion) {
            e.preventDefault()
            applySlashSuggestion(selectedSuggestion)
            return
          }
        }
        // Esc 只关菜单：`/` 留在文本里（与文件菜单的 Esc 不同 —— 那边要回退光标）
        if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'Escape') {
          e.preventDefault()
          dismissSlashMenu()
          return
        }
      }

      if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'Tab') {
        const acceptedSuggestion = acceptSuggestion()
        if (acceptedSuggestion) {
          e.preventDefault()
          applyEditorStateFromSerializedText(acceptedSuggestion, selectedFiles)
          requestAnimationFrame(() => {
            focusInputAtEnd()
            handleRecommendationSelectionChange()
          })
          return
        }
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        handleSend()
      }
    },
    // Re-build dependency array from all opts values that change
    [
      opts.isOptimizingLocked,
      opts.fileMenuOpen,
      opts.slashMenuOpen,
      opts.fileMenuRows,
      opts.applyFileMenuRow,
      opts.selectedFileSearchIndex,
      opts.filteredSlashSuggestions,
      opts.selectedSlashIndex,
      opts.activeFileMention,
      opts.applySlashSuggestion,
      opts.dismissSlashMenu,
      opts.acceptSuggestion,
      opts.applyEditorStateFromSerializedText,
      opts.selectedFiles,
      opts.focusInputAtEnd,
      opts.handleRecommendationSelectionChange,
      opts.handleSend
    ]
  )
}
