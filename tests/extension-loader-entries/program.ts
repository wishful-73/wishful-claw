/*
 * T-423 回归：`loader.entries()` 只读视图。
 *
 * 病根：`dshmarket` 的 host 半第一句是 `ctx.inject(['webServer','loader'], …)`，
 * cordis 的服务不齐就永不回调 —— 我们只有 `webServer`，所以市场插件装进来也不 apply、
 * 不注册路由、不画界面。全 `lib/` 只消费 `loader.entries()` 一种形态（只读遍历，零写操作），
 * 所以这一刀只需补一个读数口。
 *
 * 钉五件事：
 *   1. 服务名单含 `loader`，且 `provideHostServices()` 真的 provide 了；
 *   2. `entries()` 返回已装扩展，每项有 `options.id` / `options.name` / `fiber` 键；
 *   3. 新装条目**不重启**也看得见（每次调用重算，不是启动快照）；
 *   4. `id` 为 number 时原样透传（上游 #1071：YAML `id: 1` 到 loader 是数字）；
 *   5. 坏清单只丢那一条，不许把整张表拖空。
 *
 * 数据目录用 `WISHFULCLAW_DATA_DIR` 指到临时目录，不碰真机数据。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HOST_PROVIDED_SERVICES,
  loaderEntries,
  provideGlobalHostServices,
  type LoaderEntryView
} from '../../src/host/extensions/extension-service-stubs'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

const DATA_DIR_ENV = 'WISHFULCLAW_DATA_DIR'
const previousDataDir = process.env[DATA_DIR_ENV]
const sandbox = mkdtempSync(join(tmpdir(), 'wc-loader-entries-'))
process.env[DATA_DIR_ENV] = sandbox
const extensionsRoot = join(sandbox, 'extensions')

/** 摆一个已装扩展：目录名 + 清单内容。 */
function placeExtension(dir: string, manifest: Record<string, unknown>): void {
  const target = join(extensionsRoot, dir)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'extension.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

function resetExtensions(): void {
  rmSync(extensionsRoot, { recursive: true, force: true })
  mkdirSync(extensionsRoot, { recursive: true })
}

resetExtensions()

test('服务名单含 loader，且全局宿服务入口真的 provide 了它（T-510 刀二）', () => {
  assert.ok(HOST_PROVIDED_SERVICES.includes('loader'), 'HOST_PROVIDED_SERVICES 缺 loader')

  // T-510 刀二：`loader` 从「桥条目 per-extension」改成「共享容器全局一份」——
  // 条目直指插件本体后（T-511 刀三），插件条目继承不到桥 ctx 的东西。
  const services = new Map<string, unknown>()
  const provided = provideGlobalHostServices(
    { provide: (name, value) => services.set(name, value) },
    { isActive: () => true, setEnabled: async () => undefined }
  )

  assert.ok(provided.includes('loader'), 'provideGlobalHostServices 返回值缺 loader')
  const loader = services.get('loader') as { entries?: unknown } | undefined
  assert.equal(typeof loader?.entries, 'function', 'loader.entries 不是函数')
})

test('entries() 返回已装扩展，每项有 options.id/name 与 fiber 键', () => {
  resetExtensions()
  placeExtension('dsh-agent-plugins-market', {
    schemaVersion: 1,
    id: 'dsh-agent-plugins-market',
    name: '@deepseek-ai/dsh-agent-plugins-market',
    version: '1.73.23'
  })

  const entries = loaderEntries(() => true)
  assert.equal(entries.length, 1)

  const entry = entries[0] as LoaderEntryView
  assert.equal(entry.options.id, 'dsh-agent-plugins-market')
  assert.equal(entry.options.name, '@deepseek-ai/dsh-agent-plugins-market')
  assert.ok('fiber' in entry, '条目缺 fiber 键（dshmarket 用它判挂没挂上）')
})

test('每次调用重算 —— 新装条目不用重启就能看见', () => {
  resetExtensions()
  placeExtension('first', { id: 'first', name: 'dsh-first' })
  assert.equal(loaderEntries(() => true).length, 1)

  placeExtension('second', { id: 'second', name: 'dsh-second' })
  const after = loaderEntries(() => true).map((entry) => entry.options.id)
  assert.deepEqual(after, ['first', 'second'])
})

test('id 为 number 时原样透传（上游 #1071）', () => {
  resetExtensions()
  placeExtension('numeric', { id: 1, name: 'dsh-numeric' })

  const entry = loaderEntries(() => true)[0] as LoaderEntryView
  assert.equal(entry.options.id, 1)
  assert.equal(typeof entry.options.id, 'number')
  // name 仍是字符串 —— dshmarket 会拿它做包名匹配
  assert.equal(entry.options.name, 'dsh-numeric')
})

test('顺序稳定：按 id 排序，与目录枚举顺序无关', () => {
  resetExtensions()
  placeExtension('zeta', { id: 'zeta', name: 'dsh-zeta' })
  placeExtension('alpha', { id: 'alpha', name: 'dsh-alpha' })
  placeExtension('mid', { id: 'mid', name: 'dsh-mid' })

  const ids = loaderEntries(() => true).map((entry) => entry.options.id)
  assert.deepEqual(ids, ['alpha', 'mid', 'zeta'])
})

test('坏清单只丢那一条，同一批里正常的照旧返回', () => {
  resetExtensions()
  placeExtension('good', { id: 'good', name: 'dsh-good' })
  const broken = join(extensionsRoot, 'broken')
  mkdirSync(broken, { recursive: true })
  writeFileSync(join(broken, 'extension.json'), '{ 这不是 JSON', 'utf8')

  const ids = loaderEntries(() => true).map((entry) => entry.options.id)
  assert.deepEqual(ids, ['good'])
})

test('isActive 为假时 fiber 是 undefined，为真时是真值', () => {
  resetExtensions()
  placeExtension('plug', { id: 'plug', name: 'dsh-plug' })

  assert.equal(loaderEntries(() => false)[0].fiber, undefined)
  assert.notEqual(loaderEntries(() => true)[0].fiber, undefined)
})

test('目录里没有 extension.json 的条目不算已装扩展', () => {
  resetExtensions()
  mkdirSync(join(extensionsRoot, 'half-installed'), { recursive: true })
  assert.equal(loaderEntries(() => true).length, 0)
})

// ── T-461：市场停用走的是 entry.update，fiber 还必须是活的 ──────────────

test('没有 setEnabled 时 update 明确抛错（不许再「静默成功」）', async () => {
  resetExtensions()
  placeExtension('plug', { id: 'plug', name: 'dsh-plug' })

  const entry = loaderEntries(() => true)[0]
  await assert.rejects(() => entry.update({ disabled: true }), /启停能力/)
})

test('update({disabled:true}) 把 enabled=false 交给宿主，fiber 当场变 undefined', async () => {
  resetExtensions()
  placeExtension('plug', { id: 'plug', name: 'dsh-plug' })

  // 宿主侧的真相用这个闭包模拟：setEnabled 改它，isActive 读它。
  let live = true
  const calls: Array<[string, boolean]> = []
  const entry = loaderEntries(
    () => live,
    async (id, enabled) => {
      calls.push([id, enabled])
      live = enabled
    }
  )[0]

  assert.notEqual(entry.fiber, undefined)
  await entry.update({ disabled: true }, false, true)

  assert.deepEqual(calls, [['plug', false]])
  // 关键：同一个 entry 对象上再读，必须是「已停」—— 这是市场判断成功与否的唯一依据。
  assert.equal(entry.fiber, undefined)
  assert.equal(entry.options.disabled, true)
})

test('update 不给 disabled 字段 = 启用；回滚路径（options.disabled 读回）也对得上', async () => {
  resetExtensions()
  placeExtension('plug', { id: 'plug', name: 'dsh-plug' })

  let live = false
  const entry = loaderEntries(
    () => live,
    async (_id, enabled) => {
      live = enabled
    }
  )[0]

  assert.equal(entry.options.disabled, true)
  await entry.update({}, false, true)
  assert.notEqual(entry.fiber, undefined)
  assert.equal(entry.options.disabled, false)
})

// T-461：有用例是 async，而打包目标是 cjs（不支持 top-level await），
// 所以整段包进 `main()`。
async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      // 用例可能是 async（T-461 的 entry.update）—— 一律 await，串行跑。
      await run()
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(`       ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  rmSync(sandbox, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env[DATA_DIR_ENV]
  else process.env[DATA_DIR_ENV] = previousDataDir

  console.log(`extension-loader-entries: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
