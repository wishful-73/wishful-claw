/*
 * T-390 刀 5 回归：启用清单驱动装载/卸载。
 *
 * 钉的是三条不变式 —— 重复同步不重装、禁用即卸载、失败只报一次。
 * 这三条错了不会报错，只会让插件「越用越怪」：主题闪、座位重复注册、
 * 或者一个坏插件让每次列表刷新都白跑一次求值。
 */

import assert from 'node:assert/strict'

import { createClientPluginLoader, type ClientPluginCandidate } from '../../src/renderer/src/lib/extensions/client-plugin-loader'
import { dispatchPluginEventsFrame } from '../../src/renderer/src/lib/extensions/plugin-events'
import type { PluginStyleRegistry } from '../../src/renderer/src/lib/plugins/style-registry'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 只要 `count` / `disposeAll` 的账本，够 client-host 用。 */
function fakeStyles(): PluginStyleRegistry {
  const counts = new Map<string, number>()
  return {
    insert(pluginId: string) {
      counts.set(pluginId, (counts.get(pluginId) ?? 0) + 1)
    },
    count(pluginId: string) {
      return counts.get(pluginId) ?? 0
    },
    disposeAll(pluginId: string) {
      counts.delete(pluginId)
    },
    dispose(pluginId: string) {
      counts.delete(pluginId)
    }
  } as unknown as PluginStyleRegistry
}

/** 真实产物的形状：脚本只注册工厂，apply 时打点。 */
function bundleFor(id: string): { ok: true; source: string } {
  return {
    ok: true,
    source: `
      window.__ModuleLoader__.load({
        id: ${JSON.stringify(id)},
        factory: () => ({
          inject: [],
          apply: async () => {
            window.__applyLog.push(${JSON.stringify(id)})
            return () => { window.__applyLog.push(${JSON.stringify(id)} + ':disposed') }
          }
        })
      })
    `
  }
}

function makeLoader(bundles: Record<string, { ok: true; source: string } | { ok: false; code: string; reason: string }>, log: string[]) {
  ;(globalThis as Record<string, unknown>).__applyLog = log
  return createClientPluginLoader({
    styles: fakeStyles(),
    fetchBundle: async (extensionId) => {
      const bundle = bundles[extensionId]
      return bundle ?? { ok: false, code: 'no-client-half', reason: '没有浏览器半' }
    }
  })
}

const enabled = (id: string): ClientPluginCandidate => ({ id, enabled: true })

test('重复同步不重装：apply 只跑一次', async () => {
  const log: string[] = []
  const loader = makeLoader({ a: bundleFor('a') }, log)
  const first = await loader.sync([enabled('a')])
  const second = await loader.sync([enabled('a')])
  assert.deepEqual(first.loaded, ['a'])
  assert.deepEqual(second.loaded, [], '第二遍不该再装一次')
  assert.deepEqual(log, ['a'], 'apply 被调了两次 = 主题会闪')
})

test('并发同步：同时进来两次也只装一次（座位重复注册那一条）', async () => {
  const log: string[] = []
  const loader = makeLoader({ a: bundleFor('a') }, log)
  // 不 await 第一次，直接发第二次 —— 就是启动时订阅回调与首次 sync 撞车的样子。
  const [first, second] = await Promise.all([loader.sync([enabled('a')]), loader.sync([enabled('a')])])
  assert.deepEqual(log, ['a'], 'apply 跑了两次 = 座位上会多出一份一模一样的条目')
  assert.equal(first.loaded.length + second.loaded.length, 1, '两次都装成功说明竞态没堵住')
  assert.deepEqual(loader.loadedIds(), ['a'])
})

test('禁用即卸载：disposer 被调、loadedIds 变空', async () => {
  const log: string[] = []
  const loader = makeLoader({ a: bundleFor('a') }, log)
  await loader.sync([enabled('a')])
  const out = await loader.sync([{ id: 'a', enabled: false }])
  assert.deepEqual(out.disposed, ['a'])
  assert.deepEqual(loader.loadedIds(), [])
  assert.deepEqual(log, ['a', 'a:disposed'])
})

test('清单里消失的插件也会被卸载', async () => {
  const log: string[] = []
  const loader = makeLoader({ a: bundleFor('a') }, log)
  await loader.sync([enabled('a')])
  const out = await loader.sync([])
  assert.deepEqual(out.disposed, ['a'])
})

test('没有浏览器半：算 skipped，不进 failed', async () => {
  const log: string[] = []
  const loader = makeLoader({}, log)
  const out = await loader.sync([enabled('pure-host')])
  assert.deepEqual(out.skipped, ['pure-host'])
  assert.deepEqual(out.failed, [])
  assert.deepEqual(loader.loadedIds(), [])
})

test('失败只报一次：坏插件不会每次同步都白跑一次求值', async () => {
  const log: string[] = []
  let fetches = 0
  ;(globalThis as Record<string, unknown>).__applyLog = log
  const loader = createClientPluginLoader({
    styles: fakeStyles(),
    fetchBundle: async () => {
      fetches += 1
      return {
        ok: true,
        source: `window.__ModuleLoader__.load({ id: 'boom', factory: () => ({ apply() { throw new Error('坏了') } }) })`
      }
    }
  })
  const first = await loader.sync([enabled('boom')])
  const second = await loader.sync([enabled('boom')])
  assert.equal(first.failed.length, 1)
  assert.match(first.failed[0].reason, /坏了/)
  assert.deepEqual(second.failed, [], '第二次不该再报同一个错')
  assert.equal(fetches, 1, '失败记忆失效，每次同步都去拉源码求值')
})

test('forget 之后可以重试（重装插件的场景）', async () => {
  const log: string[] = []
  let attempt = 0
  ;(globalThis as Record<string, unknown>).__applyLog = log
  const loader = createClientPluginLoader({
    styles: fakeStyles(),
    fetchBundle: async () => {
      attempt += 1
      const body = attempt === 1 ? `throw new Error('第一次坏了')` : `window.__applyLog.push('ok')`
      return {
        ok: true,
        source: `window.__ModuleLoader__.load({ id: 'retry', factory: () => ({ apply() { ${body} } }) })`
      }
    }
  })
  await loader.sync([enabled('retry')])
  loader.forget('retry')
  const out = await loader.sync([enabled('retry')])
  assert.deepEqual(out.loaded, ['retry'])
  assert.deepEqual(log, ['ok'])
})

test('T-484：主包导出进平台表，兄弟半装得起来；卸载逆序撤（兄弟 → 主包 → 平台表）', async () => {
  const log: string[] = []
  ;(globalThis as Record<string, unknown>).__applyLog = log
  const loader = createClientPluginLoader({
    styles: fakeStyles(),
    fetchBundle: async (extensionId) => {
      if (extensionId !== 'we') return { ok: false, code: 'no-client-half', reason: '没有浏览器半' }
      return {
        ok: true,
        packageName: 'we-main',
        // 主包：导出上挂着子包要的键集（壁纸引擎的 71 个 getter 就是这个形状）。
        source: `
          window.__ModuleLoader__.load({
            id: 'we-main',
            factory: () => {
              window.__applyLog.push('main')
              return {
                inject: [],
                hostBridgeKeys: ['registerPanelSection', 'weT'],
                apply: async () => () => { window.__applyLog.push('main:disposed') }
              }
            }
          })
        `,
        // 子包：**求值期**就 require 主包（真插件正是这样注册页签的，apply 空转）。
        siblings: [
          {
            packageName: 'we-sib',
            source: `
              window.__ModuleLoader__.load({
                id: 'we-sib',
                factory: (require) => {
                  const host = require('we-main')
                  window.__applyLog.push('sib:' + host.hostBridgeKeys.join('+'))
                  return { inject: [], apply: async () => () => { window.__applyLog.push('sib:disposed') } }
                }
              })
            `
          }
        ]
      }
    }
  })

  const out = await loader.sync([enabled('we')])
  assert.deepEqual(out.loaded, ['we'], '兄弟半出问题不该把整个扩展判成失败')
  assert.deepEqual(
    log,
    ['main', 'sib:registerPanelSection+weT'],
    '子包 require(主包名) 拿不到导出 = 整页注册不上去（T-484 的核心）'
  )

  await loader.sync([{ id: 'we', enabled: false }])
  assert.deepEqual(
    log,
    ['main', 'sib:registerPanelSection+weT', 'sib:disposed', 'main:disposed'],
    '先撤兄弟再撤主包 —— 反过来兄弟的注册表已经没了'
  )

  // 重新启用：平台表那份登记撤过，主包会重新登记一遍，子包照样 require 得到。
  const again = await loader.sync([enabled('we')])
  assert.deepEqual(again.loaded, ['we'])
  assert.deepEqual(log.slice(4), ['main', 'sib:registerPanelSection+weT'])
})

test('T-490：一条插件取源码失败，不连累其余插件，也不重复重试', async () => {
  const log: string[] = []
  ;(globalThis as Record<string, unknown>).__applyLog = log
  const loadCalls: string[] = []
  const failures: string[] = []
  const loader = createClientPluginLoader({
    styles: fakeStyles(),
    fetchBundle: async (extensionId) => {
      loadCalls.push(extensionId)
      if (extensionId === 'bad') throw new Error('IPC 掉了')
      return bundleFor(extensionId)
    },
    onFailure: (failure) => failures.push(failure.extensionId)
  })

  const out = await loader.sync([enabled('bad'), enabled('good')])
  assert.deepEqual(out.loaded, ['good'], '坏插件后面那个仍要装上')
  assert.equal(out.failed.length, 1, '坏插件要进失败账，不能静默消失')
  assert.equal(out.failed[0].extensionId, 'bad')
  assert.match(out.failed[0].reason, /IPC 掉了/)
  assert.deepEqual(failures, ['bad'], 'onFailure 要收到这条失败')

  loadCalls.length = 0
  const again = await loader.sync([enabled('bad'), enabled('good')])
  assert.deepEqual(loadCalls, [], '失败只报一次：已在册 / 已判死的都不重试')
  assert.deepEqual(again.failed, [])
})

test('T-694：graph 帧驱动 sync（baseline 后新增插件只装一次，同一份图重复送不重装）', async () => {
  const log: string[] = []
  const loader = makeLoader({ a: bundleFor('a'), b: bundleFor('b') }, log)
  const sink = {
    sync: (candidates: ClientPluginCandidate[]) => loader.sync(candidates),
    reload: (extensionId: string) => loader.reload(extensionId)
  }
  const enabledOf = (): boolean => true

  const baseline = { rev: '1', entries: [{ id: 'pkg-a', extensionId: 'a', rev: 'r1' }] }
  assert.equal(
    await dispatchPluginEventsFrame({ type: 'graph', graph: baseline }, sink, enabledOf),
    'sync'
  )
  assert.deepEqual(loader.loadedIds(), ['a'])

  const grown = {
    rev: '2',
    entries: [
      { id: 'pkg-a', extensionId: 'a', rev: 'r1' },
      { id: 'pkg-b', extensionId: 'b', rev: 'r2' }
    ]
  }
  await dispatchPluginEventsFrame({ type: 'graph', graph: grown }, sink, enabledOf)
  assert.deepEqual(log, ['a', 'b'], '新增的那条才装，已有的不重装')

  await dispatchPluginEventsFrame({ type: 'graph', graph: grown }, sink, enabledOf)
  assert.deepEqual(log, ['a', 'b'], '同一份图重复送达不得再 apply')
  assert.deepEqual(loader.loadedIds().sort(), ['a', 'b'])
})

test('T-694：rebuilt 帧只重载那一条（旧实例 disposed、新实例装一次；停用的不动）', async () => {
  const log: string[] = []
  const loader = makeLoader({ a: bundleFor('a'), b: bundleFor('b') }, log)
  const sink = {
    sync: (candidates: ClientPluginCandidate[]) => loader.sync(candidates),
    reload: (extensionId: string) => loader.reload(extensionId)
  }
  await loader.sync([enabled('a'), enabled('b')])

  const route = await dispatchPluginEventsFrame(
    { type: 'rebuilt', extensionId: 'a', rev: 'r2' },
    sink,
    () => true
  )
  assert.equal(route, 'reload')
  assert.deepEqual(log, ['a', 'b', 'a:disposed', 'a'], '只动 a：b 不得跟着闪')
  assert.deepEqual(loader.loadedIds().sort(), ['a', 'b'])

  const before = log.length
  const ignored = await dispatchPluginEventsFrame(
    { type: 'rebuilt', extensionId: 'a', rev: 'r3' },
    sink,
    (id: string) => id !== 'a'
  )
  assert.equal(ignored, 'ignored')
  assert.equal(log.length, before, '停用中的插件不该被 rebuilt 帧拉起来')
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
  console.log(`client-plugin-loader: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
