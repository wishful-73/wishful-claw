// 补一条对照：不带协议的**公网域名**仍须补 https（不能被本地规则带偏）。
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const input = Array.from(document.querySelectorAll('input')).find((el) =>
    (el.placeholder || '').startsWith('输入网址')
  )
  if (!input) return { error: '没有地址栏 input' }
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  const out = { cases: [] }

  for (const raw of ['baidu.com']) {
    setter.call(input, raw)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(100)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await sleep(2500)
    const text = document.body.innerText || ''
    out.cases.push({
      raw,
      committed: input.value,
      invalidUrl: text.includes('Invalid browser URL')
    })
  }

  // 收尾：回到 dev 前端，别把面板留在公网站点上
  setter.call(input, 'localhost:5273')
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(100)
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await sleep(1500)
  out.restored = input.value
  return out
})()
