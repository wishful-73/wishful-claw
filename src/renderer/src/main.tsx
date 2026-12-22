import './assets/main.css'
// xterm 样式必须走**静态**引入（T-489）：动态 import 的 CSS 会被 Vite 以
// `crossorigin=""` 预载，而 tauri.localhost 不带 CORS 头 —— 那会让终端样式
// 加载失败直接崩掉整个聊天页。放在 main.css 之后，保持与原先运行时插入
// <link> 相同的层叠顺序。
import '@xterm/xterm/css/xterm.css'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installRendererErrorLogger } from './lib/error-logger'
import { installCssPreloadGuard } from './lib/css-preload-guard'
import { installPerformanceTimelineGuard } from './lib/perf-timeline-guard'
import { notifyShellFirstPaint } from './lib/shell-first-paint'
import { installWallpaperPresence } from './lib/theme/wallpaper-presence'
import { installTitleTooltipBridge } from './lib/title-tooltip-bridge'
import {
  retryIndexInjectionsInBackground,
  runIndexInjectionBoot
} from './lib/extensions/index-injections'

// Install global error logger ASAP to catch early errors
installRendererErrorLogger()

// 动态样式预载失败只降级、不崩页（T-489）；须在首个动态 import 之前装上
installCssPreloadGuard()

// Cap the dev-only React 19 performance timeline (unbounded otherwise; see file)
installPerformanceTimelineGuard()

// 壁纸在场时宿主面才让位（T-525）：门由宿主自己判，不认插件私有标记
installWallpaperPresence()

// 全局接管原生 title 悬浮框（T-644）：换成主题浮层，不用逐处改组件
installTitleTooltipBridge()

// T-689：页面正式渲染前先应用官方 index 注入表（限时，侧车没起来也不拖死首屏）。
// 注入行里的 global 必须先于读取它的插件脚本落地。
void runIndexInjectionBoot()
  .then((applied) => {
    if (!applied) retryIndexInjectionsInBackground()
  })
  .finally(() => {
  const root = createRoot(document.getElementById('root')!)
  root.render(<App />)

  // T-640：主窗口在壳那边是藏着的，挂载完立刻报一声「可以显示了」
  // （见 lib/shell-first-paint.ts，壳那侧是 src/tauri/src/first_paint.rs）
  notifyShellFirstPaint()
})
