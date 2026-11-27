// T-410 续（收窄版）三条真机判据：
//   1) localhost:5273  → http://localhost:5273/（回环用 http）
//   2) baidu.com       → https://www.baidu.com/（其余沿用 https 默认）
//   3) D:\...\t410-local.html → file:///D:/...（本地路径不许被补 scheme）
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const input = Array.from(document.querySelectorAll('input')).find((el) =>
    (el.placeholder || '').startsWith('输入网址')
  )
  if (!input) return { error: '没有地址栏 input' }
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  const out = { cases: [] }

  const raw = 'D:\\claw\\wishful-claw\\.wishful-claw\\notes\\t410-local.html'
  for (const item of ['localhost:5273', 'baidu.com', raw]) {
    setter.call(input, item)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(120)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await sleep(item === raw ? 1800 : 2200)
    const text = document.body.innerText || ''
    out.cases.push({
      raw: item,
      committed: input.value,
      invalidUrl: text.includes('Invalid browser URL'),
      loadFail: text.includes('页面加载失败')
    })
  }

  // 本地页面真的渲染出来才算数：读一下那个 pane 的标题
  const titles = Array.from(document.querySelectorAll('*'))
    .map((el) => el.getAttribute && el.getAttribute('title'))
    .filter((t) => t && t.includes('T-410'))
  out.localPageTitle = titles[0] || null

  // 收尾回 dev 前端
  setter.call(input, 'localhost:5273')
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(120)
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await sleep(1500)
  out.restored = input.value
  return out
})()
