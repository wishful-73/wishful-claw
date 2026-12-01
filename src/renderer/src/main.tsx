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
import { installWallpaperPresence } from './lib/theme/wallpaper-presence'

// Install global error logger ASAP to catch early errors
installRendererErrorLogger()

// 动态样式预载失败只降级、不崩页（T-489）；须在首个动态 import 之前装上
installCssPreloadGuard()

// Cap the dev-only React 19 performance timeline (unbounded otherwise; see file)
installPerformanceTimelineGuard()

// 壁纸在场时宿主面才让位（T-525）：门由宿主自己判，不认插件私有标记
installWallpaperPresence()

const root = createRoot(document.getElementById('root')!)
root.render(<App />)
