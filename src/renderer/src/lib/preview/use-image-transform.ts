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
  zoomIn(): void
  zoomOut(): void
  rotate(): void
  reset(): void
  handleWheel(event: React.WheelEvent<HTMLDivElement>): void
  handleMouseDown(event: React.MouseEvent<HTMLDivElement>): void
  handleImageLoad(): void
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

  // 容器尺寸：窗口缩放、侧栏开合、浮层进出全屏都要跟；ResizeObserver 一次挂上就一直准。
  //
  // 依赖 `resetKey` 而不是空数组，是因为宿主可能「后挂载」—— 聊天窗浮层在 open 为
  // false 时根本不渲染 `ImageSurface`，只跑一次 effect 就会永远量到一个不存在的节点，
  // 于是 scale 永远是 1。换图与挂载在调用方是同一个信号，就跟着它重测。
  React.useEffect(() => {
    const node = containerRef.current
    if (!node) return

    const measure = (): void => {
      setBox({ width: node.clientWidth, height: node.clientHeight })
    }
    measure()

    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [resetKey])

  // 换图 = 一切归零。src 变了但沿用旧的角度/偏移，用户会以为「图被裁了」。
  React.useEffect(() => {
    setManual(false)
    setScale(1)
    setRotation(0)
    setOffset({ x: 0, y: 0 })
    setIsPanning(false)
    setNatural(null)
    panStartRef.current = null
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

  const handleImageLoad = React.useCallback((): void => {
    const image = imageRef.current
    if (!image) return
    setNatural({ width: image.naturalWidth, height: image.naturalHeight })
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
