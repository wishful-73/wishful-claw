/*
 * T-446 回归：`extensions/` 根下「哪个目录才是扩展」。
 *
 * 病根：枚举口径是「是不是目录」，而扩展根里天然躺着 `node_modules`（装插件落的依赖）
 * 和 `.dsh-market`（市场自己的数据目录）。于是两者被当成扩展 id 去点名，
 * `extension-js/list-tools` 的 `states[]` 里长期挂着两条假 `failed`，
 * `errors[]` 3 条里占 2 条 —— 真错误（缺服务）被淹在里面。
 *
 * 钉三件事：
 *   1. 名字筛：`.` 开头、`node_modules`、空名 ⇒ 不是扩展；
 *   2. 清单筛：真目录但没 `extension.json` ⇒ 也不是扩展（残留目录）；
 *   3. 真扩展一个都不能少。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isExtensionDirectoryName,
  scanExtensionIds
} from '../../src/host/extensions/extension-directory-scan'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

test('名字筛：点开头 / node_modules / 空名都不是扩展', () => {
  assert.equal(isExtensionDirectoryName('.dsh-market'), false)
  assert.equal(isExtensionDirectoryName('node_modules'), false)
  assert.equal(isExtensionDirectoryName(''), false)
})

test('名字筛：正常包名都算（含连字符与下划线）', () => {
  for (const name of ['dshmarket', 'dsh-chubby-whale', 'dsh_media', 'linxin666-dsh-client-ui-session-id']) {
    assert.equal(isExtensionDirectoryName(name), true, name)
  }
})

test('扫盘：只有带 extension.json 的目录才算已安装', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-scan-'))
  try {
    // 真扩展：两份
    for (const id of ['dshmarket', 'dsh-media-desk']) {
      mkdirSync(join(root, id), { recursive: true })
      writeFileSync(join(root, id, 'extension.json'), JSON.stringify({ name: id }), 'utf8')
    }
    // 依赖目录（有内容、没清单）
    mkdirSync(join(root, 'node_modules', 'cordis'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'cordis', 'index.js'), 'export {}', 'utf8')
    // 市场自己的数据目录
    mkdirSync(join(root, '.dsh-market'), { recursive: true })
    // 残留目录：没清单，名字也正常
    mkdirSync(join(root, 'leftover'), { recursive: true })

    const ids = scanExtensionIds(root).sort()
    assert.deepEqual(ids, ['dsh-media-desk', 'dshmarket'], `实际=${ids.join(',')}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('扫盘：目录不存在时回空数组，不抛', () => {
  assert.deepEqual(scanExtensionIds(join(tmpdir(), 'wc-scan-does-not-exist-xyz')), [])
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

console.log(`extension-directory-scan: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
