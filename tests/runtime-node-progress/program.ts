/*
 * T-550 回归：progress 事件不许把 `running` 冲掉。
 *
 * 现场（老大 2026-12-02）：「点击安装 本身属于进度阶段依然显示安装，点击后会短暂显示进度
 * 然后又是安装」。
 *
 * 病根：壳侧 `runtime_job.rs` 的 progress payload 只带 stage/version/received/total/message，
 * **不带 running**（running 由 begin / finish 决定）。渲染层以前把 payload 整体当 job，
 * `undefined === true` 得到 false，于是 begin() 刚置好的 running:true 被紧跟着的
 * `set_stage("resolving")` 覆盖 —— 按钮从「准备中」退回「一键准备」。
 *
 * 钉四件事：
 *   1. payload 不带 running 时，沿用上一份的 running（核心）；
 *   2. 快照为空时收到进度 = 有任务在跑，running 默认 true；
 *   3. payload 将来真带了 running，以它为准；
 *   4. 进度字段照常更新，缺字段不覆盖旧值。
 */
import assert from 'node:assert/strict'

import { mergeProgressJob, type RuntimeJobLike } from '../../src/renderer/src/lib/runtime/job-progress'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

function job(patch: Partial<RuntimeJobLike> = {}): RuntimeJobLike {
  return {
    running: true,
    stage: 'downloading',
    version: '',
    received: 10,
    total: 100,
    message: '',
    ...patch
  }
}

test('progress 不带 running：沿用上一份的 true，不许退回按钮态', () => {
  // 这就是现场那一条：壳侧 resolving 事件长这样，没有 running。
  const out = mergeProgressJob(job({ running: true }), {
    stage: 'resolving',
    version: '',
    received: 0,
    total: 0,
    message: ''
  })
  assert.equal(out.running, true)
})

test('上一份 running:false 时也不凭空缺改回 true（保持事实，不猜）', () => {
  const out = mergeProgressJob(job({ running: false }), { stage: 'error', message: '下载失败' })
  assert.equal(out.running, false)
})

test('快照为空时收到进度 = 有任务在跑，running 默认 true', () => {
  const out = mergeProgressJob(null, { stage: 'resolving', received: 0, total: 0 })
  assert.equal(out.running, true)
  assert.equal(out.stage, 'resolving')
})

test('payload 显式带 running 时以它为准（壳侧将来改口径不用改这里）', () => {
  const out = mergeProgressJob(job({ running: true }), { stage: 'done', running: false })
  assert.equal(out.running, false)
})

test('进度字段照常更新', () => {
  const out = mergeProgressJob(job(), {
    stage: 'downloading',
    version: '22.11.0',
    received: 42,
    total: 87,
    message: '正在下载'
  })
  assert.equal(out.stage, 'downloading')
  assert.equal(out.version, '22.11.0')
  assert.equal(out.received, 42)
  assert.equal(out.total, 87)
  assert.equal(out.message, '正在下载')
})

test('payload 缺字段时保留旧值，不被冲成空', () => {
  const out = mergeProgressJob(job({ received: 50, total: 200, message: '半路' }), { stage: 'extracting' })
  assert.equal(out.stage, 'extracting')
  assert.equal(out.received, 50)
  assert.equal(out.total, 200)
  assert.equal(out.message, '半路')
})

test('payload 不是对象时当作没有进度，快照原样保留', () => {
  const before = job()
  const out = mergeProgressJob(before, null)
  assert.deepEqual(out, before)
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log(`runtime-node-progress: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
