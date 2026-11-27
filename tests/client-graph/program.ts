/*
 * T-424 回归：客户端引导图（`WebBootGraph`）算得对不对。
 *
 * 病根：`__ModuleLoader__` 只有消费端（`load({id, factory})`），没人扫 `dsh.client`、
 * 没人排序、没人组装。于是插件装进来了，界面永远不出来。
 *
 * 钉七件事（对应单据判据 1~7）：
 *   1. 声明了 `dsh.client` 的包进图，id 是**包名**（require 按它解析，不是显示名）；
 *   2. 没声明的包不进图；
 *   3. 被 `inject` 的包排在依赖它的包前面；
 *   4. 产物缺失只跳过那一行，其它行照常；
 *   5. 成环被检出并给出理由，不是栈溢出、也不拖垮整张图；
 *   6. 产物变化 → rev 变；没变化 → rev 稳定；
 *   7. 基线模块（react 等）不进 external。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BASELINE_MODULES,
  buildWebBootGraph,
  clientAssetPath,
  clientAssetUrl
} from '../../src/host/extensions/client-graph'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

const sandbox = mkdtempSync(join(tmpdir(), 'wc-client-graph-'))

function reset(): string {
  const root = join(sandbox, `case-${String(Date.now())}-${String(Math.random()).slice(2, 7)}`)
  mkdirSync(root, { recursive: true })
  return root
}

interface FixtureOptions {
  id: string
  pkg: string
  inject?: string[]
  platform?: string | string[]
  /** 不写产物文件（制造「声明了但没有产物」）。 */
  noArtifact?: boolean
  /** 只写清单，不写 dsh.client。 */
  hostOnly?: boolean
}

function place(root: string, options: FixtureOptions): void {
  const dir = join(root, options.id)
  const artifactRel = `node_modules/${options.pkg}/client/client.js`
  mkdirSync(join(dir, 'node_modules', ...options.pkg.split('/'), 'client'), { recursive: true })
  if (options.noArtifact !== true) {
    writeFileSync(join(dir, artifactRel), 'window.__ModuleLoader__.load({id:"x",factory(){}})', 'utf8')
  }

  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    id: options.id,
    // 显示名故意与包名不同：id 必须取包名，不能取这个
    name: `${options.id} 的显示名`,
    version: '1.0.0',
    ...(options.hostOnly === true
      ? {}
      : {
          dshClientEntry: `./${artifactRel}`,
          dshClient: {
            inject: options.inject ?? [],
            ...(options.platform === undefined ? {} : { platform: options.platform })
          }
        })
  }
  writeFileSync(join(dir, 'extension.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

test('声明了 dsh.client 的包进图，且 id 是包名而不是显示名', () => {
  const root = reset()
  place(root, { id: 'dsh-agent-plugins-market', pkg: 'dsh-agent-plugins-market', inject: ['react'] })

  const graph = buildWebBootGraph(root)
  assert.equal(graph.entries.length, 1)
  assert.equal(graph.entries[0].id, 'dsh-agent-plugins-market')
  assert.equal(graph.entries[0].url, clientAssetUrl('dsh-agent-plugins-market'))
})

test('没声明 dsh.client 的包不进图', () => {
  const root = reset()
  place(root, { id: 'host-only', pkg: 'dsh-tool-fs', hostOnly: true })
  place(root, { id: 'with-client', pkg: 'dsh-client-a', inject: [] })

  const ids = buildWebBootGraph(root).entries.map((entry) => entry.id)
  assert.deepEqual(ids, ['dsh-client-a'])
})

test('依赖边排序：被 inject 的包行在前面', () => {
  const root = reset()
  place(root, { id: 'aaa-consumer', pkg: 'dsh-consumer', inject: ['dsh-provider'] })
  place(root, { id: 'zzz-provider', pkg: 'dsh-provider', inject: [] })

  const ids = buildWebBootGraph(root).entries.map((entry) => entry.id)
  assert.deepEqual(ids, ['dsh-provider', 'dsh-consumer'])
})

test('产物缺失只跳过那一行，其它行照常出图并记下理由', () => {
  const root = reset()
  place(root, { id: 'broken', pkg: 'dsh-broken', noArtifact: true, inject: [] })
  place(root, { id: 'healthy', pkg: 'dsh-healthy', inject: [] })

  const graph = buildWebBootGraph(root)
  assert.deepEqual(
    graph.entries.map((entry) => entry.id),
    ['dsh-healthy']
  )
  const skipped = graph.skipped.find((item) => item.extensionId === 'broken')
  assert.ok(skipped, '缺产物的条目应出现在 skipped 里')
  assert.ok(skipped.reason.includes('产物不存在'), skipped.reason)
})

test('环形依赖被检出并给出理由，环外的行照常出图', () => {
  const root = reset()
  place(root, { id: 'a', pkg: 'dsh-a', inject: ['dsh-b'] })
  place(root, { id: 'b', pkg: 'dsh-b', inject: ['dsh-a'] })
  place(root, { id: 'c', pkg: 'dsh-c', inject: [] })

  const graph = buildWebBootGraph(root)
  const ids = graph.entries.map((entry) => entry.id)
  assert.deepEqual(ids, ['dsh-c'])
  assert.equal(graph.skipped.filter((item) => item.reason.includes('环形依赖')).length, 2)
})

test('产物变化 → rev 变；不变化 → rev 稳定', () => {
  const root = reset()
  place(root, { id: 'plug', pkg: 'dsh-plug', inject: [] })
  const first = buildWebBootGraph(root).rev
  assert.equal(buildWebBootGraph(root).rev, first, '没有变化时 rev 必须稳定')

  const artifact = join(root, 'plug', 'node_modules', 'dsh-plug', 'client', 'client.js')
  const later = new Date(Date.now() + 5_000)
  utimesSync(artifact, later, later)
  assert.notEqual(buildWebBootGraph(root).rev, first, '产物 mtime 变则 rev 必须变')
  assert.ok(statSync(artifact).size > 0)
})

test('基线模块不进 external，图内依赖也不进', () => {
  const root = reset()
  place(root, {
    id: 'consumer',
    pkg: 'dsh-consumer',
    inject: ['react', 'react-dom', ...BASELINE_MODULES, 'dsh-provider', '@some/external-thing']
  })
  place(root, { id: 'provider', pkg: 'dsh-provider', inject: [] })

  const consumer = buildWebBootGraph(root).entries.find((entry) => entry.id === 'dsh-consumer')
  assert.ok(consumer)
  assert.deepEqual(consumer.external, ['@some/external-thing'])
})

test('分批：无依赖的进 bootstrap，有依赖的进 application', () => {
  const root = reset()
  place(root, { id: 'base', pkg: 'dsh-base', inject: [] })
  place(root, { id: 'app', pkg: 'dsh-app', inject: ['dsh-base'] })

  const graph = buildWebBootGraph(root)
  const phases = Object.fromEntries(graph.batches.map((batch) => [batch.phase, batch.entries]))
  assert.deepEqual(phases.bootstrap, ['dsh-base'])
  assert.deepEqual(phases.application, ['dsh-app'])
})

test('非 web 平台的插件如实跳过', () => {
  const root = reset()
  place(root, { id: 'node-only', pkg: 'dsh-node-only', platform: 'node', inject: [] })

  const graph = buildWebBootGraph(root)
  assert.equal(graph.entries.length, 0)
  assert.ok(graph.skipped[0].reason.includes('platform=node'))
})

test('产物路径只认图里的 id（不拼外部传入的路径）', () => {
  const root = reset()
  place(root, { id: 'plug', pkg: 'dsh-plug', inject: [] })

  assert.ok(clientAssetPath('dsh-plug', root)?.endsWith(join('client', 'client.js')))
  assert.equal(clientAssetPath('../../etc/passwd', root), null)
  assert.equal(clientAssetPath('not-installed', root), null)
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

rmSync(sandbox, { recursive: true, force: true })

console.log(`client-graph: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
