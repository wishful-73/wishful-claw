/*
 * T-390 刀 2 / T-484：浏览器半的读取契约。
 *
 * 两组：
 *   - `dshClientEntry`（主包那一份，T-390）；
 *   - 补丁行里子包的 `exports["./client"]`（T-484）—— 缺了不是少一块样式，是整页消失。
 *
 * 从 `program.ts` 拆出来：那一份已经贴到 500 行门禁，两组测试挤在一起只会越堆越难读。
 * 入口仍是 `program.ts`（esbuild 只打那一个文件，这里被 import 进去）。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readClientBundle } from '../../src/host/extensions/extension-client-bundle'

/** 造一个已装扩展的目录：`extension.json` + 浏览器半源码。 */
function installedExtension(root: string, id: string, manifest: Record<string, unknown>): void {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'extension.json'), JSON.stringify(manifest), 'utf8')
}

export function registerClientBundleTests(test: (name: string, run: () => Promise<void> | void) => void): void {
  test('浏览器半：能读回 dshClientEntry 指向的源码', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wishful-bundle-'))
    try {
      installedExtension(root, 'client-resume-button', {
        schemaVersion: 1,
        id: 'client-resume-button',
        name: 'client-resume-button',
        version: '0.1.9',
        dshClientEntry: './node_modules/client-resume-button/lib/client.js'
      })
      mkdirSync(join(root, 'client-resume-button', 'node_modules', 'client-resume-button', 'lib'), { recursive: true })
      writeFileSync(
        join(root, 'client-resume-button', 'node_modules', 'client-resume-button', 'lib', 'client.js'),
        'window.__ModuleLoader__.load({ id: "x", factory: () => ({ apply() {} }) })',
        'utf8'
      )
      const result = await readClientBundle('client-resume-button', root)
      assert.equal(result.ok, true, result.ok ? '' : result.reason)
      if (result.ok) {
        assert.match(result.source, /__ModuleLoader__/)
        assert.equal(result.entry, './node_modules/client-resume-button/lib/client.js')
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('浏览器半：纯宿主插件说「没有浏览器半」，不报路径错', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wishful-bundle-'))
    try {
      installedExtension(root, 'host-only', { schemaVersion: 1, id: 'host-only', name: 'h', version: '1.0.0' })
      const result = await readClientBundle('host-only', root)
      assert.equal(result.ok, false)
      if (!result.ok) assert.match(result.reason, /没有浏览器半/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('浏览器半：清单写了文件却不在 → 说清是「清单骗人」', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wishful-bundle-'))
    try {
      installedExtension(root, 'ghost', {
        schemaVersion: 1,
        id: 'ghost',
        name: 'g',
        version: '1.0.0',
        dshClientEntry: './lib/client.js'
      })
      const result = await readClientBundle('ghost', root)
      assert.equal(result.ok, false)
      if (!result.ok) assert.match(result.reason, /文件不存在/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('浏览器半：路径穿越被拒（清单可能是手写的）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wishful-bundle-'))
    try {
      installedExtension(root, 'sneaky', {
        schemaVersion: 1,
        id: 'sneaky',
        name: 's',
        version: '1.0.0',
        dshClientEntry: '../../../etc/passwd'
      })
      const result = await readClientBundle('sneaky', root)
      assert.equal(result.ok, false)
      if (!result.ok) assert.match(result.reason, /越出了扩展目录/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('浏览器半：扩展 id 不合规直接拒', async () => {
    const result = await readClientBundle('../etc', join(tmpdir(), 'nope'))
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.reason, /id 不合法/)
  })

  test('T-484 补丁行半：带着 dsh.client 的子包产物一起读出来，纯宿主子包跳过', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wishful-bundle-'))
    try {
      installedExtension(root, 'demo', {
        schemaVersion: 1,
        id: 'demo',
        name: 'demo',
        version: '1.0.0',
        entry: './node_modules/demo-main/lib/index.js',
        dshClientEntry: './node_modules/demo-main/lib/client.js',
        dshBundle: { patch: './cordis.patch.yml' }
      })
      const extDir = join(root, 'demo')
      const mainDir = join(extDir, 'node_modules', 'demo-main')
      mkdirSync(join(mainDir, 'lib'), { recursive: true })
      writeFileSync(
        join(mainDir, 'lib', 'client.js'),
        'window.__ModuleLoader__.load({ id: "demo-main", factory: () => ({ apply() {} }) })',
        'utf8'
      )
      // patch 在**包根**下（实测六个市场插件全如此），不是扩展目录下。
      writeFileSync(
        join(mainDir, 'cordis.patch.yml'),
        [
          '- insert:',
          '    - id: demo-main',
          "      name: 'demo-main'",
          '    - id: demo-sibling',
          "      name: 'demo-sibling'",
          '    - id: demo-host-only',
          "      name: 'demo-host-only'"
        ].join('\n'),
        'utf8'
      )

      const siblingDir = join(extDir, 'node_modules', 'demo-sibling')
      mkdirSync(join(siblingDir, 'lib'), { recursive: true })
      writeFileSync(
        join(siblingDir, 'package.json'),
        JSON.stringify({
          name: 'demo-sibling',
          exports: { './client': './lib/client.sib.js' },
          dsh: { client: { inject: ['demo-main'], platform: 'web' } }
        }),
        'utf8'
      )
      writeFileSync(
        join(siblingDir, 'lib', 'client.sib.js'),
        'window.__ModuleLoader__.load({ id: "demo-sibling", factory: () => ({ apply() {} }) })',
        'utf8'
      )

      // 纯宿主子包：有包目录但没有 dsh.client —— 不该被当成缺产物。
      mkdirSync(join(extDir, 'node_modules', 'demo-host-only'), { recursive: true })
      writeFileSync(
        join(extDir, 'node_modules', 'demo-host-only', 'package.json'),
        JSON.stringify({ name: 'demo-host-only', main: './lib/index.js' }),
        'utf8'
      )

      const result = await readClientBundle('demo', root)
      assert.equal(result.ok, true, result.ok ? '' : result.reason)
      if (result.ok) {
        assert.equal(result.packageName, 'demo-main', '主包包名要从 dshClientEntry 的路径段推')
        assert.equal(result.siblings.length, 1, '只有 demo-sibling 声明了 dsh.client')
        assert.equal(result.siblings[0]?.packageName, 'demo-sibling')
        assert.match(result.siblings[0]?.source ?? '', /demo-sibling/)
        assert.match(result.siblings[0]?.entry ?? '', /^\.\/node_modules\/demo-sibling\//)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('T-484 补丁行半：没有补丁行就给空数组（不是 undefined）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wishful-bundle-'))
    try {
      installedExtension(root, 'lonely', {
        schemaVersion: 1,
        id: 'lonely',
        name: 'lonely',
        version: '1.0.0',
        dshClientEntry: './node_modules/lonely/lib/client.js'
      })
      const lib = join(root, 'lonely', 'node_modules', 'lonely', 'lib')
      mkdirSync(lib, { recursive: true })
      writeFileSync(join(lib, 'client.js'), 'window.__ModuleLoader__.load({ id: "lonely", factory: () => ({}) })', 'utf8')

      const result = await readClientBundle('lonely', root)
      assert.equal(result.ok, true, result.ok ? '' : result.reason)
      if (result.ok) {
        assert.equal(result.packageName, 'lonely')
        assert.deepEqual(result.siblings, [])
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}
