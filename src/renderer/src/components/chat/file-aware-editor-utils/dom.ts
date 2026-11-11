import type { EditorDocumentNode, SelectedFileItem } from '@renderer/lib/select-file-editor'
import { appendTextContent, buildFileChip, buildPastedChip, buildPluginChip } from './chips'
import type { FileAwareEditorProps } from './types'

/**
 * Verbatim text of collapsed pastes, keyed by node id.
 *
 * Kept out of the DOM on purpose: a long paste can be hundreds of kilobytes and
 * does not belong in an attribute. `renderDocument` refills it, and both
 * `parseDomToDocument` and `collectTextContent` read it back so the DOM and the
 * document state agree on what a chip contributes to the plain text.
 *
 * Deliberately append-only: several editors can be mounted at once and share
 * this module, so clearing it on render would silently drop another editor's
 * chips. Ids are nanoid-unique, so stale entries are only a little memory.
 */
const pastedBlockTextById = new Map<string, string>()

export function pastedTextOf(element: HTMLElement): string | undefined {
  const nodeId = element.dataset.nodeId
  return nodeId ? pastedBlockTextById.get(nodeId) : undefined
}

export function renderDocument(
  root: HTMLDivElement,
  documentNodes: EditorDocumentNode[],
  files: SelectedFileItem[],
  props: Pick<
    FileAwareEditorProps,
    | 'onReferencePreview'
    | 'onReferenceLocate'
    | 'onReferenceDelete'
    | 'onPastedBlockExpand'
    | 'highlightedFileId'
  >
): void {
  root.replaceChildren()

  for (const node of documentNodes) {
    if (node.type === 'text') {
      appendTextContent(root, node.text)
      continue
    }

    if (node.type === 'file') {
      const file = files.find((item) => item.id === node.fileId)
      root.append(
        buildFileChip(node, file, props, props.highlightedFileId),
        document.createTextNode('')
      )
      continue
    }

    if (node.type === 'pasted') {
      pastedBlockTextById.set(node.id, node.text)
      root.append(buildPastedChip(node, props), document.createTextNode(''))
      continue
    }

    root.append(buildPluginChip(node, props), document.createTextNode(''))
  }

  if (documentNodes.length === 0) {
    root.append(document.createElement('br'))
  }
}

/**
 * T-269②：光标紧贴 chip 时按退格 / 删除，把那个 chip 摘掉。
 *
 * ## 为什么原生不做
 *
 * chip 是 `contenteditable="false"` 的 `<span>`。Chromium 对不可编辑节点
 * 的原生退格只把光标挪到它前面，不删 —— 用户必须点 × 才能去掉。文件引用、
 * 粘贴块、插件引用三种 chip 全中招。
 *
 * ## 判据
 *
 * 只在**折叠光标**下接管；有选区时让原生逻辑走，否则「选中一段文字按退格」
 * 也会被吃掉。命中时返回 `true`，调用方 `preventDefault` 并同步 state。
 *
 * 删除动作交给 DOM（`remove()`）而不是直接改 state：`parseDomToDocument`
 * 会把结果回读成文档，chip 的 verbatim 文本随 `pastedBlockTextById` 一起
 * 自然失效，不必在这里重复一遍节点类型的分支。
 */
export function deleteAdjacentChip(root: HTMLElement, inputType: string): boolean {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return false

  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer)) return false

  const CHIP_SELECTOR = '[data-file-ref="true"], [data-plugin-ref="true"], [data-pasted-ref="true"]'

  // 节点内（退化到不可编辑元素的边界）：容器本身就是 chip。
  const asElement = (node: Node): Element | null =>
    node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  const containerChip = asElement(range.startContainer)?.closest(CHIP_SELECTOR)
  if (containerChip && root.contains(containerChip)) {
    containerChip.remove()
    return true
  }

  // 兄弟节点边界：找光标前一个 / 后一个非空节点，是不是 chip。
  const parent = range.startContainer
  const offset = range.startOffset

  const pick = (index: number): Node | null => {
    const children = Array.from(parent.childNodes)
    for (let i = index; i >= 0 && i < children.length; i += inputType === 'deleteContentBackward' ? -1 : 1) {
      const node = children[i]
      if (node.nodeType === Node.TEXT_NODE && !(node.textContent ?? '').length) continue
      return node
    }
    return null
  }

  const backwards = inputType === 'deleteContentBackward'
  const candidate = pick(backwards ? offset - 1 : offset)
  if (!candidate) return false

  const candidateElement =
    candidate.nodeType === Node.ELEMENT_NODE ? (candidate as Element) : candidate.parentElement
  const chip = candidateElement?.closest(CHIP_SELECTOR)
  if (!chip || !root.contains(chip)) return false

  chip.remove()
  return true
}

export function collectTextContent(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent || ''
  }

  if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
    return Array.from(node.childNodes).map(collectTextContent).join('')
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return ''
  }

  const element = node as HTMLElement
  if (element.matches('[data-file-ref="true"]')) {
    return element.dataset.fallbackText || ''
  }

  if (element.matches('[data-plugin-ref="true"]')) {
    return element.dataset.fallbackText || ''
  }

  if (element.matches('[data-pasted-ref="true"]')) {
    return pastedTextOf(element) ?? element.dataset.fallbackText ?? ''
  }

  if (element.tagName === 'BR') {
    return '\n'
  }

  return Array.from(element.childNodes).map(collectTextContent).join('')
}

export function isSameDocument(left: EditorDocumentNode[], right: EditorDocumentNode[]): boolean {
  if (left.length !== right.length) return false

  for (let index = 0; index < left.length; index += 1) {
    const leftNode = left[index]
    const rightNode = right[index]
    if (leftNode?.type !== rightNode?.type) return false

    if (leftNode?.type === 'text' && rightNode?.type === 'text') {
      if (leftNode.text !== rightNode.text) return false
      continue
    }

    if (leftNode?.type === 'file' && rightNode?.type === 'file') {
      if (
        leftNode.id !== rightNode.id ||
        leftNode.fileId !== rightNode.fileId ||
        leftNode.fallbackText !== rightNode.fallbackText
      ) {
        return false
      }
    }

    if (leftNode?.type === 'plugin' && rightNode?.type === 'plugin') {
      if (
        leftNode.id !== rightNode.id ||
        leftNode.pluginId !== rightNode.pluginId ||
        leftNode.label !== rightNode.label ||
        leftNode.prompt !== rightNode.prompt
      ) {
        return false
      }
    }

    if (leftNode?.type === 'pasted' && rightNode?.type === 'pasted') {
      if (
        leftNode.id !== rightNode.id ||
        leftNode.label !== rightNode.label ||
        leftNode.text !== rightNode.text
      ) {
        return false
      }
    }
  }

  return true
}

export function parseDomToDocument(root: HTMLDivElement): EditorDocumentNode[] {
  if (
    root.childNodes.length === 1 &&
    root.firstChild?.nodeType === Node.ELEMENT_NODE &&
    (root.firstChild as Element).tagName === 'BR'
  ) {
    return []
  }

  const nextDocument: EditorDocumentNode[] = []

  const appendText = (text: string): void => {
    if (!text) return
    const last = nextDocument[nextDocument.length - 1]
    if (last?.type === 'text') {
      last.text += text
      return
    }
    nextDocument.push({ type: 'text', id: crypto.randomUUID(), text })
  }

  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      appendText(node.textContent || '')
      return
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return

    const element = node as HTMLElement
    if (element.matches('[data-file-ref="true"]')) {
      const fileId = element.dataset.fileId
      const nodeId = element.dataset.nodeId
      const fallbackText = element.dataset.fallbackText || ''
      if (fileId && nodeId) {
        nextDocument.push({
          type: 'file',
          id: nodeId,
          fileId,
          fallbackText
        })
      }
      return
    }

    if (element.matches('[data-plugin-ref="true"]')) {
      const nodeId = element.dataset.nodeId
      const pluginId = element.dataset.pluginId
      const label = element.dataset.label || pluginId || ''
      const prompt = element.dataset.prompt || ''
      if (nodeId && pluginId && prompt) {
        nextDocument.push({
          type: 'plugin',
          id: nodeId,
          pluginId,
          label,
          prompt
        })
      }
      return
    }

    if (element.matches('[data-pasted-ref="true"]')) {
      const nodeId = element.dataset.nodeId
      const label = element.dataset.label || ''
      const text = pastedTextOf(element)
      // Without the verbatim text the chip would deserialize into nothing and
      // silently vanish, so keep it only when the payload is actually known.
      if (nodeId && text != null) {
        nextDocument.push({ type: 'pasted', id: nodeId, label, text })
      }
      return
    }

    if (element.tagName === 'BR') {
      appendText('\n')
      return
    }

    Array.from(element.childNodes).forEach(visit)
    if (element !== root && /^(DIV|P|LI)$/.test(element.tagName)) {
      appendText('\n')
    }
  }

  Array.from(root.childNodes).forEach(visit)

  return nextDocument.filter((node) => node.type !== 'text' || node.text.length > 0)
}
