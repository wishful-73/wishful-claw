/*
 * T-385 刀 2 回归：浏览器半求值通道。
 *
 * 钉的是「失败必须折成结果、不能上抛」这一条 —— 一个插件写坏了，
 * 面板要能同时显示「这个坏了」和「其它还在跑」；抛出去就只剩整条加载链一起死。
 *
 * 同时钉符号面收窄：定时器/网络/require 被收走之后必须报「该去哪」，
 * 而不是让作者看到一句 `setTimeout is not a function` 去瞎试。
 */

import assert from 'node:assert/strict'

import {
  evaluateClientHalf,
  isClientPlugin,
  type ClientSymbolSeat
} from '../../src/renderer/src/lib/extensions/client-runner'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

test('对象式插件：能求值、拿到 apply', async () => {
  const out = await evaluateClientHalf({
    pluginId: 'p1',
    source: 'return { name: "demo", inject: [], apply(ctx) { return ctx } }'
  })
  assert.equal(out.ok, true)
  if (!out.ok) return
  assert.equal(out.pluginId, 'p1')
  assert.equal(isClientPlugin(out.plugin), true)
})

test('函数式插件：直接 return (ctx) => …', async () => {
  const out = await evaluateClientHalf({
    pluginId: 'p2',
    source: 'return (ctx) => ctx'
  })
  assert.equal(out.ok, true)
})

test('漏了 return：报错要点名这个最常见的错法', async () => {
  const out = await evaluateClientHalf({ pluginId: 'p3', source: 'const a = 1' })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('undefined'), out.reason)
  assert.ok(out.reason.includes('return'), out.reason)
})

test('返回了不是插件的东西：失败但带 pluginId', async () => {
  const out = await evaluateClientHalf({ pluginId: 'p4', source: 'return 42' })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.equal(out.pluginId, 'p4')
  assert.ok(out.reason.includes('必须 return 一个插件'), out.reason)
})

test('语法错：不上抛，说明是纯 JS（无 JSX/TS）', async () => {
  const out = await evaluateClientHalf({ pluginId: 'p5', source: 'return <div />' })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('解析失败'), out.reason)
  assert.ok(out.reason.includes('React.createElement'), out.reason)
})

test('插件抛异常：原因原样带回', async () => {
  const out = await evaluateClientHalf({
    pluginId: 'p6',
    source: 'throw new Error("插件自己炸了")'
  })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('插件自己炸了'), out.reason)
})

test('超时：不把加载流程永久挂住', async () => {
  const out = await evaluateClientHalf({
    pluginId: 'p7',
    source: 'await new Promise(() => {})',
    timeoutMs: 60
  })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('60ms'), out.reason)
})

test('定时器被收走：报错要指路到 ctx.timer', async () => {
  const out = await evaluateClientHalf({
    pluginId: 'p8',
    source: 'setTimeout(() => {}, 1); return (ctx) => ctx'
  })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('setTimeout'), out.reason)
  assert.ok(out.reason.includes('timer'), out.reason)
})

test('网络被收走：报错指路到 host.call', async () => {
  const out = await evaluateClientHalf({
    pluginId: 'p9',
    source: 'await fetch("https://example.com"); return (ctx) => ctx'
  })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('host.call'), out.reason)
})

test('console.error 镜像进加载报告，普通 log 不镜像', async () => {
  const notes: string[] = []
  const out = await evaluateClientHalf({
    pluginId: 'p10',
    source: 'console.log("普通输出"); console.error("坏了", "两次"); return (ctx) => ctx',
    onError: (message) => notes.push(message)
  })
  assert.equal(out.ok, true)
  assert.equal(notes.length, 1)
  assert.ok(notes[0].includes('坏了 两次'), notes[0])
})

test('styles 座位把来源钉死成当前 pluginId', async () => {
  const seen: Array<[string, string]> = []
  const seat: ClientSymbolSeat = {
    styles: {
      insert: (css: string) => {
        seen.push(['p11', css])
        return () => undefined
      }
    }
  }
  const out = await evaluateClientHalf({
    pluginId: 'p11',
    source: 'styles.insert(".x{color:red}"); return (ctx) => ctx',
    seat
  })
  assert.equal(out.ok, true)
  assert.deepEqual(seen, [['p11', '.x{color:red}']])
})

test('host 未接线时调用要报得明白，而不是 undefined is not a function', async () => {
  const out = await evaluateClientHalf({
    pluginId: 'p12',
    source: 'await host.call("ping"); return (ctx) => ctx'
  })
  assert.equal(out.ok, false)
  if (out.ok) return
  assert.ok(out.reason.includes('host.call 未接线'), out.reason)
})

test('isClientPlugin：三种常见形状', () => {
  assert.equal(isClientPlugin(() => undefined), true)
  assert.equal(isClientPlugin({ apply: () => undefined }), true)
  assert.equal(isClientPlugin({ name: 'x' }), false)
  assert.equal(isClientPlugin(null), false)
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

  console.log(`plugin-client-runner: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
