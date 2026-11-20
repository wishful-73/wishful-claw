/*
 * T-441：主区当前显示哪个「插件面板」。
 *
 * ## 为什么单开一个 store 而不是塞进 ui-store
 *
 * 这个状态只有两处读（侧栏图标高亮、主区出口），写的只有侧栏点击。
 * 放进 `ui-store` 那份 500 行豁免的巨型 store 里，只会让「面板切换」这种一分钟改一次
 * 的东西和浏览器/预览 slice 一起重渲染。放这里，订阅面就是两个组件。
 *
 * ## key 的语义（照 dsh 的 `main` 座）
 *
 * - `null`：没选插件面板 → 主区照旧显示内置内容（会话 / 设置 / 免费对话…）；
 * - 字符串：显示 `layout.main` 座里 `key` 相同的那一条。
 *
 * 插件被卸掉 / 崩掉时 `layout.main` 里那条会消失，主区出口读不到条目就自动回落会话 ——
 * 所以这里**不需要**谁去把 activeKey 清掉，也不会出现「白板」。
 */

import { create } from 'zustand'

interface MainPanelState {
  activeKey: string | null
  /** 点侧栏图标：同一个 key 再点一次就收回会话。 */
  toggle: (key: string) => void
  /** 直接设（`null` = 回到内置内容）。 */
  setActiveKey: (key: string | null) => void
}

export const useMainPanelStore = create<MainPanelState>((set, get) => ({
  activeKey: null,
  toggle: (key) => set({ activeKey: get().activeKey === key ? null : key }),
  setActiveKey: (key) => set({ activeKey: key })
}))
