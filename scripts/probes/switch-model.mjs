// 用真实鼠标事件在模型选择器里切到指定 provider + model。
//
// 用法: node scripts/probes/switch-model.mjs <providerNameOrId> <modelId> [port]
// 例:   node scripts/probes/switch-model.mjs "OpenCode Go" minimax-m3 9334
//
// 为什么必须用 Input.dispatchMouseEvent：
// ModelSwitcher 的 provider 行是嵌套 Popover，靠 onMouseEnter 展开子层。
// 合成的 el.click() 不会触发 mouseenter，子层永远是关的 —— 上一轮就是这么卡的。
// 真实鼠标移动会按浏览器规则派发 mouseover/mouseenter，才和人工操作一致。

const provider = process.argv[2]
const model = process.argv[3]
const PORT = process.argv[4] || '9334'
if (!provider || !model) {
  console.error('用法: node scripts/probes/switch-model.mjs <provider> <modelId> [port]')
  process.exit(1)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function connect(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  if (!page) throw new Error('没找到主页面（vite:5273）')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  const send = (method, params) =>
    new Promise((res, rej) => {
      const i = ++id
      pending.set(i, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)))
      ws.send(JSON.stringify({ id: i, method, params }))
    })
  const evaluate = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400))
    return r.result?.value
  }
  return { send, evaluate, close: () => ws.close() }
}

// 把元素中心点算出来，再用真实鼠标移过去并点击
async function realClick(cdp, finderJs, label) {
  const box = await cdp.evaluate(`(() => {
    const el = (${finderJs});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
  })()`)
  if (!box) {
    console.log(`  ⚠️ 找不到「${label}」`)
    return false
  }
  const { x, y } = JSON.parse(box)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 })
  await sleep(350)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await sleep(60)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
  console.log(`  ✅ 已点击「${label}」(${x},${y})`)
  return true
}

;(async () => {
  const cdp = await connect(PORT)

  const dir = await cdp.evaluate(`String(window.api.projectDirName || '')`)
  console.log('数据目录:', dir)
  if (dir && !/dev|test|temp|staging/i.test(dir)) {
    console.error('❌ 不是 dev 目录，拒绝操作。')
    cdp.close()
    process.exit(1)
  }

  const before = await cdp.evaluate(
    `window.api.invoke('ai-provider:get').then(r => {
       const s = r && r.state ? r.state : {};
       return JSON.stringify({ provider: s.activeProviderId, model: s.activeModelId });
     })`,
    true
  )
  console.log('切换前:', before)

  // 1. 打开模型选择器
  //
  // 坑：trigger 的 aria-label 就是当前模型名（这里曾是 "Deepseek-V4.1-Flash"），
  // 没有固定的标识。按「顶栏 / 有 label」这种模糊条件找会点到窗口标题栏的
  // Minimize 按钮（坐标 1322,20）—— 那里也被算作 header 区域。
  // 正确的判据是：它在聊天输入区（y > 视口 60%），且 label 不是已知的功能性按钮。
  console.log('\n步骤 1：打开模型选择器')
  const closeFirst = await cdp.evaluate(`document.querySelectorAll('[role="dialog"]').length`)
  if (closeFirst > 0) {
    // 只关掉上一次运行残留的弹层；刚点开的那个不能动
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Escape', code: 'Escape',
      windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Escape', code: 'Escape',
      windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27
    })
    await sleep(600)
    const still = await cdp.evaluate(`document.querySelectorAll('[role="dialog"]').length`)
    console.log(`  （关残留弹层：${closeFirst} → ${still}）`)
  }

  const opened = await realClick(
    cdp,
    `(() => {
       const KNOWN = /^(Minimize|Maximize|Close|发送|复制|编辑|分叉|权限|深度思考|添加操作|显示更多)/i;
       const vh = window.innerHeight;
       return [...document.querySelectorAll('button[aria-label]')].find(b => {
         const label = b.getAttribute('aria-label') || '';
         const r = b.getBoundingClientRect();
         if (r.height === 0) return false;
         if (KNOWN.test(label)) return false;
         // 模型 trigger 在底部输入区，和发送按钮同一水平带
         return r.top > vh * 0.6 && label.length > 2;
       }) || null;
     })()`,
    '模型选择器 trigger'
  )
  if (!opened) {
    console.error('❌ 没找到模型选择器 trigger')
    cdp.close()
    process.exit(1)
  }
  await sleep(1200)

  // 校验弹层真的开了。上一轮这里踩过：trigger 点到了标题栏 Minimize，
  // 后面的 "no dialog" 要靠人肉读输出才发现。这里直接硬失败。
  const dialogOpen = await cdp.evaluate(`document.querySelectorAll('[role="dialog"]').length`)
  if (!dialogOpen) {
    console.error('❌ 点击后没有弹层出现，trigger 可能点错了')
    cdp.close()
    process.exit(1)
  }

  const dlgText = await cdp.evaluate(`(() => {
    const d = document.querySelector('[role="dialog"]');
    return d ? d.innerText.slice(0, 600) : 'no dialog';
  })()`)
  console.log('弹层内容:\n' + dlgText)

  // 2. 鼠标移到目标 provider 行（触发 mouseenter 展开子层）
  console.log('\n步骤 2：悬停并点击 provider')
  const inDialog = `(${JSON.stringify(provider)}).toLowerCase()`
  const provClicked = await realClick(
    cdp,
    `(() => {
       const d = document.querySelector('[role="dialog"]');
       if (!d) return null;
       const want = ${inDialog};
       return [...d.querySelectorAll('button')].find(b => {
         const t = (b.innerText || '').toLowerCase();
         return t.includes(want) || t.replace(/\\s+/g, '') === want;
       }) || null;
     })()`,
    provider
  )
  if (!provClicked) {
    console.error('❌ provider 没找到，终止')
    cdp.close()
    process.exit(1)
  }
  await sleep(1500)

  // 3. 子层弹出后点目标模型
  //
  // 注意：子层里显示的是 provider 文件里 `displayName`/`name`，不是 model id。
  // opencode-go 的 minimax-m3 在界面上叫别的名字 —— 按 id 找必然失败。
  // 所以这里同时接受 id 和显示名，并且按「包含」匹配而不是全等。
  console.log('\n步骤 3：在子层里点模型')
  const modelClicked = await realClick(
    cdp,
    `(() => {
       const want = ${JSON.stringify(model)}.toLowerCase();
       const norm = (s) => (s || '').toLowerCase().replace(/[\\s\\-_.]/g, '');
       const wantN = norm(want);
       // 只在前两层 popper 里找：外层是 provider 列表，内层是模型列表
       const poppers = [...document.querySelectorAll('[data-radix-popper-content-wrapper]')];
       const inner = poppers.length > 1 ? poppers[poppers.length - 1] : poppers[0];
       if (!inner) return null;
       const btns = [...inner.querySelectorAll('button')];
       return btns.find(b => {
         const t = (b.innerText || '').trim();
         if (!t) return false;
         const first = t.split('\\n')[0].trim();
         return norm(first) === wantN || norm(t).startsWith(wantN) || norm(t).includes(wantN);
       }) || null;
     })()`,
    model
  )
  if (!modelClicked) {
    const visible = await cdp.evaluate(`(() => {
      const els = [...document.querySelectorAll('[data-radix-popper-content-wrapper]')];
      return els.map((e, i) => '#' + i + ':\\n' + e.innerText.slice(0, 900)).join('\\n---\\n');
    })()`)
    console.error('❌ 模型没找到。当前所有 popper 内容:\n' + visible)
    cdp.close()
    process.exit(1)
  }
  await sleep(1800)

  const after = await cdp.evaluate(
    `window.api.invoke('ai-provider:get').then(r => {
       const s = r && r.state ? r.state : {};
       return JSON.stringify({ provider: s.activeProviderId, model: s.activeModelId });
     })`,
    true
  )
  console.log('\n切换后:', after)

  const ok = after.includes(model)
  console.log(ok ? '\n✅ 切换成功' : '\n⚠️ 切换后 model 不匹配，看上面的「切换后」实际值')

  cdp.close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
