import * as React from 'react'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { getSelectFileMentionQuery, createSelectFileToken } from '@renderer/lib/select-file-tags'
import { ensureSelectedFile, type SelectedFileItem } from '@renderer/lib/select-file-editor'
import type { FileSearchItem } from './types'
import { useDshTriggerCandidates } from './use-dsh-trigger-candidates'
import type { DshTriggerCandidateRow } from '@renderer/lib/plugins/dsh-trigger-candidates'

/** `@` 菜单的一行：宿主的文件行，或插件补全源给的候选行（T-398 刀 D）。 */
export type FileMenuRow =
  | { kind: 'file'; path: string; name: string }
  | { kind: 'trigger'; row: DshTriggerCandidateRow }

/** 插件候选最多占多少行 —— 文件是主用途，插件不能把它顶出可视区。 */
const MAX_AT_PLUGIN_ROWS = 8

interface UseFileSearchOptions {
  text: string
  editorSelection: { start: number; end: number }
  projectScoped: boolean
  workingFolder?: string
  selectedFilesRef: React.RefObject<SelectedFileItem[]>
  replaceSelectionWithText: (
    replacement: string,
    selection?: { start: number; end: number },
    cursorOffset?: number,
    nextSelectedFiles?: SelectedFileItem[]
  ) => void
  setSelectedSkill: (name: string | null) => void
  fileListRef: React.RefObject<HTMLDivElement | null>
}

export function useFileSearch(opts: UseFileSearchOptions) {
  const [fileSearchResults, setFileSearchResults] = React.useState<FileSearchItem[]>([])
  const [fileSearchLoading, setFileSearchLoading] = React.useState(false)
  const [selectedFileSearchIndex, setSelectedFileSearchIndex] = React.useState(0)

  const activeFileMention = React.useMemo(() => {
    if (opts.editorSelection.start === opts.editorSelection.end) {
      const selectionMention = getSelectFileMentionQuery(opts.text, opts.editorSelection.end)
      if (selectionMention) return selectionMention
    }
    return getSelectFileMentionQuery(opts.text, opts.text.length)
  }, [opts.editorSelection.end, opts.editorSelection.start, opts.text])

  const fileQuery = activeFileMention?.query.trim() ?? ''

  /**
   * T-398 刀 D：`@` 下的插件补全源。
   *
   * 与文件行同一张菜单、同一套上下键 —— 所以这边的 query 跟文件名搜索用的同一个值。
   * 插件源存在时，就算没开项目也能弹（插件给的是词，不依赖工程目录）。
   */
  const atCandidates = useDshTriggerCandidates('@', activeFileMention ? fileQuery : null, 'inline')
  const atPluginRows = React.useMemo<DshTriggerCandidateRow[]>(() => {
    if (!atCandidates.hasSources) return []
    return atCandidates.groups.flatMap((group) => group.rows).slice(0, MAX_AT_PLUGIN_ROWS)
  }, [atCandidates.groups, atCandidates.hasSources])

  const fileMenuOpen =
    Boolean(activeFileMention) && (opts.projectScoped || atPluginRows.length > 0)

  /** 菜单里真正可选的行：文件在前，插件候选在后，索引就是这一张表的索引。 */
  const fileMenuRows = React.useMemo<FileMenuRow[]>(() => {
    const files: FileMenuRow[] = opts.projectScoped
      ? fileSearchResults.map((file) => ({ kind: 'file', path: file.path, name: file.name }))
      : []
    const triggers: FileMenuRow[] = atPluginRows.map((row) => ({ kind: 'trigger', row }))
    return [...files, ...triggers]
  }, [atPluginRows, fileSearchResults, opts.projectScoped])

  React.useEffect(() => {
    setSelectedFileSearchIndex(0)
  }, [fileQuery])

  React.useEffect(() => {
    if (!fileMenuOpen) return
    const items = opts.fileListRef.current?.querySelectorAll('button')
    items?.[selectedFileSearchIndex]?.scrollIntoView({ block: 'nearest' })
  }, [selectedFileSearchIndex, fileMenuOpen])
  React.useEffect(() => {
    if (!fileMenuOpen || !opts.workingFolder) {
      setFileSearchResults([])
      setFileSearchLoading(false)
      return
    }

    let cancelled = false
    setFileSearchLoading(true)

    const timer = window.setTimeout(() => {
      void ipcClient
        .invoke('fs:search-files', {
          path: opts.workingFolder,
          query: fileQuery,
          limit: 20
        })
        .then((result) => {
          if (cancelled) return
          setFileSearchResults(Array.isArray(result) ? (result as FileSearchItem[]) : [])
        })
        .finally(() => { if (!cancelled) setFileSearchLoading(false) })
    }, 120)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [fileMenuOpen, fileQuery, opts.workingFolder])

  const insertSelectedFile = React.useCallback(
    (filePath: string) => {
      opts.setSelectedSkill(null)

      const { files: nextFiles, file } = ensureSelectedFile(
        opts.selectedFilesRef.current,
        filePath,
        opts.workingFolder
      )
      if (!file) return

      const mention = activeFileMention ?? {
        start: opts.editorSelection.start,
        end: opts.editorSelection.end
      }
      const suffix =
        opts.text.slice(mention.end).startsWith(' ') ||
        opts.text.slice(mention.end).startsWith('\n') ||
        mention.end >= opts.text.length
          ? ''
          : ' '

      opts.replaceSelectionWithText(
        `${createSelectFileToken(file.sendPath)}${suffix}`,
        mention,
        0,
        nextFiles
      )
    },
    [activeFileMention, opts]
  )

  /**
   * 选中 `@` 菜单的一行：文件行走原来的引用插入，插件行走插件的 `onPick`。
   *
   * 插件那条返回空串（开关型）时不能把 `@query` 留在地上 —— 与 `/` 同一口径：空 = 只清掉触发器。
   */
  const applyFileMenuRow = React.useCallback(
    (row: FileMenuRow | undefined) => {
      if (!row) return
      if (row.kind === 'file') {
        insertSelectedFile(row.path)
        return
      }

      const mention = activeFileMention ?? {
        start: opts.editorSelection.start,
        end: opts.editorSelection.end
      }
      opts.setSelectedSkill(null)
      void atCandidates.pick(row.row).then((inserted) => {
        opts.replaceSelectionWithText(inserted, mention, 0)
      })
    },
    [activeFileMention, atCandidates, insertSelectedFile, opts]
  )

  return {
    fileSearchResults, fileSearchLoading, fileSearchResults_setResults: setFileSearchResults,
    selectedFileSearchIndex, setSelectedFileSearchIndex,
    activeFileMention, fileQuery, fileMenuOpen,
    insertSelectedFile,
    /** T-398 刀 D：文件行 + 插件候选行的统一列表，`selectedFileSearchIndex` 就是它的下标。 */
    fileMenuRows,
    applyFileMenuRow,
    /** 这次没收回来（超时）的 `@` 源名。 */
    atTriggerTimedOut: atCandidates.timedOut
  }
}
