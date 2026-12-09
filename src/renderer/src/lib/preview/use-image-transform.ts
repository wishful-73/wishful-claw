/*
 * T-592 / B-XXX：图片预览的变换状态（缩放 / 旋转 / 平移）。
 *
 * 为什么抽成 hook 而不是写在 `ImageViewer` 里：聊天窗浮层在没有盘上路径时
 * （`data:` / `blob:` / `http:`）拿不到 `ImageViewer`，但验收要求「四个入口能力一致」——
 * 缩放、旋转、复位在两个载体上必须是同一套行为。把它们收进一处，行为才可能一致。
 *
 * 一条关键规则：**初始 scale 交给 `fitScale` 算，不写死 1**。
 * 写死 1 的旧实现下，`<img>` 以原始像素尺寸渲染（4000px 的截图就是 4000px），
 * 容器 `overflow-hidden` 一裁，用户看到的就是残缺的一角。
 */

import * as React from 'react'
import { fitScale, type Size } from './image-fit'

export const MIN_SCALE = 0.25
export const MAX_SCALE = 5

function clampScale(scale: number): number {
  return Math.min(Math.max(scale, MIN_SCALE), MAX_SCALE)
}

export interface ImageTransform {
  scale: number
  rotation: number
  offset: { x: number; y: number }
  isPanning: boolean
  /** 容器尺寸已量到、图已加载完 —— 此时 scale 才是可信的 */
  isReady: boolean
  imageRef: React.RefObject<HTMLImageElement | null>
  containerRef: React.RefObject<HTMLDivElement | null>
  /** 挂容器用的 ref 回调：负责量尺寸 + 订阅 ResizeObserver（宿主子组件比本 hook 晚挂 ref） */
  attachContainer: (node: HTMLDivElement | null) => void
  zoomIn(): void
  zoomOut(): void
  rotate(): void
  reset(): void
  handleWheel(event: React.WheelEvent<HTMLDivElement>): void
  handleMouseDown(event: React.MouseEvent<HTMLDivElement>): void
  /** 图加载完。可显式传尺寸 —— 子组件在缓存图（无 load 事件）情况下直接报数，不依赖 ref 时序 */
  handleImageLoad(width?: number, height?: number): void
  handleImageError(): void
}

/**
 * @param resetKey 换图信号（objectURL / src）。变了就把缩放、旋转、平移、手动标记全归零。
 */
export function useImageTransform(resetKey: string | null): ImageTransform {
  const [scale, setScale] = React.useState(1)
  const [rotation, setRotation] = React.useState(0)
  const [offset, setOffset] = React.useState({ x: 0, y: 0 })
  const [isPanning, setIsPanning] = React.useState(false)
  const [natural, setNatural] = React.useState<Size | null>(null)
  const [box, setBox] = React.useState<Size | null>(null)
  // 用户自己缩放过之后，容器再怎么变都不许把他的视图顶掉 —— 那是「我放的，你别动」。
  const [manual, setManual] = React.useState(false)
  const imageRef = React.useRef<HTMLImageElement | null>(null)
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const panStartRef = React.useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(
    null
  )

  // 容器尺寸：窗口缩放、侧栏开合、弹窗进出都要跟；ResizeObserver 一次挂上就一直准。
  //
  // 这里不再直接读 `containerRef.current`：宿主是**子组件**，它的 ref 在父组件 effect
  // 之后才挂上，父组件读到的永远是 null（这就是「测量一次没打印」那个坑）。改为提供
  // `attachContainer`，由 `ImageSurface` 在 ref 回调里把节点送进来。
  const observerRef = React.useRef<ResizeObserver | null>(null)

  const attachContainer = React.useCallback((node: HTMLDivElement | null): void => {
    containerRef.current = node
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!node) return

    const measure = (): void => {
      const width = node.clientWidth
      const height = node.clientHeight
      if (width > 0 && height > 0) setBox({ width, height })
    }
    measure()

    const observer = new ResizeObserver(measure)
    observer.observe(node)
    observerRef.current = observer
  }, [])

  React.useEffect(() => () => observerRef.current?.disconnect(), [])

  // 换图 = 一切归零 + 补取缓存图尺寸。**两件事必须在同一个 layoutEffect 里做完**。
  //
  // 为什么不能拆成「useEffect reset + useLayoutEffect 补尺寸」：React 挂载时所有 layoutEffect
  // 都先于所有 passive 的 useEffect 执行，于是 layoutEffect 刚把 `natural` 补上，紧接着的
  // useEffect 就把它 `setNatural(null)` 清掉 —— 结果是 `isReady` 永远 false、图 `visibility:hidden`、
  // scale 卡 100%。这个坑当場踩了一次，记在这里。
  //
  // 为什么必须补尺寸：`<img>` 的 src 已在缓存里时，节点插进 DOM 就是 `complete === true`，
  // `load` 不会再发生 —— `onLoad` 永远不触发，`natural` 一直 null，`fitScale` 不跑，scale 停在 1。
  // 后果就是「点开还是被裁」：同一张图先当缩略图看过，再点开必然命中。
  //
  // 为什么用 layoutEffect 而不是 ref 回调：ref 回调只在 commit 那一刻跑一次，那时图还没开始
  // 加载，`complete` 还是 false，等真正加载完也没人再叫它。
  React.useLayoutEffect(() => {
    setManual(false)
    setScale(1)
    setRotation(0)
    setOffset({ x: 0, y: 0 })
    setIsPanning(false)
    panStartRef.current = null

    const image = imageRef.current
    if (image && image.complete && image.naturalWidth > 0) {
      setNatural({ width: image.naturalWidth, height: image.naturalHeight })
    } else {
      setNatural(null)
    }
  }, [resetKey])

  // 没被手动改过时，尺寸/角度一变就重新 fit。手动改过就原地不动。
  React.useEffect(() => {
    if (manual || !natural || !box) return
    setScale(fitScale(natural, box, rotation))
  }, [manual, natural, box, rotation])

  React.useEffect(() => {
    if (!isPanning) return

    const handleMouseMove = (event: MouseEvent): void => {
      const panStart = panStartRef.current
      if (!panStart) return
      setOffset({
        x: panStart.offsetX + event.clientX - panStart.x,
        y: panStart.offsetY + event.clientY - panStart.y
      })
    }
    const handleMouseUp = (): void => {
      panStartRef.current = null
      setIsPanning(false)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [isPanning])

  const zoomIn = React.useCallback((): void => {
    setManual(true)
    setScale((current) => clampScale(current + 0.25))
  }, [])

  const zoomOut = React.useCallback((): void => {
    setManual(true)
    setScale((current) => clampScale(current - 0.25))
  }, [])

  // 旋转不写 manual：转完还该整张看得见（90° 之后宽高互换，不重算就会溢出）。
  const rotate = React.useCallback((): void => setRotation((current) => (current + 90) % 360), [])

  const reset = React.useCallback((): void => {
    setManual(false)
    setRotation(0)
    setOffset({ x: 0, y: 0 })
    if (natural && box) setScale(fitScale(natural, box, 0))
  }, [natural, box])

  const handleWheel = React.useCallback((event: React.WheelEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setManual(true)
    const delta = event.deltaY < 0 ? 0.1 : -0.1
    setScale((current) => clampScale(Number((current + delta).toFixed(2))))
  }, [])

  const handleMouseDown = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>): void => {
      if (event.button !== 0) return
      event.preventDefault()
      panStartRef.current = {
        x: event.clientX,
        y: event.clientY,
        offsetX: offset.x,
        offsetY: offset.y
      }
      setIsPanning(true)
    },
    [offset.x, offset.y]
  )

  const handleImageLoad = React.useCallback((width?: number, height?: number): void => {
    const image = imageRef.current
    const w = width ?? image?.naturalWidth ?? 0
    const h = height ?? image?.naturalHeight ?? 0
    if (w <= 0 || h <= 0) return
    setNatural({ width: w, height: h })
  }, [])


  const handleImageError = React.useCallback((): void => {
    setNatural(null)
  }, [])

  return {
    scale,
    rotation,
    offset,
    isPanning,
    isReady: Boolean(natural && box),
    imageRef,
    containerRef,
    attachContainer,
    zoomIn,
    zoomOut,
    rotate,
    reset,
    handleWheel,
    handleMouseDown,
    handleImageLoad,
    handleImageError
  }
}
