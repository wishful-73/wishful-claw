/**
 * 免费对话独立窗口的前端入口（T-402）。
 *
 * ## 为什么单独一个入口，而不是给 `index.html` 挂 query 参数
 *
 * 主入口 `App.tsx` 那棵树背着整套东西：i18n 门帘、插件加载、路由、聊天 store、
 * 托盘快捷键联动……它们都是按「一个进程一扇主窗」写的，拖进第二扇窗只会多一份
 * 不确定性。这里只要 `FreeChatPage` 一个组件，其余一概不引导。
 *
 * ## 两件必须做的事
 *
 * 1. **`window.__WISHFUL_PANE_HOST_LABEL__`** —— 站点是 `<webview>` 子元素，
 *    壳侧要在**这扇窗**上建原生子 WebView，而不是主窗（`pane/create.rs`）。
 *    必须在 React 挂载**之前**设好：polyfill 在 `connectedCallback` 里就取它。
 * 2. **i18n + 主题** —— `FreeChatPage` 用 `useTranslation('layout')`；不初始化
 *    虽然靠 `defaultValue` 也能显示中文，但用户把语言改成英文时会退回中文。
 */
import '../assets/main.css'
import { createRoot } from 'react-dom/client'
import { initializeI18n } from '@renderer/locales'
import { syncThemeFromSettings } from '@renderer/lib/theme-sync'
import { FreeChatPage } from '@renderer/components/free-chat/FreeChatPage'
import { installTitleTooltipBridge } from '@renderer/lib/title-tooltip-bridge'

installTitleTooltipBridge()

// 必须在任何 `<webview>` 创建之前。shim 的 `paneHostLabel()` 只认这个键名。
;(window as unknown as { __WISHFUL_PANE_HOST_LABEL__?: string }).__WISHFUL_PANE_HOST_LABEL__ =
  'free-chat'

async function boot(): Promise<void> {
  // i18n 与主题都不阻塞挂载的必要条件 —— 失败就按缺省语言/主题渲染，
  // 站点本身跟这两样无关，不能因为一次 i18n 加载失败把整扇窗留成空白。
  await Promise.allSettled([initializeI18n(), syncThemeFromSettings()])

  createRoot(document.getElementById('root')!).render(
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <FreeChatPage standalone />
    </div>
  )
}

void boot()
