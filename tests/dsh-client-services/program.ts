/*
 * T-391 刀 2 回归：市场插件 `inject` 里那串服务的真实语义。
 *
 * 钉的是**插件真会碰到的三处**（不是我们想象的接口）：
 *   1. `ctx.locale.register(ns, { zh, en })` + `ctx.locale.bind(ns)` → 回退链与 `{name}` 替换；
 *   2. `ctx.effect(fn, label)` → 跑一次就够，返回的 dispose 必须被宿主记账（卸载时撤得掉）；
 *   3. `ctx.inject(names, cb)` → 服务缺一个就整段不回调（市场插件靠这个决定哪些栏画不画）；
 *   4. `ctx.inject` 的**返回值是 cordis fiber 形状**（能调、也能 `.dispose()`）—— 只给函数会让
 *      `dsh-composer-plus` 报 `fiber.dispose is not a function` 整插件判失败（T-451）。
 *
 * 三处里任何一处语义走偏，表现都是「市场装上了、界面出来了、点不动」——
 * 最难查的一类，所以用单测钉死。
 *
 * 超标待拆分（2026-11-18，行数以实际为准）：T-394 刀 F 又加了一条 `remote.<ns>` 属性的用例，
 * 本文件到 512 行。拆分方向：按被测领域拆成 `remote-program.ts`（`$mount` / 命名空间 / 凭据）、
 * `host-api-program.ts`（`/api/agent-plugins/*` 那族），`t.ts` 里的 test/assert 直接共用，
 * 各自 `npm run test:dsh-client-services:*` 单独跑。拆分本身另开一刀，不在 T-394 里顺手做。
 */

import assert from 'node:assert/strict'

import {
  createDshLifecycleSeat,
  createDshLocale
} from '../../src/renderer/src/lib/plugins/dsh-client-services'
import { createDshRemote } from '../../src/renderer/src/lib/plugins/dsh-remote-service'
import { DSH_PRIMITIVE_CONTROLS } from '../../src/renderer/src/lib/plugins/dsh-primitives-controls'
import { createDshPrimitives } from '../../src/renderer/src/lib/plugins/dsh-primitives-min'
import * as DSH_VENDOR_PRIMITIVES from '../../src/renderer/src/vendor/dsh-primitives'
import { createDshHostFetch, installDshPluginRouteHandlers } from '../../src/renderer/src/lib/plugins/dsh-host-routes'
import { createDshHostHandlers, resolveTabLayout } from '../../src/renderer/src/lib/plugins/dsh-host-api'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

test('locale：中文缺键回退到英文，再缺就回 key 本身', () => {
  const locale = createDshLocale('zh')
  locale.register('market', { zh: { title: '市场', onlyEn: undefined as unknown as string }, en: { title: 'Market', onlyEn: 'EN only' } })

  const t = locale.bind('market')
  assert.equal(t('title'), '市场')
  // 中文那份里没有 onlyEn，dsh 的语义是「看英文」，不是「显示 key」。
  assert.equal(t('onlyEn'), 'EN only')
  assert.equal(t('missing.key'), 'missing.key')
})

test('locale：`{name}` 占位替换只吃参数里有的字段', () => {
  const locale = createDshLocale('zh')
  locale.register('market', { zh: { greet: '你好 {name}，{unknown} 保留' } })
  assert.equal(locale.bind('market')('greet', { name: '小妲' }), '你好 小妲，{unknown} 保留')
})

test('locale：同一命名空间重复 bind 拿到同一个函数（插件会把它塞进 memo 依赖）', () => {
  const locale = createDshLocale('zh')
  assert.equal(locale.bind('market'), locale.bind('market'))
})

test('locale：register 的两种签名都认，返回的 dispose 能撤掉字典', () => {
  const locale = createDshLocale('zh')
  const disposeA = locale.register('a', { zh: { k: 'A' } })
  // 三参签名：`register(ns, 'zh', dict)`。
  const disposeB = locale.register('b', 'zh', { k: 'B' })
  assert.equal(locale.bind('a')('k'), 'A')
  assert.equal(locale.bind('b')('k'), 'B')
  disposeA()
  disposeB()
  assert.equal(locale.bind('a')('k'), 'k')
  assert.equal(locale.bind('b')('k'), 'k')
})

test('locale：common 命名空间的键会被别的命名空间兜底查到', () => {
  const locale = createDshLocale('zh')
  locale.register('common', { zh: { cancel: '取消' } })
  assert.equal(locale.bind('market')('cancel'), '取消')
})

test('effect：当场跑、返回值记进宿主账本', () => {
  const tracked: Array<() => void> = []
  const seat = createDshLifecycleSeat({ resolve: () => undefined, trackDisposable: (d) => tracked.push(d) })
  let ran = 0
  const dispose = seat.effect(() => {
    ran += 1
    return () => undefined
  }, 'dictionaries')
  assert.equal(ran, 1, 'effect 必须当场执行 —— 插件注册字典靠的就是这一下')
  assert.equal(tracked.length, 1, '返回的 dispose 必须记账，否则卸载时字典留着')
  dispose()
})

test('effect：返回 undefined 也不炸（绝大多数 effect 就是这样）', () => {
  const tracked: Array<() => void> = []
  const seat = createDshLifecycleSeat({ resolve: () => undefined, trackDisposable: (d) => tracked.push(d) })
  const dispose = seat.effect(() => undefined)
  assert.equal(tracked.length, 0)
  dispose()
})

test('inject：服务齐了才回调，缺一个就整段跳过', () => {
  const seat = createDshLifecycleSeat({
    resolve: (name) => (name === 'sessions' ? { id: 's' } : undefined),
    trackDisposable: () => undefined
  })
  let called = 0
  seat.inject(['sessions', 'inputTriggers'], () => {
    called += 1
  })
  assert.equal(called, 0, 'inputTriggers 没提供 —— 市场插件就是靠这个把那一栏收起来')
  seat.inject(['sessions'], (scope) => {
    called += 1
    assert.deepEqual(scope, { sessions: { id: 's' } })
  })
  assert.equal(called, 1)
})

test('inject：返回值是 cordis fiber 形状（能当 disposer 调，也有 .dispose()）', () => {
  const seat = createDshLifecycleSeat({
    resolve: (name) => (name === 'sessions' ? { id: 's' } : undefined),
    trackDisposable: () => undefined
  })
  const fiber = seat.inject(['sessions'], () => undefined)
  assert.equal(typeof fiber, 'function', '我们的记账与旧调用方收的是 () => void')
  assert.equal(
    typeof fiber.dispose,
    'function',
    'dsh-composer-plus 明写「ctx.inject returns a Cordis fiber, not a disposer」并直接 fiber.dispose()'
  )
  fiber()
  const settled = fiber.dispose()
  assert.equal(typeof (settled as Promise<void>).then, 'function', 'cordis 的 dispose 是异步的，得返回 Promise')
})

test('primitives：市场插件的准入五件套必须是真组件，不能是占位', () => {
  for (const name of ['Button', 'Input', 'Modal', 'Toast', 'Tooltip']) {
    const component = DSH_PRIMITIVE_CONTROLS[name]
    assert.equal(typeof component, 'function', `${name} 缺了市场插件整个 section 都不渲染`)
  }
})

/**
 * 图标必须是「能交给 jsx 的东西」：普通函数组件或 forwardRef（typeof 是 'object'）。
 *
 * T-394 刀 G 之后，能归一化的图标名（`IconSettingsOutlineMedium`）走 lucide 的真图标，
 * 归一不出的才落到占位组件 —— 两者都不是 undefined 就够，不能再钉死成 'function'。
 */
function assertRenderable(value: unknown, label: string): void {
  assert.notEqual(value, undefined, `${label} 不能是 undefined（jsx(undefined) 直接白屏）`)
  assert.ok(
    typeof value === 'function' || typeof value === 'object',
    `${label} 应当是组件，实际是 ${typeof value}`
  )
}

test('primitives：门面里能取到这五件，且图标不是 undefined（不炸）', () => {
  const primitives = createDshPrimitives({ onMissing: () => undefined })
  // T-394 刀 H 起这五件来自 dsh 原版：`Button` / `Tooltip` 是 forwardRef（typeof 为 'object'），
  // 不能再钉成 'function' —— 能交给 jsx 就够。
  for (const name of ['Button', 'Input', 'Modal', 'Toast', 'Tooltip']) {
    assertRenderable(primitives[name], name)
  }
  assertRenderable(primitives.IconSearchOutlineMedium, 'IconSearchOutlineMedium')
  // 图标表里没有的名字也不能是 undefined —— 那是白屏那一条的老病根。
  assertRenderable(primitives.IconTotallyUnknownThing, 'IconTotallyUnknownThing')
})

test('primitives：图标走 dsh 原版的语义名表，表里没有的才降级成占位', () => {
  const primitives = createDshPrimitives({ onMissing: () => undefined })
  // dsh 的图标是**按尺寸各出一个组件**（Medium / Regular 是两个不同函数），不是同一份尺寸后缀映射，
  // 所以这里只要求「都在、都能画」，不能再断言两者相等。
  const medium = primitives.IconSettingsOutlineMedium
  const regular = primitives.IconSettingsOutlineRegular
  assertRenderable(medium, 'IconSettingsOutlineMedium')
  assertRenderable(regular, 'IconSettingsOutlineRegular')
  assert.notEqual(medium, regular, 'dsh 的 Medium / Regular 是两份图标，不该被归并成同一个')
  // 查不到的名字拿到的是占位（函数），不能跟真图标混为一谈。
  assert.equal(typeof primitives.IconTotallyUnknownThing, 'function')
})

/**
 * 照抄 esbuild 的 `__toESM`（插件产物里真有这两个辅助函数）。
 *
 * 复现点：它用 `Object.create(getPrototypeOf(mod))` 造命名空间，并且**只**拷
 * `Object.getOwnPropertyNames(mod)`。Proxy 不拦 `ownKeys` → 动态图标名一个都拷不到。
 */
function toEsmNamespace(mod: Record<string, unknown>): Record<string, unknown> {
  const target = Object.create(Object.getPrototypeOf(mod) as object) as Record<string, unknown>
  for (const key of Object.getOwnPropertyNames(mod)) {
    const desc = Object.getOwnPropertyDescriptor(mod, key)
    Object.defineProperty(target, key, { get: () => mod[key], enumerable: desc?.enumerable ?? true })
  }
  Object.defineProperty(target, 'default', { value: mod, enumerable: true })
  return target
}

test('primitives：`__toESM` 之后图标还在（白屏那一条的回归）', () => {
  const ns = toEsmNamespace(createDshPrimitives({ onMissing: () => undefined }))
  // 市场插件里就是 `prim.IconSettingsOutlineMedium` 这一发拿到 undefined，`jsx(undefined)` 打白屏。
  assertRenderable(ns.IconSettingsOutlineMedium, 'ns.IconSettingsOutlineMedium')
  assertRenderable(ns.IconPlayOutlineRegular, 'ns.IconPlayOutlineRegular')
  // 真实控件走原型仍拿到真实现，没被降级成占位图标（刀 H 起 `Button` 来自 dsh 原版）。
  assert.equal(ns.Button, DSH_VENDOR_PRIMITIVES.Button)
  assert.equal(typeof ns.default, 'object')
})

test('primitives：缺名报告只发一次，两个 Proxy 共用账本', () => {
  const seen: string[] = []
  const primitives = createDshPrimitives({ onMissing: (name) => seen.push(name) })
  void primitives.IconSameName
  void primitives.IconSameName
  void primitives.IconSameName
  assert.deepEqual(seen, ['IconSameName'])
})

test('remote：没有凭据库时如实回 unsupported，而不是空数据', async () => {
  const remote = createDshRemote(() => ({}))
  const described = (await remote.credentials.describe()) as { ok: boolean; code?: string }
  assert.equal(described.ok, false)
  assert.equal(described.code, 'unsupported')
})

test('remote.$mount：缺宿主能力时抛人话错，不静默返回空 disposer（T-393 刀 2）', async () => {
  const remote = createDshRemote(() => ({}))
  const contribution = {
    package: 'client-resume-button',
    descriptors: [{ namespace: 'resumeButton', method: 'resume' }]
  }
  let message = ''
  try {
    await remote.$mount(contribution)
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  assert.match(message, /resumeButton\/resume/, '要指明缺的是哪一条')
  assert.match(message, /当前壳没有实现/, '要说清是壳这一侧没做')
  assert.match(message, /不能假装挂上/, '要拒绝「先挂上、调用时再炸」')
})

test('remote.$mount：宿主有实现时真挂上，调用按位置传参，dispose 后消失（T-394 刀 C）', async () => {
  const seen: unknown[][] = []
  const remote = createDshRemote(() => ({
    'resumeButton/resume': async (params) => {
      seen.push([...params])
      return { resumedTurn: 2 }
    }
  }))

  const dispose = await remote.$mount({
    descriptors: [
      {
        // 插件真实形状：`id` 带包名前缀（见 client-resume-button 的 typert.remote-client.js）。
        // 它跟宿主的 `ns/method` 键对不上，所以必须能退回用 namespace/method 查。
        id: 'client-resume-button#resumeButton/resume',
        namespace: 'resumeButton',
        method: 'resume'
      }
    ]
  })
  assert.deepEqual(remote.mountedNamespaces(), ['resumeButton'])

  const face = remote.namespace('resumeButton') as { resume: (id: string) => Promise<unknown> }
  assert.deepEqual(await face.resume('s1'), { resumedTurn: 2 })
  // 插件按位置传（`resume(sessionId)`），handler 拿到的是数组。
  assert.deepEqual(seen, [['s1']])

  await dispose()
  assert.deepEqual(remote.mountedNamespaces(), [])
  assert.equal(remote.namespace('resumeButton'), undefined)
})

test('remote.$mount 之后 `remote.<ns>` 就是属性：插件写 ctx.remote.resumeButton.resume（T-394 刀 F）', async () => {
  // 插件里那句是 `ctx.remote.resumeButton.resume(sessionId)`：命名空间必须直接长在 remote 上。
  // 只能调 `namespace()` 而不暴露属性的话，插件会在 .resume 上当场 TypeError，
  // 而它把错误吃进自己状态里 —— 界面上看就是「按钮点了没反应」。
  const seen: unknown[][] = []
  const remote = createDshRemote(() => ({
    'resumeButton/resume': async (params) => {
      seen.push([...params])
      return { resumedTurn: 3 }
    }
  }))

  // 没挂载前：属性不存在（不能编一个空对象哄插件）。
  assert.equal((remote as unknown as Record<string, unknown>).resumeButton, undefined)

  await remote.$mount({
    descriptors: [{ namespace: 'resumeButton', method: 'resume' }]
  })

  const face = (remote as unknown as Record<string, { resume: (id: string) => Promise<unknown> }>)
    .resumeButton
  assert.equal(typeof face.resume, 'function')
  assert.deepEqual(await face.resume('s9'), { resumedTurn: 3 })
  assert.deepEqual(seen, [['s9']])
  // builtin 键不被命名空间盖掉。
  assert.equal(typeof remote.$mount, 'function')
})

test('host-fetch：扩展预设路由回 404 + extension-session-not-found（插件认这个 code）', async () => {
  const shim = createDshHostFetch({ base: 'http://localhost', fallthrough: () => assert.fail('不该透传') })
  const response = await shim('/api/agent-plugins/extension-presets?sessionId=s1')
  assert.equal(response.status, 404)
  const body = (await response.json()) as { code?: string }
  assert.equal(body.code, 'extension-session-not-found')
})

test('host-fetch：未知 /api 路由也是 JSON 404，不是静态资源那段 HTML', async () => {
  const shim = createDshHostFetch({ base: 'http://localhost', fallthrough: () => assert.fail('不该透传') })
  const response = await shim('/api/agent-plugins/extension-presets/hooks')
  assert.equal(response.status, 404)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  const body = (await response.json()) as { error?: string }
  assert.match(body.error ?? '', /hooks/)
})

test('host-fetch：绝对 URL 与非 /api 相对路径一律透传', async () => {
  const seen: string[] = []
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: async (input) => {
      seen.push(typeof input === 'string' ? input : String(input))
      return new Response('{}', { status: 200 })
    }
  })
  await shim('https://example.com/api/agent-plugins/extension-presets')
  await shim('/assets/logo.svg')
  assert.deepEqual(seen, ['https://example.com/api/agent-plugins/extension-presets', '/assets/logo.svg'])
})

test('host-fetch：不再剥 /dsh-assets 前缀（T-641 撤掉 T-640 的剥前缀层）', async () => {
  const seen: string[] = []
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: async (input) => {
      seen.push(typeof input === 'string' ? input : String(input))
      return new Response('{}', { status: 200 })
    },
    handlers: [
      ({ url }) =>
        url.pathname === '/api/zzz-plain'
          ? new Response(JSON.stringify({ path: url.pathname }), { status: 200 })
          : undefined
    ]
  })

  // base 钉根之后，市场按 `document.baseURI` 拼出来的是裸路径，直接命中宿主路由
  const hit = await shim('/api/zzz-plain?x=1')
  assert.equal(hit.status, 200)
  assert.equal(((await hit.json()) as { path?: string }).path, '/api/zzz-plain')

  // 插件私有路由（`/<包名>/…`）同理，不再需要剥前缀
  installDshPluginRouteHandlers([
    ({ url }) =>
      url.pathname === '/dsh-market/state'
        ? new Response(JSON.stringify({ path: url.pathname }), { status: 200 })
        : undefined
  ])
  try {
    const pluginHit = await shim('/dsh-market/state?x=1')
    assert.equal(pluginHit.status, 200)
    assert.equal(((await pluginHit.json()) as { path?: string }).path, '/dsh-market/state')
  } finally {
    installDshPluginRouteHandlers([])
  }

  // 旧前缀不再被剥：它属于「资源」，交给 Service Worker（原样透传）
  await shim('/dsh-assets/api/zzz-plain')
  assert.deepEqual(seen, ['/dsh-assets/api/zzz-plain'])
})

test('host-fetch：自定处理器优先，能真的把数据接回去', async () => {
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: () => assert.fail('不该透传'),
    handlers: [
      ({ url }) =>
        url.pathname === '/api/agent-plugins/extension-presets'
          ? new Response(JSON.stringify({ state: { selection: [], revision: 1 } }), { status: 200 })
          : undefined
    ]
  })
  const response = await shim('/api/agent-plugins/extension-presets?sessionId=s1')
  assert.equal(response.status, 200)
  const body = (await response.json()) as { state?: { revision?: number } }
  assert.equal(body.state?.revision, 1)
})

test('host-api 期 1：overview 把市场条目变成套件卡，装没装看已装清单', async () => {
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: () => assert.fail('不该透传'),
    handlers: createDshHostHandlers({
      catalog: async () => ({
        items: [
          { id: 'fs-tool', name: '文件工具', npm: 'dsh-tool-fs', description: '读写文件' },
          { id: 'repo-only', name: '只有仓库' }
        ]
      }),
      installed: () => [{ id: 'dsh-tool-fs', enabled: true }]
    })
  })

  const response = await shim('/api/agent-plugins/overview')
  assert.equal(response.status, 200)
  const body = (await response.json()) as {
    suites: Array<{ suiteId: string; installed: boolean; enabled: boolean; layout: string; surfaces: unknown }>
    totals: { all: number; installed: number; enabled: number }
    roots: unknown
  }
  assert.equal(body.suites.length, 2)
  assert.deepEqual(body.totals, { all: 2, installed: 1, enabled: 1 })

  const installed = body.suites.find((suite) => suite.suiteId === 'fs-tool')
  assert.equal(installed?.installed, true)
  assert.equal(installed?.enabled, true)
  assert.equal(installed?.layout, 'npm')
  // 如实：没扫过套件内容，四个计数全是 0，不能编
  assert.deepEqual(installed?.surfaces, { skills: 0, mcp: 0, hooks: 0, commands: 0, agents: 0, lsp: 0 })

  const repoOnly = body.suites.find((suite) => suite.suiteId === 'repo-only')
  assert.equal(repoOnly?.installed, false)
  assert.equal(repoOnly?.enabled, false)
  assert.equal(repoOnly?.layout, 'github')
  assert.deepEqual(body.roots, { user: '', data: '' })
})

test('host-api 期 1：tab-layout 丢未知键/重复/pinned，order 总是完整排列', async () => {
  const layout = resolveTabLayout({ hidden: ['lsp', 'nope', 'lsp', 'market'], order: ['hooks', 'xxx', 'market'] })
  assert.deepEqual(layout.order, [
    'hooks',
    'market',
    'skills',
    'personas',
    'commands',
    'mcp',
    'lsp',
    'instructions',
    'outputStyles'
  ])
  // pinned 不收；hidden 按 order 排队
  assert.deepEqual(layout.hidden, ['lsp'])
})

test('host-api 期 1：progress 如实 idle；页签写入到了期 2 就真接了（不再 404）', async () => {
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: () => assert.fail('不该透传'),
    handlers: createDshHostHandlers({ catalog: async () => ({ items: [] }), installed: () => [] })
  })
  const progress = (await (await shim('/api/agent-plugins/progress')).json()) as unknown
  assert.deepEqual(progress, { active: false, sourceId: '', step: '' })

  const write = await shim('/api/agent-plugins/tab-layout/set', { method: 'POST', body: '{}' })
  assert.equal(write.status, 200)
  const body = (await write.json()) as { ok?: boolean }
  assert.equal(body.ok, true)
})

test('host-api 期 1：目录拉不到时回 502 带原因，不回空清单', async () => {
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: () => assert.fail('不该透传'),
    handlers: createDshHostHandlers({
      catalog: async () => {
        throw new Error('HTTP 503')
      },
      installed: () => []
    })
  })
  const response = await shim('/api/agent-plugins/overview')
  assert.equal(response.status, 502)
  const body = (await response.json()) as { error?: string }
  assert.match(body.error ?? '', /503/)
})

test('host-api 期 2：install 落到装配线，失败会把原因原样交回去', async () => {
  const calls: Array<{ sourceId: string; suiteId: string }> = []
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: () => assert.fail('不该透传'),
    handlers: createDshHostHandlers({
      catalog: async () => ({ items: [] }),
      installed: () => [],
      install: async (input) => {
        calls.push(input)
        return input.suiteId === 'boom'
          ? { ok: false, error: 'npm 退出码 1' }
          : { ok: true, extensionId: 'dsh-tool-fs' }
      }
    })
  })

  const ok = await shim('/api/agent-plugins/install', {
    method: 'POST',
    body: JSON.stringify({ sourceId: 'dsh-market', suiteId: 'fs-tool' })
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, extensionId: 'dsh-tool-fs' })
  assert.deepEqual(calls, [{ sourceId: 'dsh-market', suiteId: 'fs-tool' }])

  const failed = await shim('/api/agent-plugins/install', {
    method: 'POST',
    body: JSON.stringify({ suiteId: 'boom' })
  })
  assert.equal(failed.status, 400)
  assert.deepEqual(await failed.json(), { ok: false, error: 'npm 退出码 1' })
})

test('host-api 期 2：没接装配线时 install 回 501，不假装成功', async () => {
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: () => assert.fail('不该透传'),
    handlers: createDshHostHandlers({ catalog: async () => ({ items: [] }), installed: () => [] })
  })
  const response = await shim('/api/agent-plugins/install', {
    method: 'POST',
    body: JSON.stringify({ suiteId: 'fs-tool' })
  })
  assert.equal(response.status, 501)
  const body = (await response.json()) as { ok?: boolean; code?: string }
  assert.equal(body.ok, false)
  assert.equal(body.code, 'unsupported')
})

test('host-api 期 2：set-enabled 把 enabled 布尔传下去，缺 suiteId 回 400', async () => {
  const seen: unknown[] = []
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: () => assert.fail('不该透传'),
    handlers: createDshHostHandlers({
      catalog: async () => ({ items: [] }),
      installed: () => [],
      setEnabled: async (input) => {
        seen.push(input)
        return { ok: true }
      }
    })
  })

  const ok = await shim('/api/agent-plugins/set-enabled', {
    method: 'POST',
    body: JSON.stringify({ sourceId: 'dsh-market', suiteId: 'fs-tool', enabled: false })
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(seen, [{ sourceId: 'dsh-market', suiteId: 'fs-tool', enabled: false }])

  const missing = await shim('/api/agent-plugins/set-enabled', {
    method: 'POST',
    body: JSON.stringify({ enabled: true })
  })
  assert.equal(missing.status, 400)
})

test('host-api 期 2：tab-layout 写入回完整布局（插件读 hidden/order）', async () => {
  let stored = resolveTabLayout(null)
  const shim = createDshHostFetch({
    base: 'http://localhost',
    fallthrough: () => assert.fail('不该透传'),
    handlers: createDshHostHandlers({
      catalog: async () => ({ items: [] }),
      installed: () => [],
      tabLayout: () => stored,
      saveTabLayout: (next) => {
        stored = resolveTabLayout(next)
        return stored
      }
    })
  })

  const hidden = (await (
    await shim('/api/agent-plugins/tab-layout/set', {
      method: 'POST',
      body: JSON.stringify({ hidden: ['lsp', 'market'] })
    })
  ).json()) as { ok?: boolean; hidden: string[]; order: string[] }
  assert.equal(hidden.ok, true)
  // market 是 pinned，收起请求被丢掉
  assert.deepEqual(hidden.hidden, ['lsp'])
  assert.equal(hidden.order.length, 9)

  const ordered = (await (
    await shim('/api/agent-plugins/tab-layout/order', {
      method: 'POST',
      body: JSON.stringify({ order: ['hooks', 'market'] })
    })
  ).json()) as { ok?: boolean; order: string[] }
  assert.equal(ordered.ok, true)
  assert.equal(ordered.order[0], 'hooks')
  assert.equal(ordered.order.length, 9)
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ok  ${name}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL  ${name}`)
      console.log(`      ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`\ndsh-client-services: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
