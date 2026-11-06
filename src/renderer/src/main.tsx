import './assets/main.css'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installRendererErrorLogger } from './lib/error-logger'
import { installPerformanceTimelineGuard } from './lib/perf-timeline-guard'

// Install global error logger ASAP to catch early errors
installRendererErrorLogger()

// Cap the dev-only React 19 performance timeline (unbounded otherwise; see file)
installPerformanceTimelineGuard()

const root = createRoot(document.getElementById('root')!)
root.render(<App />)
