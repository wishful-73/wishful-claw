/**
 * 预览面板的内容区：diff / markdown / 加载中 / 注册表 viewer / 无可用视图 五个分支。
 *
 * S-250 从 `PreviewPanel.tsx` 搬出，JSX 与类名逐字平移，分支顺序不变。
 * 状态仍留在容器层，这里只收 props。
 */

import { Suspense, lazy, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import type { PreviewPanelTab } from '@renderer/stores/ui-store'
import type { FileDiffViewMode } from '@renderer/stores/settings-store-types'
import { viewerRegistry } from '@renderer/lib/preview/viewer-registry'
import {
  DSH_OFFICE_ENTRY_KEY,
  dshDocumentContentOf,
  isOfficeDocumentPath,
  isOfficeSpreadsheetPath
} from '@renderer/lib/preview/document-content'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import {
  createMarkdownComponents,
  MARKDOWN_REHYPE_PLUGINS,
  MARKDOWN_REMARK_PLUGINS
} from '@renderer/lib/preview/viewers/markdown-components'

const MonacoDiffEditor = lazy(() =>
  import('@renderer/components/editor/MonacoDiffEditor').then((m) => ({
    default: m.MonacoDiffEditor
  }))
)

export function PreviewContent({
  activeTab,
  isDiff,
  isMarkdown,
  fileLoading,
  content,
  diffModifiedValue,
  diffViewMode,
  fileVersion,
  onContentChange,
  onSave
}: {
  activeTab: PreviewPanelTab
  isDiff: boolean
  isMarkdown: boolean
  fileLoading: boolean
  content: string
  diffModifiedValue: string
  diffViewMode: FileDiffViewMode
  fileVersion: number
  onContentChange: (newContent: string) => void
  onSave: () => Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation('layout')
  const viewerDef = viewerRegistry.getByType(activeTab.viewerType)
  const ViewerComponent = viewerDef?.component
  // T-626-91：dsh 的 `sidebar.right.tab.document.unpreviewable`（不可预览空态贡献，list 座）。
  const unpreviewableEntries = useSlotEntries('sidebar.right.tab.document.unpreviewable')
  // T-626-94：dsh 的 `sidebar.right.tab.document`（文档正文渲染器，keyed 座）。
  // 按内置 viewer 的 `viewerType` 作 entryKey 派发；无匹配时回落内置 viewer。
  const documentBodyEntries = useSlotEntries('sidebar.right.tab.document')
  const hasDocumentBody = documentBodyEntries.some(
    (entry) => entry.key === activeTab.viewerType
  )
  // T-626-97..100：dsh 的 Office 文档预览族（原生渲染位 + 格式保底呈现）。
  const officeDocument = isOfficeDocumentPath(activeTab.filePath)
  const officeNativeEntries = useSlotEntries('sidebar.right.tab.document.office.native')
  const officeFallbackSlot = isOfficeSpreadsheetPath(activeTab.filePath)
    ? ('sidebar.right.tab.document.office.spreadsheet' as const)
    : ('sidebar.right.tab.document.office.pdf' as const)
  const hasOfficeFallback = useSlotEntries(officeFallbackSlot).some(
    (entry) => entry.key === DSH_OFFICE_ENTRY_KEY
  )
  const revisionKey = `${activeTab.filePath}:${fileVersion}`
  const [nativeUnavailableRevision, setNativeUnavailableRevision] = useState<string | null>(null)
  const nativeUnavailable = nativeUnavailableRevision === revisionKey
  const onNativeUnavailable = useCallback(() => {
    setNativeUnavailableRevision(revisionKey)
  }, [revisionKey])

  return (
    <div className="min-h-0 flex-1 overflow-hidden">
      {isDiff ? (
        <Suspense
          fallback={
            <div className="flex size-full items-center justify-center gap-2 text-sm text-muted-foreground">
              <RefreshCw className="size-4 animate-spin" />
              Loading preview...
            </div>
          }
        >
          <MonacoDiffEditor
            filePath={activeTab.filePath}
            original={activeTab.diffOriginal ?? ''}
            modified={diffModifiedValue}
            language={activeTab.diffLanguage}
            modifiedEditable={Boolean(activeTab.diffModifiedEditable)}
            renderSideBySide={diffViewMode !== 'inline'}
            isBinary={Boolean(activeTab.diffIsBinary)}
            onModifiedChange={onContentChange}
            onSave={onSave}
          />
        </Suspense>
      ) : isMarkdown ? (
        <div className="size-full overflow-y-auto p-6">
          <div className="prose prose-sm dark:prose-invert max-w-none">
            <ReactMarkdown
              remarkPlugins={MARKDOWN_REMARK_PLUGINS}
              rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
              components={createMarkdownComponents()}
            >
              {activeTab.markdownContent || ''}
            </ReactMarkdown>
          </div>
        </div>
      ) : fileLoading && !activeTab.modified ? (
        <div className="flex size-full items-center justify-center gap-2 text-sm text-muted-foreground">
          <RefreshCw className="size-4 animate-spin" />
          Loading preview...
        </div>
      ) : ViewerComponent ? (
        hasDocumentBody ? (
          <SlotOutlet
            name="sidebar.right.tab.document"
            entryKey={activeTab.viewerType}
            props={{
              content,
              filePath: activeTab.filePath,
              viewMode: activeTab.viewMode,
              onContentChange,
              onSave,
              sshConnectionId: activeTab.sshConnectionId,
              fileVersion
            }}
          />
        ) : officeDocument && officeNativeEntries.length > 0 && !nativeUnavailable ? (
          // T-626-97：Office 文档原生渲染位；报 onNativeUnavailable 后按 fileVersion 回落保底。
          <SlotOutlet
            name="sidebar.right.tab.document.office.native"
            props={{
              resourceAddress: activeTab.filePath,
              content: dshDocumentContentOf(content),
              onNativeUnavailable
            }}
          />
        ) : officeDocument && hasOfficeFallback ? (
          // T-626-99 / T-626-100：Office 文档保底呈现（keyed by Office entryKey，照抄上游）。
          <SlotOutlet
            name={officeFallbackSlot}
            entryKey={DSH_OFFICE_ENTRY_KEY}
            props={{
              content,
              filePath: activeTab.filePath,
              viewMode: activeTab.viewMode,
              onContentChange,
              onSave,
              sshConnectionId: activeTab.sshConnectionId,
              fileVersion
            }}
          />
        ) : (
          <Suspense
            fallback={
              <div className="flex size-full items-center justify-center gap-2 text-sm text-muted-foreground">
                <RefreshCw className="size-4 animate-spin" />
                Loading preview...
              </div>
            }
          >
            <ViewerComponent
              filePath={activeTab.filePath}
              content={content}
              viewMode={activeTab.viewMode}
              onContentChange={onContentChange}
              onSave={onSave}
              sshConnectionId={activeTab.sshConnectionId}
              initialLine={activeTab.targetLine}
              initialColumn={activeTab.targetColumn}
              initialPositionKey={activeTab.targetPositionKey}
              fileVersion={fileVersion}
            />
          </Suspense>
        )
      ) : activeTab.filePath.length > 0 && unpreviewableEntries.length > 0 ? (
        <SlotOutlet name="sidebar.right.tab.document.unpreviewable" />
      ) : (
        <div className="flex size-full items-center justify-center text-sm text-muted-foreground">
          {t('preview.noViewer')}
        </div>
      )}
    </div>
  )
}
