/*
 * T-429 判据 4：设置页所有页签零回归。
 *
 * 逐个点开、记内容长度与首行；空页（或只剩标题）就算回归。
 * 页面自己的 console.error 由 cdp-eval 转到 stderr，这里不重复抓。
 */
;(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const click = (el) => el.click()

  const navButtons = [...document.querySelectorAll('button,[role=button]')]
  // 页签按钮 = 左栏那 21 个；用「已选中的那个兄弟容器」定位不容易，直接按名单走。
  const known = [
    '主题外观',
    '快捷键',
    '人格管理',
    '终端与SSH',
    'AI 服务商',
    '三方授权',
    '模型管理',
    '运行与性能',
    '记忆',
    '用量统计',
    '渠道配置',
    '插件',
    '网络搜索',
    '自定义扩展',
    'Skills',
    'MCP',
    '550C',
    '日志',
    '资源与诊断',
    '关于'
  ]

  const out = []
  for (const label of known) {
    const btn = navButtons.find((el) => (el.textContent || '').trim() === label)
    if (!btn) {
      out.push({ label, found: false })
      continue
    }
    click(btn)
    await wait(450)
    const body = document.body.innerText
    const anchor = body.indexOf('Wishful Work v2.0.3')
    const pane = anchor >= 0 ? body.slice(anchor + 'Wishful Work v2.0.3'.length) : body
    const flat = pane.replace(/\s+/g, ' ').trim()
    out.push({ label, found: true, chars: flat.length, head: flat.slice(0, 70) })
  }

  return JSON.stringify(
    {
      total: out.length,
      empty: out.filter((x) => !x.found || x.chars < 12).map((x) => x.label),
      rows: out
    },
    null,
    2
  )
})()
