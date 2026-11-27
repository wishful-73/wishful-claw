/*
 * T-481 刀 2 回归：`install-sync` 的编排契约。
 *
 * 这一层没有进程、没有 npm、没有窗口 —— 它唯一的职责是**顺序与各自的报错**。
 * 但错在这里代价很高：
 *   - 装失败还接着启用 → `extensions.json` 里多一条指向空目录的启用项，启动时炸；
 *   - 启用失败就整个抛掉 → agent 只看到一句「失败」，其实是装好了没启用，白装一遍；
 *   - 重载失败连启用结果一起丢 → 明明写进去了，agent 却以为没写；
 *   - 空 spec 的返回少几个键 → 工具调用方按 schema 读字段时读空。
 * 所以四条路径 + 两种「一半成功」全走一遍。
 */

import assert from 'node:assert/strict'

import { runInstallSync, type InstallSyncDeps } from '../../src/host/extensions/extension-install-sync'
import type { InstallProgress } from '../../src/host/extensions/install-runner'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

interface Harness {
  deps: InstallSyncDeps
  calls: string[]
  enableArgs: Array<{ id: string; enabled: boolean }>
  specs: string[]
}

function harness(options: {
  install?: (requestId: string, spec: string) => Promise<InstallProgress>
  enableThrows?: string
  reloadThrows?: string
  tools?: string[]
}): Harness {
  const calls: string[] = []
  const enableArgs: Array<{ id: string; enabled: boolean }> = []
  const specs: string[] = []
  const deps: InstallSyncDeps = {
    startInstall: (requestId, spec) => {
      calls.push('install')
      specs.push(spec)
      return options.install
        ? options.install(requestId, spec)
        : Promise.resolve({ requestId, extensionId: 'dsh-todo', spec, phase: 'done', addedPackages: 2 })
    },
    setExtensionEnabled: (id, enabled) => {
      calls.push('enable')
      enableArgs.push({ id, enabled })
      if (options.enableThrows) throw new Error(options.enableThrows)
    },
    reload: (id) => {
      calls.push('reload')
      assert.equal(id, 'dsh-todo', 'reload 必须拿装出来的 extensionId，不是 spec')
      if (options.reloadThrows) return Promise.reject(new Error(options.reloadThrows))
      return Promise.resolve((options.tools ?? ['todo_add', 'todo_list']).map((name) => ({ name })))
    },
    newRequestId: () => 'req-auto'
  }
  return { deps, calls, enableArgs, specs }
}

test('空 spec：不碰安装器，四条处置键齐全（调用方不必判断键在不在）', async () => {
  const h = harness({})
  const result = await runInstallSync({}, h.deps)
  assert.equal(result.phase, 'failed')
  assert.match(result.error ?? '', /四个键都是空的/)
  assert.deepEqual(h.calls, [], '没 spec 就不该调 install')
  assert.equal(result.enabled, false)
  assert.equal(result.reloaded, false)
  assert.deepEqual(result.tools, [])
  assert.equal(result.requestId, 'req-auto')
})

test('成功：装 → 启用 → 重载，工具名带出', async () => {
  const h = harness({})
  const result = await runInstallSync({ path: 'D:\\plugins\\dsh-todo' }, h.deps)
  assert.equal(result.phase, 'done')
  assert.equal(result.extensionId, 'dsh-todo')
  assert.deepEqual(h.calls, ['install', 'enable', 'reload'], '顺序不能变：没装上就无从启用')
  assert.deepEqual(h.enableArgs, [{ id: 'dsh-todo', enabled: true }])
  assert.equal(result.enabled, true)
  assert.equal(result.reloaded, true)
  assert.deepEqual(result.tools, ['todo_add', 'todo_list'])
  assert.equal(result.addedPackages, 2)
})

test('path 键与 spec 键等价（agent 传目录时不会因为键名不同被拒）', async () => {
  const h = harness({})
  await runInstallSync({ path: '  D:\\plugins\\dsh-todo  ' }, h.deps)
  assert.deepEqual(h.specs, ['D:\\plugins\\dsh-todo'], '两端空白要抹掉')
})

test('装失败：原样回 failed，绝不往下走启用', async () => {
  const h = harness({
    install: (requestId, spec) =>
      Promise.resolve({ requestId, extensionId: '', spec, phase: 'failed', note: 'npm 退出码 1', error: 'E404' })
  })
  const result = await runInstallSync({ spec: 'dsh-nope' }, h.deps)
  assert.equal(result.phase, 'failed')
  assert.equal(result.error, 'E404')
  assert.deepEqual(h.calls, ['install'], '失败后不能启用也不能重载')
  assert.equal(result.enabled, false)
  assert.deepEqual(result.tools, [])
})

test('装好了却没 id：同样不启用（没有 id 就写不进 extensions.json）', async () => {
  const h = harness({
    install: (requestId, spec) => Promise.resolve({ requestId, extensionId: '', spec, phase: 'done' })
  })
  const result = await runInstallSync({ spec: 'dsh-odd' }, h.deps)
  assert.deepEqual(h.calls, ['install'])
  assert.equal(result.enabled, false)
})

test('enable:false：只装不启用，但照样重载（能看到工具）', async () => {
  const h = harness({})
  const result = await runInstallSync({ spec: 'dsh-todo', enable: false }, h.deps)
  assert.deepEqual(h.calls, ['install', 'reload'])
  assert.equal(result.enabled, false)
  assert.equal(result.reloaded, true)
})

test('启用抛错：enableError 说清原因，重载仍要做（那时插件已在却未启用，诊断靠它）', async () => {
  const h = harness({ enableThrows: 'extensions.json 读不出来' })
  const result = await runInstallSync({ spec: 'dsh-todo' }, h.deps)
  assert.equal(result.phase, 'done', '装是成功的，不该被启用失败改写')
  assert.equal(result.enabled, false)
  assert.equal(result.enableError, 'extensions.json 读不出来')
  assert.deepEqual(h.calls, ['install', 'enable', 'reload'])
})

test('重载抛错：reloadError 有值，启用结果不被抹掉', async () => {
  const h = harness({ reloadThrows: 'host 半 apply 抛了' })
  const result = await runInstallSync({ spec: 'dsh-todo' }, h.deps)
  assert.equal(result.enabled, true)
  assert.equal(result.reloaded, false)
  assert.equal(result.reloadError, 'host 半 apply 抛了')
  assert.deepEqual(result.tools, [])
})

test('安装器意外抛出：收成一句 failed，不把异常漏给工具调用', async () => {
  const h = harness({ install: () => Promise.reject(new Error('spawn EINVAL')) })
  const result = await runInstallSync({ spec: 'dsh-todo' }, h.deps)
  assert.equal(result.phase, 'failed')
  assert.equal(result.error, 'spawn EINVAL')
  assert.equal(result.note, '安装过程异常退出')
  assert.deepEqual(h.calls, ['install'])
})

test('requestId 显式给了就用给的（前端按它过滤进度广播）', async () => {
  const h = harness({})
  const result = await runInstallSync({ spec: 'dsh-todo', requestId: 'req-7' }, h.deps)
  assert.equal(result.requestId, 'req-7')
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

  console.log(`extension-install-sync: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
