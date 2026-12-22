/**
 * T-626-97..100：文档预览 → dsh Office 座位 owner 的最小映射。
 *
 * 本仓 `content` 是整份字符串，按上游 `DocumentContent` 的 text 形态包一层。
 * Office 文档族判据、Office 保底呈现的 entryKey 照抄上游
 * `ui-sidebar-documentpreview/src/client/office/{OfficeBody,fallback}.ts`。
 */

export interface DshDocumentTextPage {
  readonly offset: number
  readonly text: string
  readonly lines: number
}

export type DshDocumentContent = {
  readonly kind: 'text'
  readonly text: string
  readonly pages: readonly DshDocumentTextPage[]
  readonly eof: boolean
}

/** 上游 `OfficeBody.tsx` 的硬编码 entryKey（`.office.pdf` / `.office.spreadsheet` 共用）。 */
export const DSH_OFFICE_ENTRY_KEY = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/office'

export function dshDocumentContentOf(content: string): DshDocumentContent {
  return {
    kind: 'text',
    text: content,
    pages: [{ offset: 0, text: content, lines: content.length === 0 ? 0 : content.split('\n').length }],
    eof: true
  }
}

/** 上游 `OfficeBody`：`/\.(?:docx|xlsx|pptx)$/i` 才提供 native 位。 */
export function isOfficeDocumentPath(path: string): boolean {
  return /\.(?:docx|xlsx|pptx)$/i.test(path)
}

/** 上游 `office/fallback.ts`：`.xlsx?` 走表格保底，其余走 PDF 保底。 */
export function isOfficeSpreadsheetPath(path: string): boolean {
  return /\.xlsx?$/i.test(path)
}
