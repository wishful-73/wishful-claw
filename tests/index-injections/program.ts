/*
 * T-689 回归：注入表解释器必须按上游同序执行，启动拉取超时不能抛死首屏。
 *
 * 钉六件事：
 *   1. global 立即可见；script 落到 placement 指定容器；style 进 head；html 进指定容器；
 *   2. script-src 必须 await 加载完成，后续行才继续；
 *   3. script-preload 只是提示行，不重复发请求；
 *   4. 未知行按上游抛错；
 *   5. 启动拉取成功时应用整表；
 *   6. 启动拉取失败且预算为 0 时返回 false，不向外抛；
 *   7. T-692：刷新重取只补新增行，同表重刷不重复应用，表缩小重装后再应用。
 */

import assert from 'node:assert/strict'

import {
  applyIndexInjections,
  INDEX_INJECTIONS_PATH,
  refreshIndexInjections,
  retryIndexInjectionsInBackground,
  runIndexInjectionBoot,
  type IndexInjection
} from '../../src/renderer/src/lib/extensions/index-injections'

interface FakeElement {
  tagName: string
  textContent: string
  src: string
  removed: boolean
  remove(): void
  addEventListener(type: string, handler: () => void, options?: { once?: boolean }): void
  fire(type: string): void
}

interface FakeContainer {
  children: FakeElement[]
  html: string[]
  append(el: FakeElement): void
  insertAdjacentHTML(position: string, text: string): void
}

function fakeElement(tagName: string): FakeElement {
  const listeners = new Map<string, () => void>()
  const el: FakeElement = {
    tagName,
    textContent: '',
    src: '',
    removed: false,
    remove() {
      el.removed = true
    },
    addEventListener(type, handler, options) {
      listeners.set(type, () => {
        handler()
        if (options?.once) listeners.delete(type)
      })
    },
    fire(type) {
      const handler = listeners.get(type)
      if (handler) handler()
    }
  }
  return el
}

function fakeContainer(): FakeContainer {
  return {
    children: [],
    html: [],
    append(el) {
      this.children.push(el)
    },
    insertAdjacentHTML(position, text) {
      this.html.push(`${position}:${text}`)
    }
  }
}

const head = fakeContainer()
const body = fakeContainer()
const documentStub = {
  head,
  body,
  createElement: fakeElement
}

const globals = globalThis as Record<string, unknown>
const previousDocument = globals.document
const previousWindow = globals.window
const previousFetch = globals.fetch
const previousWarn = console.warn

globals.document = documentStub as unknown as Document
globals.window = {
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis)
}

async function main(): Promise<void> {
  const order: string[] = []
  const loaded: string[] = []

  const rows: IndexInjection[] = [
    { kind: 'global', name: '__t689Boot', value: { n: 1 } },
    { kind: 'script', placement: 'head', text: 'headScript()' },
    { kind: 'script', placement: 'body', text: 'bodyScript()' },
    { kind: 'script-src', placement: 'head', src: '/plugins/a.js' },
    { kind: 'script-preload', src: '/plugins/should-not-load.js' },
    { kind: 'global', name: '__t689AfterScript', value: true },
    { kind: 'style', text: '.x { color: red }' },
    { kind: 'html', placement: 'body', html: '<div id="t689"></div>' }
  ]

  await applyIndexInjections(rows, async (src) => {
    loaded.push(src)
    order.push(`start:${src}`)
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 5))
    globals.__t689ScriptReady = true
    order.push(`end:${src}`)
  })

  assert.deepEqual(globals.__t689Boot, { n: 1 })
  assert.equal(globals.__t689ScriptReady, true, 'script-src 必须等待加载后才继续下一行')

  const headElement = head.children.find((el) => el.textContent === 'headScript()')
  const bodyElement = body.children.find((el) => el.textContent === 'bodyScript()')
  assert.ok(headElement, 'placement=head 的 script 应落到 head')
  assert.ok(bodyElement, 'placement=body 的 script 应落到 body')
  assert.equal(head.children.filter((el) => el.tagName === 'script').length, 1)
  assert.equal(body.children.filter((el) => el.tagName === 'script').length, 1)

  const styleElement = head.children.find((el) => el.tagName === 'style')
  assert.equal(styleElement?.textContent, '.x { color: red }')
  assert.deepEqual(body.html, ['beforeend:<div id="t689"></div>'])

  assert.deepEqual(loaded, ['/plugins/a.js'], 'script-preload 不能触发再次加载')
  assert.deepEqual(order, ['start:/plugins/a.js', 'end:/plugins/a.js'])
  assert.equal(globals.__t689AfterScript, true)

  await assert.rejects(
    () =>
      applyIndexInjections([
        { kind: 'script-preload', src: '/ok' },
        { kind: 'bogus' } as unknown as IndexInjection
      ]),
    /unknown row/
  )

  // ── 启动拉取：成功应用；失败在 0ms 预算下返回 false ─────────────────────
  let fetchUrl: string | null = null
  globals.fetch = async (input: unknown): Promise<Response> => {
    fetchUrl = String(input)
    return new Response(
      JSON.stringify({
        ok: true,
        rows: [{ kind: 'global', name: '__t689Fetched', value: 'yes' }]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  const fetched = await runIndexInjectionBoot(100)
  assert.equal(fetched, true)
  assert.equal(fetchUrl, INDEX_INJECTIONS_PATH)
  assert.equal(globals.__t689Fetched, 'yes')

  let failures = 0
  globals.fetch = async (): Promise<Response> => {
    failures += 1
    throw new Error('sidecar down')
  }
  console.warn = () => {}
  const degraded = await runIndexInjectionBoot(0)
  console.warn = previousWarn
  assert.equal(degraded, false)
  assert.equal(failures, 1)

  // 后台重试：侧车晚就绪时，首屏返回 false 后仍要补应用一次。
  let attempts = 0
  globals.fetch = async (): Promise<Response> => {
    attempts += 1
    if (attempts < 3) throw new Error('still booting')
    return new Response(
      JSON.stringify({
        ok: true,
        rows: [{ kind: 'global', name: '__t689Late', value: 'applied' }]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  await new Promise<void>((resolve, reject) => {
    retryIndexInjectionsInBackground({
      delayMs: 5,
      timeoutMs: 1000,
      onSettled: (applied) => {
        try {
          assert.equal(applied, true)
          assert.equal(attempts, 3)
          assert.equal(globals.__t689Late, 'applied')
          resolve()
        } catch (error) {
          reject(error)
        }
      }
    })
  })

  console.log('index-injections: 注入表解释器 / 启动拉取 / 后台重试回归通过')

  // ── T-692：增量刷新 ─────────────────────────────────────────────────
  const rowA: IndexInjection = { kind: 'global', name: '__t692A', value: 1 }
  const rowB: IndexInjection = { kind: 'script', placement: 'head', text: 't692B()' }
  const rowC: IndexInjection = { kind: 'global', name: '__t692C', value: 3 }
  const countRowB = (): number => head.children.filter((el) => el.textContent === 't692B()').length
  let currentRows: IndexInjection[] = [rowA, rowB]
  globals.fetch = async (): Promise<Response> =>
    new Response(JSON.stringify({ ok: true, rows: currentRows }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })

  const beforeB = countRowB()
  assert.equal(await refreshIndexInjections(), 2, '首次刷新应用整表')
  assert.equal(globals.__t692A, 1)
  assert.equal(countRowB(), beforeB + 1)
  assert.equal(await refreshIndexInjections(), 0, '同一张表再刷不能重复应用')
  assert.equal(countRowB(), beforeB + 1)

  // 卸掉插件：表缩小，计数回落；再装回来那一行应能重新应用。
  currentRows = [rowA]
  assert.equal(await refreshIndexInjections(), 0)
  currentRows = [rowA, rowB]
  assert.equal(await refreshIndexInjections(), 1)
  assert.equal(countRowB(), beforeB + 2)

  // 新装插件：追加的行只应用新增那一条。
  currentRows = [rowA, rowB, rowC]
  assert.equal(await refreshIndexInjections(), 1)
  assert.equal(globals.__t692C, 3)

  console.log('index-injections: T-692 增量刷新回归通过')
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => {
    globals.document = previousDocument
    globals.window = previousWindow
    globals.fetch = previousFetch
    console.warn = previousWarn
  })
