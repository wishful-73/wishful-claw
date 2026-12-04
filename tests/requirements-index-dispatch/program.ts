/*
 * T-582 回归：待验收必须分清「谁验得了」。
 *
 * 现场（老大 2026-12-04 10:09）：「561 这种东西不是人干的，你确定是要我验么？」
 * —— 一条 `node scripts/probe-install-sandbox.mjs --run …` 就能跑完的探针，
 * 被写成「等老大在场」，挂了一整天。
 *
 * 钉三件事：
 *   1. 状态行写了「验：agent」⇒ agent；写了「验：老大」⇒ boss；
 *   2. 只写「待真机验收」不写谁验 ⇒ unknown —— **不静默当成人眼验收**，也不自动当 agent 跑；
 *   3. 加了「谁验」不改归类：「待验收」仍然是 waiting。
 *
 * 跑法：CJS bundle。`scripts/requirements-index.mjs` 的生成入口守在
 * `if (import.meta.main)` 后面，CJS 下它必然为空 —— 正是要的：import 纯函数时
 * 不去重写 `docs/REQUIREMENTS.md`。esbuild 那条 warning 是预期的，脚本里已静音。
 */
import assert from 'node:assert/strict'

import { classify, pickVerifyBy } from '../../scripts/requirements-index.mjs'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

test('「验：agent」认成 agent（带命令时也认）', () => {
  assert.equal(pickVerifyBy('🎬 待验收（验：agent，node scripts/x.mjs）'), 'agent')
  assert.equal(pickVerifyBy('⏳ 待验收 · 验: agent'), 'agent')
})

test('「验：老大」认成 boss', () => {
  assert.equal(pickVerifyBy('🎬 待验收（验：老大，看安装器边框）'), 'boss')
  assert.equal(pickVerifyBy('⏳ 待验收 · 验:老大'), 'boss')
})

test('不写谁验 ⇒ unknown，不静默当成人眼验收', () => {
  assert.equal(pickVerifyBy('⏳ 待验收 / 待真机验收'), 'unknown')
  assert.equal(pickVerifyBy(''), 'unknown')
  assert.equal(pickVerifyBy(null), 'unknown')
})

test('「验」字出现但不指向任何一方 ⇒ unknown（不瞎猜）', () => {
  assert.equal(pickVerifyBy('⏳ 待验收，验收细节还没想清'), 'unknown')
})

test('加「谁验」不改归类：待验收仍然是 waiting', () => {
  assert.equal(classify('⏳ 待验收（验：agent）'), 'waiting')
  assert.equal(classify('⏳ 待验收（验：老大）'), 'waiting')
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`ok - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`not ok - ${name}\n${error instanceof Error ? error.stack : error}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed} 组断言失败`)
  process.exit(1)
}
console.log(`requirements-index dispatch checks passed (${tests.length} assertions).`)
