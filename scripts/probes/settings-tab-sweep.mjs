/*
 * 设置页 tab 全扫：逐个点开左侧全部 tab，判定「崩进错误边界」或「一片空白」。
 *
 * `TABS` 是**硬编码清单**（顺序照 `SettingsPage.tsx` 的分组与排列）——
 * 新增 tab 必须同步这里，否则扫不到，会误判成「功能没做」。
 * T-298 加 `providerAuth`（显示名「三方授权」，排在「AI 服务商」之后）时就踩过这一脚。
 *
 * 只读，不改任何配置。崩了会自动点「返回主界面」再重开设置页继续。
 * 跑法：node scripts/probes/settings-tab-sweep.mjs [--port 9334]
 */
const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) {
  console.error('没找到 page 目标')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  const w = waits.get(m.id)
  if (w) {
    waits.delete(m.id)
    w(m)
  }
}
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    waits.set(id, res)
    ws.send(JSON.stringify({ id, method, params }))
  })

await new Promise((r) => (ws.onopen = r))
await send('Runtime.enable')

const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  const ex = r.result?.exceptionDetails
  if (ex) return { __error: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 点 tab：优先精确匹配按钮文本，找不到再退回「叶子文本 + 最近可点祖先」。
// 设置页导航的文本往往是裸 text node，叶子法会漏。
const clickLeaf = (text) =>
  evalJs(`
    (() => {
      const norm = (n) => (n.innerText || '').replace(/\\s+/g, ' ').trim()
      const exact = [...document.querySelectorAll('button, [role="tab"], [role="button"], a')]
        .find((n) => norm(n) === ${JSON.stringify(text)})
      if (exact) { exact.click(); return 'CLICKED' }
      const leaf = [...document.querySelectorAll('*')].find(
        (n) => n.children.length === 0 && norm(n) === ${JSON.stringify(text)}
      )
      if (!leaf) return 'NOT_FOUND'
      const target = leaf.closest('button, [role="tab"], [role="button"], li, a') || leaf.parentElement
      target.click()
      return 'CLICKED:' + target.tagName
    })()
  `)

const TABS = [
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
  '日志',
  '资源与诊断',
  '关于'
]

const openSettings = async () => {
  // 已经在设置页里就别再找入口按钮了 —— 上一轮跑完会停在设置页。
  const already = await evalJs(`document.body.innerText.includes('主题外观')`)
  if (already) return '已在设置页'
  const r = await evalJs(`
    (() => {
      const norm = (n) => (n.innerText || '').replace(/\\s+/g, ' ').trim()
      // 侧边栏底部那个按钮的 innerText 是「设置 v1.0.6」，且文本是裸 text node
      // （没有叶子元素包着），按叶子找永远找不到 —— 直接按 button 的前缀匹配。
      const btn = [...document.querySelectorAll('button')].find(
        (b) => norm(b).startsWith('设置') && norm(b).length < 20
      )
      if (!btn) return 'NO_ENTRY'
      btn.click()
      return 'OK:' + btn.tagName
    })()
  `)
  await sleep(700)
  const inSettings = await evalJs(`document.body.innerText.includes('主题外观')`)
  return r + (inSettings ? ' (已进设置页)' : ' (未进设置页)')
}

const backToMain = async () => {
  const r = await evalJs(`
    (() => {
      const hit = [...document.querySelectorAll('button')].find(
        (b) => (b.innerText || '').trim() === '返回主界面'
      )
      if (!hit) return 'NO_BUTTON'
      hit.click()
      return 'OK'
    })()
  `)
  await sleep(700)
  return r
}

const results = []
let reopened = 0

await openSettings().then((r) => console.log('打开设置：' + r))

for (const tab of TABS) {
  const clicked = await clickLeaf(tab)
  await sleep(900)

  const state = await evalJs(`
    (() => {
      const text = document.body.innerText
      const crashed = text.includes('这个设置页出错了')
      // 设置页没有 <main>，导航栏固定约 200 字符（分组标题 + 19 个 tab 名 + 版本号），
      // 所以直接拿整页字符数当「面板有没有内容」的粗判据，阈值放在 300。
      const panelLen = text.length
      const errorText = crashed
        ? (text.split('这个设置页出错了')[1] || '').split('返回主界面')[0].trim().slice(0, 120)
        : ''
      return { crashed, panelLen, errorText }
    })()
  `)

  results.push({ tab, clicked, ...state })
  console.log(
    `${state.crashed ? '崩溃' : 'ok  '}  ${tab.padEnd(12)} 面板字符 ${String(state.panelLen).padStart(5)}${
      state.crashed ? '  ' + state.errorText.replace(/\s+/g, ' ') : ''
    }${clicked !== 'CLICKED' ? '  (点击异常:' + clicked + ')' : ''}`
  )

  if (state.crashed) {
    await backToMain()
    await openSettings()
    reopened += 1
  }
}

const crashed = results.filter((r) => r.crashed)
// 阈值 150：设置页导航栏本身固定约 170 字符，低于它说明面板真的没渲染。
// 已知的合法空态（MCP 未配置、SSH 无连接）都在这条线之上。
const thin = results.filter((r) => !r.crashed && r.panelLen < 150)

console.log(`\n== 汇总 ==`)
console.log(`  tab 总数 ${TABS.length} / 崩溃 ${crashed.length} / 疑似空白 ${thin.length} / 重开设置页 ${reopened} 次`)
if (crashed.length) console.log('  崩溃：' + crashed.map((r) => r.tab).join(', '))
if (thin.length) console.log('  空白：' + thin.map((r) => `${r.tab}(${r.panelLen})`).join(', '))

ws.close()
process.exit(crashed.length || thin.length ? 1 : 0)
