import { useEffect, useState } from 'react'

/**
 * T-399：启动门帘 —— 把「片头先、主页后」的先后顺序摆正。
 *
 * ## 为什么需要它
 *
 * 主界面在 `i18nReady` 之后立刻渲染，而 UI 插件（如 `dsh-550c-boot` 的开机动画）要等
 * `initExtensionStore()` 的 IPC 列表 + 逐个取 bundle + 求值之后才 `apply` —— 于是用户看到
 * 「主页先亮、一秒后片头才盖上来」。不是插件慢，是我们没给启动留一个可遮挡的窗口期。
 *
 * ## 为什么是盖住而不是等
 *
 * 主界面照旧先渲染（布局测量、字体、图标都在首帧定下来），门帘只挡像素：启动总时长不变，
 * 改的是先后顺序。片头插件插进来的 overlay 是 `z-index: 2147483000`，远高于这里的 `9999`，
 * 所以它一出现就**天然盖在门帘之上**，我们不需要判断「哪个插件会画片头」。
 *
 * ## 为什么一定要有超时
 *
 * 装载失败、插件写坏、磁盘慢都不能把用户关在门帘外面。`timeoutMs` 一到就撤，
 * 片头若迟到自己再盖上来（那时主页已经可用，不影响操作）。
 */
export interface BootCurtainProps {
  /** 插件装载这一轮已经结束（成功或失败）。 */
  settled: boolean
  /** 兜底上限：到点无条件撤帘。 */
  timeoutMs?: number
}

export function BootCurtain({ settled, timeoutMs = 1200 }: BootCurtainProps): React.JSX.Element | null {
  const [lifted, setLifted] = useState(false)
  const [gone, setGone] = useState(false)

  // 超时兜底：不让「装载迟迟不完」把用户挡在门外。
  useEffect(() => {
    if (settled) return
    const timer = window.setTimeout(() => setLifted(true), timeoutMs)
    return () => window.clearTimeout(timer)
  }, [settled, timeoutMs])

  useEffect(() => {
    if (settled) setLifted(true)
  }, [settled])

  // 淡出 200ms 之后再卸载，否则会直接黑一帧。
  useEffect(() => {
    if (!lifted) return
    const timer = window.setTimeout(() => setGone(true), 220)
    return () => window.clearTimeout(timer)
  }, [lifted])

  if (gone) return null

  return (
    <div
      aria-hidden
      data-boot-curtain
      className={`pointer-events-none fixed inset-0 z-[9999] bg-background transition-opacity duration-200 ${
        lifted ? 'opacity-0' : 'opacity-100'
      }`}
    />
  )
}
