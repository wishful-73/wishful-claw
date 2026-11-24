// T-472 分歧点探针：命中的 URL 在页面里 fetch 到底拿不拿得到字节。
(async () => {
  const names = ['poster.jpg', 'dunes.jpg', 'aurora.jpg', 'topo.jpg']
  const out = []
  for (const name of names) {
    const url = new URL(`media-desk/assets/${name}`, document.baseURI).href
    const started = Date.now()
    let row
    try {
      const response = await fetch(url)
      const buffer = await response.arrayBuffer()
      row = {
        status: response.status,
        type: response.headers.get('content-type'),
        bytes: buffer.byteLength
      }
    } catch (error) {
      row = { error: String(error) }
    }
    out.push({ name, ms: Date.now() - started, ...row })
  }
  return JSON.stringify(out, null, 2)
})()
