import { useEffect, useState } from 'react'

function Overlay(): React.JSX.Element {
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const id = window.setInterval(() => setElapsed((v) => v + 1), 1000)
    return () => window.clearInterval(id)
  }, [])

  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: "'Segoe UI', 'Microsoft YaHei', sans-serif",
        background: 'transparent'
      }}
    >
      <div
        style={{
          width: 400,
          height: 92,
          borderRadius: 14,
          background: 'rgba(16, 24, 34, 0.94)',
          border: '1px solid rgba(56, 189, 248, 0.55)',
          boxShadow: '0 12px 32px rgba(0, 0, 0, 0.55)',
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '0 16px',
          color: '#e2e8f0'
        }}
      >
        <div
          style={{
            width: 34,
            height: 34,
            borderRadius: 10,
            background: 'linear-gradient(135deg, #38bdf8, #6366f1)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 16
          }}
        >
          ✦
        </div>
        <div style={{ flex: 1, lineHeight: 1.45 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>原生浮层 · 输入状态条</div>
          <div style={{ fontSize: 11, color: '#8fa6bd' }}>
            独立透明窗口（HTML），压在两个 webview 之上 · {elapsed}s
          </div>
        </div>
        <div
          style={{
            fontSize: 11,
            padding: '4px 10px',
            borderRadius: 999,
            background: 'rgba(56, 189, 248, 0.16)',
            color: '#7dd3fc'
          }}
        >
          12 ms
        </div>
      </div>
    </div>
  )
}

export default Overlay
