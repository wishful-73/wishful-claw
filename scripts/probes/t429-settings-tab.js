/*
 * T-429 验收探针：设置页有没有「550C」页签（`settings.section` 的出口）。
 *
 * 判据不看声明表：直接点开设置页，把侧栏页签名全捞出来，再看 550C 那个页里
 * 有没有它的行。取不到就明确说取不到 —— 别拿「插件说它装上了」当通过。
 */
;(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const sleepFrame = async (n = 4) => {
    for (let i = 0; i < n; i += 1) await new Promise((r) => requestAnimationFrame(() => r()))
  }

  const click = (el) => {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }

  const byText = (needle, scope = document) =>
    [...scope.querySelectorAll('button,a,[role=button],[role=tab],li,div')].find(
      (el) => (el.getAttribute('title') || el.getAttribute('aria-label') || el.textContent || '').trim() === needle
    )

  // 设置入口：左栏底部那个按钮，文本是「设置」+ 版本号（没有 title 属性）。
  // 容器 div 的 textContent 也会命中，所以只挑 button/[role=button] 里最短的那个。
  const settingsBtn = [...document.querySelectorAll('button,[role=button]')]
    .filter((el) => (el.textContent || '').trim().startsWith('设置'))
    .sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0]
  if (!settingsBtn) return JSON.stringify({ error: '没找到设置按钮' })
  click(settingsBtn)
  await wait(600)
  await sleepFrame()

  // 设置页的页签容器：把我们认识的页签名当锚点往上找一层。
  const known = ['通用', '外观', '模型', '快捷键', '插件', '技能', 'SSH']
  const anyKnown = byText('通用') || byText('外观') || byText('模型')
  if (!anyKnown) {
    return JSON.stringify({ error: '设置页没打开', bodyTail: document.body.innerText.slice(-400) })
  }

  let tabBar = anyKnown.parentElement
  for (let i = 0; i < 4 && tabBar && tabBar.parentElement; i += 1) {
    const kids = [...tabBar.children]
    const hits = kids.filter((el) => known.some((k) => (el.textContent || '').trim() === k)).length
    if (hits >= 3) break
    tabBar = tabBar.parentElement
  }

  const tabs = tabBar ? [...tabBar.children].map((el) => (el.textContent || '').trim()) : []

  const boot = [...document.querySelectorAll('*')].find(
    (el) => el.children.length === 0 && /^550C$/.test((el.textContent || '').trim())
  )
  let sectionText = null
  if (boot) {
    click(boot)
    await wait(500)
    await sleepFrame()
    const panel = document.querySelector('[data-settings-tab="slot:settings.section"], .settings-content, main')
    sectionText = (panel ?? document.body).innerText.replace(/\s+/g, ' ').slice(0, 1200)
  }

  return JSON.stringify(
    {
      tabs,
      has550cTab: tabs.some((t) => /550C/.test(t)),
      clickedTab: boot !== undefined,
      sectionText
    },
    null,
    2
  )
})()
