import * as React from 'react'
import { useState as useLocalState } from 'react'
import { getDroppedLocalPaths } from '@renderer/lib/drag-folder'
import { INTERNAL_FILE_DRAG_MIME } from './types'

interface UseDragDropOptions {
  addFilesToEditor: (filePaths: string[], selection?: { start: number; end: number }) => void
}

/** 壳侧拖放事件的 payload（`tauri/src/drag_drop.rs` 定义）。 */
interface ShellDragPayload {
  paths?: string[]
  x?: number
  y?: number
}

export function useDragDrop({ addFilesToEditor }: UseDragDropOptions) {
  const [dragging, setDragging] = useLocalState(false)

  /**
   * 落点判定用的容器。
   *
   * DOM 层拿不到「拖到了哪儿」——壳侧只给坐标，所以调用方必须把
   * 真正可接收文件的容器挂到这里，hook 用 `elementFromPoint` 反查。
   */
  const dropZoneRef = React.useRef<HTMLDivElement | null>(null)

  /**
   * `addFilesToEditor` 每次渲染都可能是新引用（它来自 `useComposerEditor`）。
   * 订阅不该跟着它重装 —— 重装期间（异步 listen）正好来个 drop 就丢了。
   * 用 ref 存最新的，订阅只装一次。
   */
  const addFilesRef = React.useRef(addFilesToEditor)
  addFilesRef.current = addFilesToEditor

  const getDraggedFilePaths = React.useCallback((dataTransfer: DataTransfer | null): string[] => {
    if (!dataTransfer) return []
    const payload = dataTransfer.getData(INTERNAL_FILE_DRAG_MIME)
    if (!payload) return []

    try {
      const parsed = JSON.parse(payload)
      if (!Array.isArray(parsed)) return []
      return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
    } catch {
      return []
    }
  }, [])

  // ─── 壳侧拖放（T-200）───
  //
  // wry 注册拖放处理器时会 `SetAllowExternalDrop(false)`（wry 0.57.1
  // `src/webview2/mod.rs:167`），页面层**收不到任何 DOM 拖放事件** ——
  // 下面那些 `handleDragOver` / `handleDropWrapped` 对「从资源管理器拖进来」
  // 永远不会触发。外部文件只能走壳推上来的 `fs:drag-*`。
  React.useEffect(() => {
    const api = window.api
    if (!api?.on) return

    // 壳给的是物理像素、原点是客户区左上角；DOM 用 CSS 像素。
    const toCssPoint = (payload: ShellDragPayload | null | undefined) => {
      const dpr = window.devicePixelRatio || 1
      const x = typeof payload?.x === 'number' ? payload.x / dpr : Number.NaN
      const y = typeof payload?.y === 'number' ? payload.y / dpr : Number.NaN
      return { x, y }
    }

    const isInsideDropZone = (x: number, y: number): boolean => {
      const zone = dropZoneRef.current
      if (!zone) return false
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false
      const hit = document.elementFromPoint(x, y)
      return Boolean(hit && zone.contains(hit))
    }

    const handleEnter = (payload: ShellDragPayload) => {
      const { x, y } = toCssPoint(payload)
      setDragging(isInsideDropZone(x, y))
    }

    const handleOver = (payload: ShellDragPayload) => {
      const { x, y } = toCssPoint(payload)
      // 节流由壳侧做（80 ms），这里直接跟随即可
      setDragging(isInsideDropZone(x, y))
    }

    const handleDrop = (payload: ShellDragPayload) => {
      const { x, y } = toCssPoint(payload)
      setDragging(false)
      // 落在别的区域不接管：文件拖到侧边栏/预览区不该插进编辑器
      if (!isInsideDropZone(x, y)) return

      const paths = Array.isArray(payload?.paths) ? payload.paths : []
      const uniquePaths = Array.from(
        new Set(paths.filter((p): p is string => typeof p === 'string' && p.length > 0))
      )
      if (uniquePaths.length > 0) {
        addFilesRef.current(uniquePaths)
      }
    }

    const handleLeave = () => setDragging(false)

    const disposers = [
      api.on<ShellDragPayload>('fs:drag-enter', handleEnter),
      api.on<ShellDragPayload>('fs:drag-over', handleOver),
      api.on<ShellDragPayload>('fs:drag-drop', handleDrop),
      api.on<null>('fs:drag-leave', handleLeave)
    ]

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* 退订失败不该带倒组件卸载 */
        }
      }
    }
  }, [setDragging])

  const handleDropFiles = React.useCallback(
    (dataTransfer: DataTransfer | null) => {
      if (!dataTransfer || dataTransfer.files.length === 0) return
      const paths = getDroppedLocalPaths(dataTransfer)
      const fallbackPaths = Array.from(dataTransfer.files)
        .map((f) => (f as File & { path?: string }).path)
        .filter((filePath): filePath is string => Boolean(filePath))
      const uniquePaths = Array.from(new Set([...paths, ...fallbackPaths]))

      if (uniquePaths.length > 0) {
        addFilesToEditor(uniquePaths)
      }
    },
    [addFilesToEditor]
  )

  const handleDragOver = React.useCallback(
    (e: React.DragEvent<HTMLDivElement>): void => {
      const transfer = e.dataTransfer
      const types = Array.from(transfer?.types ?? [])
      const canHandle = types.includes('Files') || types.includes(INTERNAL_FILE_DRAG_MIME)
      if (!canHandle) return
      e.preventDefault()
      if (transfer) {
        transfer.dropEffect = 'copy'
      }
      setDragging(true)
    },
    [setDragging]
  )

  const handleDragLeave = React.useCallback(
    (e: React.DragEvent<HTMLDivElement>): void => {
      const nextTarget = e.relatedTarget as Node | null
      if (nextTarget && e.currentTarget.contains(nextTarget)) return
      setDragging(false)
    },
    [setDragging]
  )

  const handleDropWrapped = React.useCallback(
    (e: React.DragEvent<HTMLDivElement>): void => {
      const draggedPaths = getDraggedFilePaths(e.dataTransfer)
      const hasNativeFiles = (e.dataTransfer?.files?.length ?? 0) > 0
      if (draggedPaths.length === 0 && !hasNativeFiles) return
      e.preventDefault()
      setDragging(false)
      if (draggedPaths.length > 0) {
        addFilesToEditor(draggedPaths)
        return
      }
      handleDropFiles(e.dataTransfer ?? null)
    },
    [addFilesToEditor, getDraggedFilePaths, handleDropFiles, setDragging]
  )

  return {
    dragging,
    dropZoneRef,
    handleDragOver,
    handleDragLeave,
    handleDropWrapped
  }
}
