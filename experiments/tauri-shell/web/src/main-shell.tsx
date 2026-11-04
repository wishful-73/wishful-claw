import { useEffect, useState } from 'react'
import './styles.css'

function Shell(): React.JSX.Element {
  const [tauriState, setTauriState] = useState('检测中…')
  const [ipcState, setIpcState] = useState('未调用')

  useEffect(() => {
    const api = window.__TAURI__
    if (!api) {
      setTauriState('window.__TAURI__ 不存在')
      return
    }
    setTauriState('window.__TAURI__ 已注入 ✓')
    const invoke = api.core?.invoke
    if (!invoke) {
      setIpcState('core.invoke 不存在')
      return
    }
    invoke('ping', { tag: 'shell' })
      .then((res) => setIpcState(`invoke 成功: ${String(res)}`))
      .catch((err) => setIpcState(`invoke 失败: ${String(err)}`))
  }, [])

  return (
    <div className="shell">
      <div className="titlebar">
        <h1>WishfulClaw · Tauri 2 外壳样张</h1>
        <span className="badge">父 webview = React (Vite HMR)</span>
        <span className="badge">子 webview = add_child × 2</span>
      </div>

      <div className="panels">
        <div className="panel-slot">左侧子 webview 区域（原生子 HWND）</div>
        <div className="panel-slot">右侧子 webview 区域（原生子 HWND）</div>
      </div>

      <div className="html-overlay">HTML 浮层（父 webview 内，z-index 2147483647）— 看它是否被盖住</div>

      <div className="status">
        <span className={tauriState.includes('✓') ? 'ok' : 'fail'}>{tauriState}</span>
        <span className={ipcState.startsWith('invoke 成功') ? 'ok' : ''}>{ipcState}</span>
        <span>父页面 HMR 标记: A0</span>
      </div>
    </div>
  )
}

export default Shell
