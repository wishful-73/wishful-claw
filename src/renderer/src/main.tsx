import './assets/main.css'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installRendererErrorLogger } from './lib/error-logger'
import { installCssPreloadGuard } from './lib/css-preload-guard'
import { installPerformanceTimelineGuard } from './lib/perf-timeline-guard'

// Install global error logger ASAP to catch early errors
installRendererErrorLogger()

// 动态样式预载失败只降级、不崩页（T-489）；须在首个动态 import 之前装上
installCssPreloadGuard()

// Cap the dev-only React 19 performance timeline (unbounded otherwise; see file)
installPerformanceTimelineGuard()

const root = createRoot(document.getElementById('root')!)
root.render(<App />)
