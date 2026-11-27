/*
 * T-475 刀 1 回归：`cordis.patch.yml` → 行表。
 *
 * 病根：dsh 插件把功能拆成「主包 + N 个附加行」，子包靠 patch 文件里的 `insert` 行追加到
 * 宿主行表。我们从不读这个文件 ⇒ 壁纸引擎只装载主行（9 条路由），`media-bridge` 那一行
 * （`/inventory`、`/media`）从未启动，壁纸库永远是空的，且**一声不响**。
 *
 * 钉七件事：
 *   1. 九行全表（壁纸引擎的真实形状）逐行解析，id / name 都对；
 *   2. patch 在**包根**下（`node_modules/<pkg>/`），不在扩展目录 —— 清单里的 `./cordis.patch.yml`
 *      是相对包根的；
 *   3. `disabled: true` 的行被认出来（上游语义：行自带开关）；
 *   4. 顶层 `- id: x` + `config:` 是 update 语义，进 skipped 并带行号 —— 宁可记账也不静默；
 *   5. insert 行缺 `name` 进 skipped（行 id 不是包名，resolve 不了）；
 *   6. 没有 patch 文件时是「没有」，不是错误（file=null 且不炸）；
 *   7. BOM / 引号 / 行尾注释 / 注释块都吃得下。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { locatePatchFile, readPatchRows } from '../../src/host/extensions/extension-patch-rows'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

const sandbox = mkdtempSync(join(tmpdir(), 'wc-patch-rows-'))
let caseNo = 0

/** 摆一个扩展：`extensions/<dir>/extension.json` + 可选 `node_modules/<pkg>/cordis.patch.yml`。 */
function placeExtension(options: {
  manifest: Record<string, unknown>
  patch?: { packageDir: string; text: string }
  /** patch 放扩展目录顶层（而不是包根）—— 用来验兜底探测。 */
  patchAtRoot?: string
}): string {
  const dir = join(sandbox, `ext-${(caseNo += 1)}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'extension.json'), `${JSON.stringify(options.manifest, null, 2)}\n`, 'utf8')
  if (options.patch) {
    const pkgDir = join(dir, 'node_modules', ...options.patch.packageDir.split('/'))
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'cordis.patch.yml'), options.patch.text, 'utf8')
    if (typeof options.manifest.entry === 'string') {
      const entryDir = join(pkgDir, 'lib')
      mkdirSync(entryDir, { recursive: true })
      writeFileSync(join(entryDir, 'index.js'), 'export default {}\n', 'utf8')
    }
  }
  if (options.patchAtRoot !== undefined) {
    writeFileSync(join(dir, 'cordis.patch.yml'), options.patchAtRoot, 'utf8')
  }
  return dir
}

/** 壁纸引擎 patch 的九行骨架（真实文件的形状，删掉注释以外的内容不变）。 */
const WALLPAPER_PATCH = `# dsh-plugin-wallpaper-engine bundle patch.
#
# Applied over the dsh-web-app layer. This bundle contributes NINE host rows.
- insert:
    # Host half: discovers the local Wallpaper Engine install
    - id: wallpaper-engine
      name: 'dsh-plugin-wallpaper-engine'
    - id: wallpaper-engine-about-notice
      name: 'dsh-plugin-wallpaper-engine-about-notice'
    - id: wallpaper-engine-mascot-avatar
      name: 'dsh-plugin-wallpaper-engine-mascot-avatar'
    - id: wallpaper-engine-media-bridge
      name: 'dsh-plugin-wallpaper-engine-media-bridge'
    - id: wallpaper-engine-pet-link
      name: 'dsh-plugin-wallpaper-engine-pet-link'
    - id: wallpaper-engine-fx
      name: 'dsh-plugin-wallpaper-engine-fx'
    - id: wallpaper-engine-parallax
      name: 'dsh-plugin-wallpaper-engine-parallax'
    - id: wallpaper-engine-fonts
      name: 'dsh-plugin-wallpaper-engine-fonts'
    - id: wallpaper-engine-glass
      name: 'dsh-plugin-wallpaper-engine-glass'
`

test('九行全表：id 与 name 逐行对得上', () => {
  const dir = placeExtension({
    manifest: {
      id: 'dsh-plugin-wallpaper-engine',
      entry: './node_modules/dsh-plugin-wallpaper-engine/lib/index.js',
      dshBundle: { patch: './cordis.patch.yml' }
    },
    patch: { packageDir: 'dsh-plugin-wallpaper-engine', text: WALLPAPER_PATCH }
  })
  const manifest = { entry: './node_modules/dsh-plugin-wallpaper-engine/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } }
  const result = readPatchRows(dir, manifest)
  assert.equal(result.file !== null, true)
  assert.equal(result.rows.length, 9)
  assert.deepEqual(
    result.rows.map((row) => row.id),
    [
      'wallpaper-engine',
      'wallpaper-engine-about-notice',
      'wallpaper-engine-mascot-avatar',
      'wallpaper-engine-media-bridge',
      'wallpaper-engine-pet-link',
      'wallpaper-engine-fx',
      'wallpaper-engine-parallax',
      'wallpaper-engine-fonts',
      'wallpaper-engine-glass'
    ]
  )
  assert.equal(result.rows[3].name, 'dsh-plugin-wallpaper-engine-media-bridge')
  assert.deepEqual(result.skipped, [])
  assert.equal(result.rows.every((row) => row.disabled === false), true)
})

test('patch 在包根下：按 entry 推包根，不要求扩展目录带文件', () => {
  const dir = placeExtension({
    manifest: {
      id: 'x',
      entry: './node_modules/@scope/some-pkg/lib/index.js',
      dshBundle: { patch: './cordis.patch.yml' }
    },
    patch: { packageDir: '@scope/some-pkg', text: '- insert:\n    - id: a\n      name: some-pkg\n' }
  })
  // 扩展目录顶层故意不放 patch
  const located = locatePatchFile(dir, { entry: './node_modules/@scope/some-pkg/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } })
  assert.equal(located, join(dir, 'node_modules', '@scope', 'some-pkg', 'cordis.patch.yml'))
  const result = readPatchRows(dir, { entry: './node_modules/@scope/some-pkg/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } })
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].name, 'some-pkg')
})

test('disabled: true 的行被认出来', () => {
  const text = '- insert:\n    - id: off\n      name: pkg-off\n      disabled: true\n    - id: on\n      name: pkg-on\n'
  const dir = placeExtension({
    manifest: { entry: './node_modules/p/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } },
    patch: { packageDir: 'p', text }
  })
  const result = readPatchRows(dir, { entry: './node_modules/p/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } })
  assert.deepEqual(
    result.rows.map((row) => [row.id, row.disabled]),
    [
      ['off', true],
      ['on', false]
    ]
  )
})

test('顶层 update 语句进 skipped 并带行号（不静默、不求值 !!js）', () => {
  const text = [
    '- insert:',
    '    - id: composer-plus',
    '      name: dsh-composer-plus',
    '',
    '- id: session-query-sqlite',
    '  config:',
    "    path: !!js dshHomePath('cache', 'x.db')"
  ].join('\n')
  const dir = placeExtension({
    manifest: { entry: './node_modules/p/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } },
    patch: { packageDir: 'p', text }
  })
  const result = readPatchRows(dir, { entry: './node_modules/p/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } })
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].id, 'composer-plus')
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].line, 5)
  assert.match(result.skipped[0].reason, /update/)
})

test('insert 行缺 name 进 skipped：行 id 不是包名，resolve 不了', () => {
  const text = '- insert:\n    - id: only-id\n'
  const dir = placeExtension({
    manifest: { entry: './node_modules/p/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } },
    patch: { packageDir: 'p', text }
  })
  const result = readPatchRows(dir, { entry: './node_modules/p/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } })
  assert.equal(result.rows.length, 0)
  assert.equal(result.skipped.length, 1)
  assert.match(result.skipped[0].reason, /缺 name/)
})

test('没有 patch 文件 = 没有，不是错误', () => {
  const dir = placeExtension({ manifest: { entry: './node_modules/p/lib/index.js' } })
  assert.equal(locatePatchFile(dir, { entry: './node_modules/p/lib/index.js' }), null)
  const result = readPatchRows(dir, { entry: './node_modules/p/lib/index.js' })
  assert.equal(result.file, null)
  assert.deepEqual(result.rows, [])
  assert.deepEqual(result.skipped, [])
})

test('扩展目录顶层的 patch 也能被兜底找到（不依赖清单声明）', () => {
  const dir = placeExtension({
    manifest: { entry: './node_modules/p/lib/index.js' },
    patchAtRoot: '- insert:\n    - id: root-row\n      name: p\n'
  })
  const result = readPatchRows(dir, { entry: './node_modules/p/lib/index.js' })
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].id, 'root-row')
})

test('BOM / 行尾注释 / 双引号都吃得下', () => {
  const text = '\uFEFF- insert:\n    - id: a  # 行尾注释\n      name: "pkg-a"\n    - id: b\n      name: \'pkg-b\'  # 也是注释\n'
  const dir = placeExtension({
    manifest: { entry: './node_modules/p/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } },
    patch: { packageDir: 'p', text }
  })
  const result = readPatchRows(dir, { entry: './node_modules/p/lib/index.js', dshBundle: { patch: './cordis.patch.yml' } })
  assert.deepEqual(
    result.rows.map((row) => [row.id, row.name]),
    [
      ['a', 'pkg-a'],
      ['b', 'pkg-b']
    ]
  )
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL ${name}`)
      console.error(error instanceof Error ? error.stack : error)
    }
  }
  try {
    rmSync(sandbox, { recursive: true, force: true })
  } catch {
    // 临时目录删不掉不影响结论
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
