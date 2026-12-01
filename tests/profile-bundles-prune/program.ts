/*
 * T-530 回归：`syncProfileBundles` 必须**剪掉悬空的账**，不只会补。
 *
 * 病根不在市场更新本身：11-27 市场卸载 `dsh-composer-plus` 时只摘了 profile 的
 * `dependencies`，`dsh.profile.bundles` 里那条没摘。我们的同步器当时只做「盘上有、
 * 名单没有 → 补上」，从不做反向，于是这条悬空条目在每次冷启动后都被当成合法账
 * 留着。新版市场更新前要试启动校验，逐个把 bundles 落到盘上核对，撞上它就整次
 * 更新回滚（T-530 §二，`.dsh-market/log.ndjson` 有原文）。
 *
 * 钉三件事：
 *   1. 名单里有、盘上没有 → 摘掉；
 *   2. 名单里没有、盘上有且声明了 `dsh.bundle` → 补上（老行为不能丢）；
 *   3. 盘上压根没有 `node_modules` → 一个字都不写（新建 profile 不该被写成空名单）。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { syncProfileBundles } from '../../src/host/extensions/install-projection'

const tests: Array<[string, () => Promise<void>]> = []

function test(name: string, run: () => Promise<void>): void {
  tests.push([name, run])
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
}

/** 造一个 profile 根：清单 + 若干「真包」。 */
function seedProfile(options: {
  bundles?: string[]
  packages?: Array<{ name: string; bundle?: boolean }>
  nodeModules?: boolean
}): string {
  const root = mkdtempSync(join(tmpdir(), 't530-'))
  writeJson(join(root, 'package.json'), {
    name: 'wishful-claw-extensions',
    private: true,
    dependencies: {},
    ...(options.bundles ? { dsh: { profile: { bundles: options.bundles } } } : {})
  })
  if (options.nodeModules !== false) mkdirSync(join(root, 'node_modules'), { recursive: true })
  for (const pkg of options.packages ?? []) {
    const dir = join(root, 'node_modules', ...pkg.name.split('/'))
    writeJson(join(dir, 'package.json'), {
      name: pkg.name,
      version: '1.0.0',
      ...(pkg.bundle === false ? {} : { dsh: { bundle: { patch: 'cordis.patch.yml' } } })
    })
  }
  return root
}

function readBundles(root: string): string[] {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    dsh?: { profile?: { bundles?: string[] } }
  }
  return manifest.dsh?.profile?.bundles ?? []
}

test('悬空条目被摘掉，盘上的包被补进名单', async () => {
  const root = seedProfile({
    bundles: ['dsh-a', 'dsh-composer-plus'],
    packages: [{ name: 'dsh-a' }, { name: 'dsh-b' }]
  })
  try {
    await syncProfileBundles(root)
    assert.deepEqual(readBundles(root), ['dsh-a', 'dsh-b'], 'ghost 要摘、b 要补')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('整份名单都悬空时剪成空数组（不清空就还是假账）', async () => {
  const root = seedProfile({ bundles: ['dsh-composer-plus'], packages: [] })
  try {
    await syncProfileBundles(root)
    assert.deepEqual(readBundles(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('没声明 dsh.bundle 的包不进名单，但仍照常剪悬空条目', async () => {
  const root = seedProfile({
    bundles: ['dsh-ghost'],
    packages: [{ name: 'dsh-plain', bundle: false }]
  })
  try {
    await syncProfileBundles(root)
    assert.deepEqual(readBundles(root), [], 'plain 不该被补，ghost 必须被摘')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('盘上没有 node_modules：不动清单（不把新建 profile 写成空名单）', async () => {
  const root = seedProfile({ bundles: ['dsh-a'], nodeModules: false })
  try {
    await syncProfileBundles(root)
    assert.deepEqual(readBundles(root), ['dsh-a'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('账本来就对：一个字节都不改（幂等）', async () => {
  const root = seedProfile({ bundles: ['dsh-a'], packages: [{ name: 'dsh-a' }] })
  try {
    const before = readFileSync(join(root, 'package.json'), 'utf8')
    await syncProfileBundles(root)
    assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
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

  console.log(`profile-bundles-prune: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
