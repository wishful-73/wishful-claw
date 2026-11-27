import { lazy } from 'react'

/**
 * T-026：设置页按需加载。
 *
 * 设置页的**两个入口**（`App.tsx` 顶层的 `view === 'settings'` 与 `MainLayout` 内的
 * 内联覆盖层）原本都是静态 import，于是 79 个文件/0.65 MB 源码（含 i18n 串、
 * 各种设置分区）被打进首屏 —— 而它和主界面是互斥渲染的，首屏根本不用。
 *
 * 为什么抽成模块而不是各写一份 `React.lazy`：两处各写一份虽然指向同一个 chunk，
 * 但会各自持有一个 lazy 实例（同一个模块被包两次，React 会当成两个组件树），
 * 切换入口时整块重新挂载、设置页内的滚动位置和已填表单全丢。
 *
 * 判据不是「入口 chunk 变小了」—— Rollup 本来就会把这个模块提到独立 chunk，
 * 静态 import 只是把它拉进启动路径。要看 `静态闭包`（见
 * `.wishful-claw/notes/static-closure.mjs`）。
 */
const loadSettingsPage = () => import('./SettingsPage')

export const LazySettingsPage = lazy(async () => {
  const mod = await loadSettingsPage()
  return { default: mod.SettingsPage }
})

/**
 * T-505：空闲预热。
 *
 * T-026 只做到了「首屏不下载设置页」，代价是**第一次点设置要现场下载**：
 * dev 冷态实测点下去 2.6 秒才出第一帧，老大原话「以为卡了呢」。
 * 面板已经按 tab 拆开了（SettingsPage 内各自 lazy），这里再把「外壳 + 默认面板」
 * 在启动后空闲时提前拉一次，点开时基本是热的。
 *
 * 只用 requestIdleCallback（退化为 setTimeout），不抢首屏；失败静默 ——
 * 预热只是加速，真出错时点开设置仍会走正常加载并暴露错误。
 */
let preloadStarted = false

export function preloadSettingsPage(): void {
  if (preloadStarted) return
  preloadStarted = true
  const run = (): void => {
    void loadSettingsPage().catch(() => {})
    // 默认落在「AI 服务商」，把它也顺手带上；其余 tab 交给用户点击时再取
    void import('./ProviderPanel').catch(() => {})
  }
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void })
    .requestIdleCallback
  if (typeof idle === 'function') idle(run, { timeout: 4000 })
  else setTimeout(run, 1200)
}
