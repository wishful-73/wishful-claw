/*
 * T-385 刀 4 回归：客户端插件装载流水线（求值 → 门面 → 座位 → 回收）。
 *
 * 钉判据 2 的端到端路径：一个只用 `console` + `theme` 的纯 JS 插件，
 * 能不重启壳就改掉主题 token；判据 4 的另一半：装载失败必须把**已经发生的副作用**撤干净，
 * 否则下一个插件面对的是一张被污染的样式表，且没人说得出是谁留下的。
 */

import assert from 'node:assert/strict'

import { loadClientPlugin } from '../../src/renderer/src/lib/extensions/client-host'
import { createPluginStyleRegistry, type PluginStyleDocument } from '../../src/renderer/src/lib/plugins/style-registry'
import { sharedModuleHost } from '../../src/renderer/src/lib/plugins/dsh-client-runtime'
import { createSlotSeat } from '../../src/renderer/src/lib/slots/slot-seat'
import { createDshUiConversation } from '../../src/renderer/src/lib/plugins/dsh-ui-conversation'
import { createSlotRegistry } from '../../src/renderer/src/lib/slots/registry'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 最小 document：只要 createElement('style') 和 head.appendChild。 */
function fakeDocument(): PluginStyleDocument & { styles: Array<{ text: string | null; connected: boolean }> } {
  const styles: Array<{ text: string | null; connected: boolean }> = []
  return {
    styles,
    createElement: () => {
      const el = {
        text: null as string | null,
        connected: true,
        attrs: {} as Record<string, string>,
        setAttribute(name: string, value: string) {
          this.attrs[name] = value
        },
        remove() {
          this.connected = false
        },
        isConnected: true
      }
      styles.push(el)
      return el as unknown as ReturnType<PluginStyleDocument['createElement']>
    },
    head: {
      appendChild: () => undefined
    }
  }
}

function themeSpy(): { calls: Array<[string, Record<string, unknown>]>; seat: { overrideTokens: (s: string, t: Record<string, unknown>) => () => void } } {
  const calls: Array<[string, Record<string, unknown>]> = []
  return {
    calls,
    seat: {
      overrideTokens: (source, tokens) => {
        calls.push([source, tokens])
        return () => undefined
      }
    }
  }
}

test('端到端：纯 JS 插件改 token，来源被钉成插件 id', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const theme = themeSpy()
  const out = await loadClientPlugin({
    pluginId: 'skin-demo',
    source: `
      return {
        name: 'demo',
        inject: ['theme'],
        apply(ctx) {
          ctx.theme.overrideTokens('whatever', { '--app-background': '#111' })
        }
      }
    `,
    styles,
    theme: theme.seat
  })
  assert.equal(out.ok, true)
  if (!out.ok) return
  assert.deepEqual(theme.calls, [['skin-demo', { '--app-background': '#111' }]])
})

test('styles.insert 走 T-384 账本，卸载后一张不剩', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const out = await loadClientPlugin({
    pluginId: 'skin-css',
    source: `
      return { name: 'css', inject: [], apply() { styles.insert('.a{color:red}') } }
    `,
    styles
  })
  assert.equal(out.ok, true)
  if (!out.ok) return
  assert.equal(styles.count('skin-css'), 1)
  out.dispose()
  assert.equal(styles.count('skin-css'), 0)
  assert.equal(doc.styles.every((el) => !el.connected), true)
})

test('求值失败：已经注进去的样式被撤干净', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const out = await loadClientPlugin({
    pluginId: 'broken',
    // 先注样式再抛：验证失败路径会回收，而不是留下残片
    source: `styles.insert('.x{color:red}'); throw new Error('炸了')`,
    styles
  })
  assert.equal(out.ok, false)
  assert.equal(styles.count('broken'), 0)
})

test('apply 抛错：同样收干净，且原因带回', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const out = await loadClientPlugin({
    pluginId: 'apply-boom',
    source: `
      return { name: 'x', inject: [], apply() { styles.insert('.y{}'); throw new Error('apply 挂了') } }
    `,
    styles
  })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('apply 挂了'), out.reason)
  assert.equal(styles.count('apply-boom'), 0)
})

test('越权取未声明服务：上报点名到包，装载失败', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const failures: Array<{ pluginId: string; reason: string }> = []
  const out = await loadClientPlugin({
    pluginId: 'peek',
    source: `return { name: 'p', inject: [], apply(ctx) { return ctx.shell } }`,
    styles,
    onFailure: (failure) => failures.push(failure)
  })
  assert.equal(out.ok, false)
  assert.equal(failures.length, 1)
  assert.equal(failures[0].pluginId, 'peek')
  assert.ok(failures[0].reason.includes('shell'), failures[0].reason)
})

test('slots 注册进账本，优先级由宿主分配', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const registered: Array<Record<string, unknown>> = []
  const out = await loadClientPlugin({
    pluginId: 'layout-demo',
    source: `
      return { name: 'layout', inject: ['slots'], apply(ctx) { ctx.slots.register({ name: 'main' }, 'Comp') } }
    `,
    styles,
    slots: {
      register: (options) => {
        registered.push(options)
        return () => undefined
      }
    }
  })
  assert.equal(out.ok, true)
  if (!out.ok) return
  assert.equal(registered.length, 1)
  assert.equal(registered[0].priority, 1)
  assert.deepEqual(out.ledger, [{ slot: 'main', priority: 1 }])
})

test('函数式插件也能装载', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const out = await loadClientPlugin({
    pluginId: 'fn-form',
    source: `return (ctx) => { console.log('hi from', ctx.get('nothing')) }`,
    styles
  })
  assert.equal(out.ok, true)
})

test('dsh 产物：__ModuleLoader__ 形状自动走门面，apply 被调、卸时模块被摘', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const applied: string[] = []
  ;(globalThis as Record<string, unknown>).__applied = applied

  const out = await loadClientPlugin({
    pluginId: 'client-resume-button',
    // 真实产物的形状：脚本只注册工厂，什么都不做
    source: `
      window.__ModuleLoader__.load({
        id: 'client-resume-button',
        factory: (require) => ({
          inject: [],
          apply: async (ctx) => { window.__applied.push('applied'); return () => {} }
        })
      })
    `,
    styles
  })
  assert.equal(out.ok, true, out.ok ? '' : out.reason)
  if (!out.ok) return
  assert.deepEqual(applied, ['applied'], 'dsh 产物的 apply 应该被 client-host 调到')
  assert.equal(sharedModuleHost().registeredIds().includes('client-resume-button'), true)

  out.dispose()
  assert.equal(
    sharedModuleHost().registeredIds().includes('client-resume-button'),
    false,
    '卸载时要把模块从门面里摘掉，不然重装拿到的是上一份旧导出'
  )
})

test('dsh 产物：apply 抛错时装载失败且原因带回', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const out = await loadClientPlugin({
    pluginId: 'client-boom',
    source: `
      window.__ModuleLoader__.load({
        id: 'client-boom',
        factory: () => ({ inject: [], apply() { throw new Error('dsh 插件挂了') } })
      })
    `,
    styles
  })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('dsh 插件挂了'), out.reason)
})

test('dsh 插件 require react + primitives + store：拿到的是真实现，不是 undefined', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const seen: string[] = []
  ;(globalThis as Record<string, unknown>).__seen = seen
  const out = await loadClientPlugin({
    pluginId: 'need-platform',
    source: `
      window.__ModuleLoader__.load({
        id: 'need-platform',
        factory: (require) => {
          var react = require('react')
          var jsx = require('react/jsx-runtime')
          var primitives = require('@deepseek-ai/dsh-client-ui-primitives')
          var store = require('@deepseek-ai/dsh-client-store')
          window.__seen.push(
            typeof react.createElement,
            typeof jsx.jsx,
            // 图标现在可能是真图标（lucide 的 forwardRef，typeof 是 'object'），
            // 也可能仍是占位函数 —— 两边都不是 undefined 就够（T-394 刀 G）。
            primitives.IconPlayOutlineRegular === undefined ? 'missing' : 'present',
            typeof primitives.writeClipboard,
            typeof store.defineStore
          )
          return { inject: [], apply() {} }
        }
      })
    `,
    styles
  })
  assert.equal(out.ok, true, out.ok ? '' : out.reason)
  assert.deepEqual(
    seen,
    ['function', 'function', 'present', 'function', 'function'],
    '任何一个 undefined，插件都会在 apply 前就炸掉'
  )
})

test('dsh 插件 require 未登记的包：报错要带平台清单', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const out = await loadClientPlugin({
    pluginId: 'need-unknown',
    source: `
      window.__ModuleLoader__.load({
        id: 'need-unknown',
        factory: (require) => { require('@deepseek-ai/nope'); return { inject: [], apply() {} } }
      })
    `,
    styles
  })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('@deepseek-ai/nope'), out.reason)
  assert.ok(out.reason.includes('壳提供的平台模块'), out.reason)
})

test('dsh 座位名：插件写 conversation.chat.turnTail，落到我们自己的座位', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const slotLedger = createSlotRegistry()
  const out = await loadClientPlugin({
    pluginId: 'dsh-slot-name',
    source: `
      window.__ModuleLoader__.load({
        id: 'dsh-slot-name',
        factory: () => ({
          inject: ['slots'],
          apply(ctx) {
            ctx.slots.register({ name: 'conversation.chat.turnTail', id: 'badge', order: 30 }, function Badge() { return null })
          }
        })
      })
    `,
    styles,
    slots: createSlotSeat({ registry: slotLedger, pluginId: 'dsh-slot-name' })
  })
  assert.equal(out.ok, true, out.ok ? '' : out.reason)
  if (!out.ok) return
  const landed = slotLedger.entries('message.bubble.tail')
  assert.equal(landed.length, 1, 'dsh 座位名没映射到我们的座位，等于插件白装')
  assert.equal(landed[0].pluginId, 'dsh-slot-name')
  assert.deepEqual(out.ledger, [{ slot: 'conversation.chat.turnTail', priority: 1 }])
})

test('dsh slots.inject：座位能映射就当场跑，返回的 dispose 可撤', async () => {
  const doc = fakeDocument()
  const styles = createPluginStyleRegistry(doc)
  const ran: string[] = []
  const tracked: Array<() => void> = []
  ;(globalThis as Record<string, unknown>).__injectRan = ran
  const out = await loadClientPlugin({
    pluginId: 'dsh-inject',
    source: `
      window.__ModuleLoader__.load({
        id: 'dsh-inject',
        factory: () => ({
          inject: ['slots'],
          apply(ctx) {
            ctx.slots.inject('conversation.chat.turnTail', () => {
              window.__injectRan.push('ran')
              return () => window.__injectRan.push('disposed')
            })
          }
        })
      })
    `,
    styles,
    slots: createSlotSeat({
      registry: createSlotRegistry(),
      pluginId: 'dsh-inject',
      trackDisposable: (dispose) => tracked.push(dispose)
    })
  })
  assert.equal(out.ok, true, out.ok ? '' : out.reason)
  if (!out.ok) return
  // 真实现的 inject 会把自己记进账本 —— 由 client-host 在卸载时统一撤。
  for (const dispose of tracked) dispose()
  assert.deepEqual(ran, ['ran', 'disposed'], 'inject 的 effect 没被跑，或卸载时没撤')
})

test('T-626-72：uiConversation.events.register 走门面，卸载时宿主代撤', async () => {
  const raw = createDshUiConversation()
  const out = await loadClientPlugin({
    pluginId: 'cheso-events',
    source: `
      return {
        name: 'cheso',
        inject: ['uiConversation'],
        apply(ctx) {
          ctx.uiConversation.events.register({ kind: 'cheso:preview', match: () => null })
        }
      }
    `,
    styles: createPluginStyleRegistry(fakeDocument()),
    services: { uiConversation: raw }
  })
  assert.equal(out.ok, true, out.ok ? '' : out.reason)
  if (!out.ok) return
  const events = (raw as Record<string, unknown>).events as { register: (d: unknown) => () => void }
  assert.throws(
    () => events.register({ kind: 'cheso:preview', match: () => null }),
    /already registered/
  )
  out.dispose()
  const dispose = events.register({ kind: 'cheso:preview', match: () => null })
  assert.equal(typeof dispose, 'function', '卸载时没代撤 events 注册，重装就被自己卡死')
  dispose()
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(`       ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.log(`plugin-client-host: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
