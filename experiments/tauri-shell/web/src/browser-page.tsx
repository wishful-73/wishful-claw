import { useEffect, useState } from 'react'

// 改这一行 + 保存可验证 HMR（页面若整刷，存活秒数会从头计）
const HMR_TAG = 'B2'

function BrowserPage(): React.JSX.Element {
  const params = new URLSearchParams(location.search)
  const side = params.get('side') ?? 'unknown'
  const [ticks, setTicks] = useState(0)
  const [ipc, setIpc] = useState('子 webview IPC 未调用')

  useEffect(() => {
    const id = window.setInterval(() => setTicks((t) => t + 1), 1000)
    return () => window.clearInterval(id)
  }, [])

  useEffect(() => {
    const invoke = window.__TAURI__?.core?.invoke
    if (!invoke) {
      setIpc('子 webview 无 core.invoke')
      return
    }
    invoke('ping', { tag: `child-${side}` })
      .then((r) => setIpc(`子 webview invoke 成功: ${String(r)}`))
      .catch((e) => setIpc(`子 webview invoke 被拒: ${String(e).slice(0, 90)}`))
  }, [side])

  const accent = side === 'left' ? '#38bdf8' : '#f472b6'

  return (
    <div
      style={{
        margin: 0,
        minHeight: '100vh',
        background: '#0f172a',
        color: '#e2e8f0',
        fontFamily: "'Segoe UI', 'Microsoft YaHei', sans-serif",
        padding: '20px 22px',
        borderTop: `5px solid ${accent}`
      }}
    >
      <div style={{ fontSize: 12, letterSpacing: 1, color: accent }}>
        CHILD WEBVIEW · {side.toUpperCase()}
      </div>
      <h2 style={{ margin: '8px 0 6px', fontSize: 19 }}>
        {side === 'left' ? '内置浏览器 A' : '内置浏览器 B'}
      </h2>
      <p style={{ fontSize: 12, color: '#94a3b8', lineHeight: 1.6, margin: '4px 0 14px' }}>
        独立的 WebView2 子窗口，可各自导航、各自持有历史。
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ padding: '4px 10px', background: '#1e293b', borderRadius: 999, fontSize: 11 }}>
          {location.pathname + location.search}
        </span>
        <span style={{ padding: '4px 10px', background: '#1e293b', borderRadius: 999, fontSize: 11 }}>
          存活 {ticks}s
        </span>
        <span style={{ padding: '4px 10px', background: '#1e293b', borderRadius: 999, fontSize: 11 }}>
          HMR {HMR_TAG}
        </span>
        <span style={{ padding: '4px 10px', background: '#1e293b', borderRadius: 999, fontSize: 11 }}>
          __TAURI__ {window.__TAURI__ ? 'present' : 'absent'}
        </span>
        <span
          id="ipc-flag"
          style={{ padding: '4px 10px', background: '#1e293b', borderRadius: 999, fontSize: 11, color: ipc.includes('成功') ? '#86efac' : '#fca5a5' }}
        >
          {ipc}
        </span>
      </div>
      <div
        id="nav-flag"
        style={{ marginTop: 12, fontSize: 12, color: '#cbd5e1' }}
      >
        等待 Rust 端命令式导航
      </div>
      <div
        style={{
          marginTop: 16,
          height: 210,
          borderRadius: 12,
          border: '1px solid #24344a',
          background: `linear-gradient(135deg, ${accent}22, transparent 70%)`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 40,
          fontWeight: 700,
          color: accent
        }}
      >
        {side === 'left' ? 'A' : 'B'}
      </div>
    </div>
  )
}

export default BrowserPage