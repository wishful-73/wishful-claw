// 诊断：切到免费对话页后，右侧面板的 pane 元素还在不在 DOM 里、为什么不销毁。
;(async () => {
  const els = Array.from(document.querySelectorAll('wishful-webview'))
  const describe = (e) => {
    const chain = []
    let node = e
    while (node && node !== document.documentElement && chain.length < 12) {
      const style = getComputedStyle(node)
      chain.push({
        tag: node.tagName.toLowerCase(),
        cls: (node.className || '').toString().slice(0, 60),
        display: style.display,
        visibility: style.visibility,
        hidden: node.hidden === true
      })
      node = node.parentElement
    }
    return {
      id: e.__paneId,
      src: e.getAttribute('src'),
      connected: e.isConnected,
      created: e.__created,
      closed: e.__closed,
      visible: e.__visible,
      chain
    }
  }
  const store = await import('/src/stores/ui-store.ts')
  return JSON.stringify({
    freeChatPageOpen: store.useUIStore.getState().freeChatPageOpen,
    count: els.length,
    panes: els.map(describe)
  })
})()
