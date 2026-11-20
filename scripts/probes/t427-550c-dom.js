;(() => {
  const shots = []
  const walk = (root, depth) => {
    if (depth > 3) return
    for (const el of root.children) {
      const cls = typeof el.className === 'string' ? el.className : ''
      const tag = el.tagName.toLowerCase()
      if (/550|boot|crt|scanline|phosphor|crt-/.test(cls + tag + (el.id || ''))) shots.push(`${tag}#${el.id || ''}.${cls.slice(0,90)}`)
      walk(el, depth + 1)
    }
  }
  walk(document.body, 0)
  const sheetCount = document.styleSheets.length
  const injected = []
  for (const sheet of document.styleSheets) { try { const h = sheet.ownerNode; injected.push(`${(h && h.tagName) || '?'}:${(sheet.href || 'inline').slice(-40)}:${sheet.cssRules.length}`) } catch { injected.push('x-origin') } }
  return JSON.stringify({
    hits: shots.slice(0, 30),
    hitCount: shots.length,
    bodyClass: document.body.className,
    htmlClass: document.documentElement.className,
    cssVars: ['--crt-fg','--crt-bg','--dsh-font-mono','--phosphor'].map(v => v + '=' + getComputedStyle(document.documentElement).getPropertyValue(v)),
    sheets: injected.slice(0, 20),
    bodyBg: getComputedStyle(document.body).backgroundColor,
    bodyFont: getComputedStyle(document.body).fontFamily.slice(0, 60)
  }, null, 2)
})()
