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
export const LazySettingsPage = lazy(async () => {
  const mod = await import('./SettingsPage')
  return { default: mod.SettingsPage }
})
