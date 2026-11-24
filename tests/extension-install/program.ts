/*
 * T-389 刀 2 回归：安装执行器的契约。
 *
 * 这一层的错都不是「报个错」那么便宜：
 *   - 失败不回滚 → 用户看到一半的目录，重装永远撞「已存在」；
 *   - 取消不杀进程 → npm 还在后台写盘，下一次安装互相踩；
 *   - 不单飞 → 双击装出两份，`extension.json` 被后写的覆盖；
 *   - 假百分比 → 用户以为卡住。
 * 所以这里用假进程（PassThrough + close）把四条路径全走一遍，真 npm 一次都不跑。
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import {
  buildInstallArgs,
  cancelInstall,
  parseAddedPackages,
  resolveNpmCommand,
  startInstall,
  type InstallDeps,
  type InstallProgress
} from '../../src/host/extensions/install-runner'
import {
  writeExtensionManifest,
  type ManifestWriteDeps
} from '../../src/host/extensions/extension-manifest-writer'
import { parseInstallSpec } from '../../src/host/extensions/install-spec'
import { readClientBundle } from '../../src/host/extensions/extension-client-bundle'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 一次假进程：脚本化的输出与退出码。 */
class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  constructor(private readonly script: { lines: string[]; code: number; delayMs?: number }) {
    super()
  }
  kill(): boolean {
    this.killed = true
    this.emit('close', null)
    return true
  }
  start(): void {
    const delay = this.script.delayMs ?? 0
    setTimeout(() => {
      for (const line of this.script.lines) this.stdout.write(`${line}\n`)
      this.emit('close', this.script.code)
    }, delay)
  }
}

interface Harness {
  deps: InstallDeps
  root: string
  events: Array<{ channel: string; payload: unknown }>
  children: FakeChild[]
}

function harness(script: { lines: string[]; code: number; delayMs?: number }): Harness {
  const root = mkdtempSync(join(tmpdir(), 'wishful-install-'))
  const events: Array<{ channel: string; payload: unknown }> = []
  const children: FakeChild[] = []
  const deps: InstallDeps = {
    spawn: ((..._args: unknown[]) => {
      const child = new FakeChild(script)
      children.push(child)
      child.start()
      return child
    }) as unknown as InstallDeps['spawn'],
    emit: (channel, payload) => {
      events.push({ channel, payload })
    },
    extensionsRootDir: () => root,
    now: () => 0
  }
  return { deps, root, events, children }
}

/** 成功路径需要包真的落到 node_modules 里；这里替 npm 干这一步。 */
function fakeInstalledPackage(root: string, id: string, pkg: Record<string, unknown>): void {
  const dir = join(root, id, 'node_modules', String(pkg.name))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg), 'utf8')
}

const phases = (events: Array<{ channel: string; payload: unknown }>): string[] =>
  events
    .filter((e) => e.channel === 'extension:install-progress')
    .map((e) => (e.payload as InstallProgress).phase)

test('参数：spec 在第一段，不带 --prefix（装到哪由 cwd 决定），且不写全局', () => {
  const args = buildInstallArgs(parseInstallSpec('dsh-todo@0.2.0'))
  assert.deepEqual(args.slice(0, 2), ['install', 'dsh-todo@0.2.0'])
  // npm 11 上 `--prefix` 只把 lock 写到目标目录、包一个不落地（还退 0）。
  assert.ok(!args.includes('--prefix'))
  assert.ok(!args.includes('-g'))
})

test('参数：带 --legacy-peer-deps（dsh 生态 peer 版本互抑，npm 默认会 ERESOLVE）', () => {
  const args = buildInstallArgs(parseInstallSpec('dsh-agent-plugins-market'))
  assert.ok(args.includes('--legacy-peer-deps'))
})

test('参数 T-482：本地目录要 --install-links（否则 npm 只建链接，装完即回滚）', () => {
  const dir = join(tmpdir(), 'some-plugin')
  assert.ok(buildInstallArgs(parseInstallSpec(dir)).includes('--install-links'))
  // registry 装的是包，不是本地目录 —— 多这个开关只是噪音。
  assert.ok(!buildInstallArgs(parseInstallSpec('dsh-todo')).includes('--install-links'))
})

test('日志：抓 added N packages，抓不到就不编', () => {
  assert.equal(parseAddedPackages('added 12 packages in 3s'), 12)
  assert.equal(parseAddedPackages('added 1 package in 800ms'), 1)
  assert.equal(parseAddedPackages('npm warn deprecated foo@1.0.0'), undefined)
})

test('npm 探测：两条都没有就明确返回 null', () => {
  assert.equal(resolveNpmCommand('linux', () => false), null)
})

test('npm 探测：随包的优先于系统的', () => {
  const bundled = join('res', 'npm', 'bin', 'npm-cli.js')
  const found = resolveNpmCommand('win32', (p) => p === bundled, 'res')
  assert.ok(found !== null)
  assert.equal(found?.command, process.execPath)
  assert.deepEqual(found?.prefixArgs, [bundled])
})

test('npm 探测：win32 命中 npm.cmd 时改跑 node + npm-cli.js（.cmd 直接 spawn 是 EINVAL）', () => {
  const dir = join('C:', 'nodejs')
  const cmd = join(dir, 'npm.cmd')
  const cli = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const found = resolveNpmCommand('win32', (p) => p === cmd || p === cli, undefined, dir)
  assert.ok(found !== null)
  assert.equal(found?.command, process.execPath)
  assert.deepEqual(found?.prefixArgs, [cli])
})

test('npm 探测：win32 只有 npm.cmd、没有 js 入口 —— 如实返回 .cmd，不假装能跑', () => {
  const dir = join('C:', 'nodejs')
  const found = resolveNpmCommand('win32', (p) => p === join(dir, 'npm.cmd'), undefined, dir)
  assert.equal(found?.command, join(dir, 'npm.cmd'))
})

test('npm 探测：posix 上 npm 本身就是可执行文件，不改道', () => {
  const dir = '/usr/local/bin'
  const found = resolveNpmCommand('linux', (p) => p === join(dir, 'npm'), undefined, dir)
  assert.equal(found?.command, join(dir, 'npm'))
  assert.deepEqual(found?.prefixArgs, [])
})

test('成功：installing → applying → done，写完 extension.json', async () => {
  const h = harness({ lines: ['added 3 packages in 2s'], code: 0 })
  const pkg = {
    name: 'dsh-todo',
    version: '0.2.0',
    main: 'index.js',
    exports: { '.': { default: './index.js' }, './client': { default: './lib/client.js' } },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } }
  }
  try {
    // 包必须先落地（npm 的活），所以在 spawn 之前就把 node_modules 摆好。
    fakeInstalledPackage(h.root, 'dsh-todo', pkg)
    const result = await startInstall('req-1', 'dsh-todo@0.2.0', h.deps)
    assert.equal(result.phase, 'done', JSON.stringify(result))
    assert.deepEqual(phases(h.events), ['installing', 'applying', 'done'])
    assert.equal(result.addedPackages, 3)
    const manifest = readFileSync(join(h.root, 'dsh-todo', 'extension.json'), 'utf8')
    const parsed = JSON.parse(manifest) as Record<string, unknown>
    assert.equal(parsed.name, 'dsh-todo')
    assert.equal(parsed.entry, './node_modules/dsh-todo/index.js')
    assert.equal(
      parsed.dshClientEntry,
      './node_modules/dsh-todo/lib/client.js',
      'exports["./client"] 要落进清单，否则 UI 插件装上后找不到浏览器半'
    )
    assert.deepEqual(parsed.dshBundle, { patch: './cordis.patch.yml' })
    assert.deepEqual(parsed.dshClient, { platform: 'web' })
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('失败：npm 退出码非 0 → failed、原始日志带回、新建目录被清掉', async () => {
  const h = harness({ lines: ['npm error code E404', 'npm error 404 Not Found - GET registry/dsh-nope'], code: 1 })
  try {
    const result = await startInstall('req-2', 'dsh-nope', h.deps)
    assert.equal(result.phase, 'failed')
    assert.match(result.error ?? '', /E404/)
    // 目录是本次新建的 → 必须回滚
    assert.equal(existsSync(join(h.root, 'dsh-nope')), false)
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('取消：cancelling → cancelled，进程被 kill、目录被清', async () => {
  const h = harness({ lines: [], code: 0, delayMs: 50 })
  try {
    const running = startInstall('req-3', 'dsh-slow', h.deps)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const outcome = cancelInstall('req-3')
    assert.equal(outcome.status, 'cancelled')
    const result = await running
    assert.equal(result.phase, 'cancelled')
    assert.ok(h.children[0]?.killed, '子进程应当被 kill')
    assert.equal(existsSync(join(h.root, 'dsh-slow')), false)
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('单飞：同一插件第二次安装被拒，不会开第二个进程', async () => {
  const h = harness({ lines: ['added 1 package'], code: 0, delayMs: 30 })
  try {
    const first = startInstall('req-4', 'dsh-todo', h.deps)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const second = await startInstall('req-5', 'dsh-todo', h.deps)
    assert.equal(second.phase, 'failed')
    assert.match(second.note ?? '', /正在安装中/)
    await first
    assert.equal(h.children.length, 1, '第二次不该开进程')
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('非法 spec：不 spawn、不回环，理由原样带出', async () => {
  const h = harness({ lines: [], code: 0 })
  try {
    const result = await startInstall('req-6', './relative-plugin', h.deps)
    assert.equal(result.phase, 'failed')
    assert.equal(result.error, '本地路径必须是绝对路径')
    assert.equal(h.children.length, 0)
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('取消一个不存在的安装 → not-running', () => {
  assert.deepEqual(cancelInstall('req-none'), { status: 'not-running' })
})

/** T-482：一个「path 型安装」跑完时的 Run —— 只带收尾要用的字段。 */
function pathRun(dir: string, id: string): unknown {
  return {
    requestId: 'req-path',
    extensionId: id,
    spec: { kind: 'path', spec: dir, path: dir },
    dir,
    freshDir: true,
    child: null,
    cancelled: false,
    logs: [],
    settled: true
  }
}

/** 投影到 profile 根只写日志、不抛，所以这里给一个够用的假 deps 就行。 */
function manifestDeps(root: string): ManifestWriteDeps {
  return { extensionsRootDir: () => root }
}

test('T-482：node_modules 里是符号链接时照样写出清单（npm 装本地目录的默认形态）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wishful-link-'))
  try {
    const source = join(root, 'source-plugin')
    mkdirSync(source, { recursive: true })
    writeFileSync(
      join(source, 'package.json'),
      JSON.stringify({ name: 'linked-plugin', version: '1.2.3', main: 'index.js' }),
      'utf8'
    )
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    // junction：Windows 下不需要管理员权限，Dirent 照样报 isSymbolicLink。
    symlinkSync(source, join(root, 'node_modules', 'linked-plugin'), 'junction')

    await writeExtensionManifest(pathRun(root, 'linked-plugin') as never, manifestDeps(root))
    const manifest = JSON.parse(readFileSync(join(root, 'extension.json'), 'utf8')) as Record<string, unknown>
    assert.equal(manifest.entry, './node_modules/linked-plugin/index.js', '链接必须被当成存在的包')
    assert.equal(manifest.version, '1.2.3')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('T-482：@scope 形态的本地包装完也能找到（node_modules 一级是 namespace）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wishful-scope-'))
  try {
    const pkgDir = join(root, 'node_modules', '@acme', 'plugin-x')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@acme/plugin-x', version: '0.1.0', main: 'index.js' }),
      'utf8'
    )
    await writeExtensionManifest(pathRun(root, 'plugin-x') as never, manifestDeps(root))
    const manifest = JSON.parse(readFileSync(join(root, 'extension.json'), 'utf8')) as Record<string, unknown>
    assert.equal(manifest.entry, './node_modules/@acme/plugin-x/index.js')
    assert.equal(manifest.name, '@acme/plugin-x')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** 造一个已装扩展的目录：`extension.json` + 浏览器半源码。 */
function installedExtension(root: string, id: string, manifest: Record<string, unknown>): void {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'extension.json'), JSON.stringify(manifest), 'utf8')
}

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

  console.log(`extension-install: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
