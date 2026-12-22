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
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'

import {
  buildInstallArgs,
  cancelInstall,
  npmChildEnv,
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
import { resolveSiblingRuntimeNodeExe } from '../../src/host/lib/node-runtime'
import { registerClientBundleTests } from './client-bundle'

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

// T-545：这条以前叫「如实返回 .cmd，不假装能跑」——可 `.cmd` 拿去 spawn 必 EINVAL，
// 给出去就是假装能跑。实测现场（2026-12-01）：那台机器上所有插件出口全 404、
// 市场报「已停止运行」，日志里只有一句 INFO 级的 `invoke extension-js/list-tools 失败:
// spawn EINVAL`，默认「仅错误」的用户根本看不到。宁可不给。
test('npm 探测：win32 只有 npm.cmd、没有 js 入口 —— 返回 null，不给必定 EINVAL 的候选', () => {
  const dir = join('C:', 'nodejs')
  const found = resolveNpmCommand('win32', (p) => p === join(dir, 'npm.cmd'), undefined, dir)
  assert.equal(found, null)
})

test('npm 探测：前一条目录没有 js 入口时继续往后找，别停在死候选上', () => {
  const bare = join('C:', 'nvm', 'v20')
  const good = join('C:', 'nodejs')
  const goodCli = join(good, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const found = resolveNpmCommand(
    'win32',
    (p) => p === join(bare, 'npm.cmd') || p === join(good, 'npm.cmd') || p === goodCli,
    undefined,
    `${bare};${good}`
  )
  assert.ok(found !== null, '后面有一条能用就不该放弃')
  assert.equal(found?.command, process.execPath)
  assert.deepEqual(found?.prefixArgs, [goodCli])
})

test('npm 探测：posix 上 npm 本身就是可执行文件，不改道', () => {
  const dir = '/usr/local/bin'
  const found = resolveNpmCommand('linux', (p) => p === join(dir, 'npm'), undefined, dir)
  assert.equal(found?.command, join(dir, 'npm'))
  assert.deepEqual(found?.prefixArgs, [])
})

// T-625：同族应用（work ↔ claw）装过 node，就不该再逼用户下一遍；
// npm 必须从**同一个目录**推，而不是拿宿主进程的解释器去跑别人的 npm。
test('npm 探测：同族 runtime 里的 npm 用那份 node 自己跑', () => {
  const nodeExe = join('C:', 'Users', 'x', '.wishful-claw', 'runtime', 'node', 'v24.15.0', 'node.exe')
  const cli = join('C:', 'Users', 'x', '.wishful-claw', 'runtime', 'node', 'v24.15.0', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const found = resolveNpmCommand(
    'win32',
    (p) => p === cli,
    undefined,
    '',
    () => null,
    () => nodeExe
  )
  assert.ok(found !== null)
  assert.equal(found?.command, nodeExe)
  assert.deepEqual(found?.prefixArgs, [cli])
})

test('npm 探测：同族 node 旁边没有 npm 时不硬给', () => {
  const nodeExe = join('C:', 'nodejs', 'node.exe')
  const found = resolveNpmCommand('win32', () => false, undefined, '', () => null, () => nodeExe)
  assert.equal(found, null)
})

// T-625：同族数据目录的识别规则 —— 认别家的，不认自家那份（自家走 DataRuntime 顺位）。
test('同族 runtime：认别家的、跳过自家的', () => {
  const home = join('C:', 'Users', 'x')
  const own = join(home, '.wishful-claw', 'runtime', 'node')
  // 「别家」必须是真别家：T-625 的互认清单里 .wishful-work 与 .wishful-claw 各算一份，
  // 两边不能写成同一个目录，否则这条用例验不出「跳过自家」。
  const siblingExe = join(home, '.wishful-work', 'runtime', 'node', 'v24.15.0', 'node.exe')
  const record = JSON.stringify({ version: 'v24.15.0' })
  const exists = (p: string): boolean => p === siblingExe
  const read = (p: string): string => {
    if (p === join(home, '.wishful-work', 'runtime', 'node', 'current.json')) return record
    throw new Error(`unexpected read: ${p}`)
  }
  assert.equal(resolveSiblingRuntimeNodeExe(home, own, exists, read), siblingExe)
  // 自家目录就是 ownRoot 时跳过，不能把自己当成「本机已装」。
  // 这里把 ownRoot 指成**别家那份**所在目录，才验得到「跳过」：
  // 指回 .wishful-claw 的话它本就不在命中路径上，跳不跳都返回 null，等于没测。
  assert.equal(resolveSiblingRuntimeNodeExe(home, join(home, '.wishful-work', 'runtime', 'node'), exists, read), null)
})

// T-555：现场日志是 `cmd.exe /d /s /c node ./cnoke.cjs` → `'node' 不是内部或外部命令`。
// npm 自己跑得起来（我们给的解释器就是自己的 node.exe），可包的安装脚本是 npm 另起的
// cmd.exe，它靠 PATH 找 node —— 干净机器的 PATH 里根本没有。所以必须把那份 node 的目录顶上去。
test('子进程环境 T-555：把我们自己的 node 目录顶到 PATH 最前面', () => {
  const env = npmChildEnv({ Path: 'C:\\Windows\\system32', FOO: '1' }, 'D:\\data\\runtime\\node\\node.exe')
  assert.equal(env.PATH, `D:\\data\\runtime\\node${delimiter}C:\\Windows\\system32`)
  assert.equal(env.Path, undefined, 'PATH / Path 只能留一条，两条同名变量谁生效看运气')
  assert.equal(env.FOO, '1', '其余环境变量照旧传递')
})

test('子进程环境 T-555：原本没有 PATH 时只给 node 目录，不去猜系统路径', () => {
  assert.equal(npmChildEnv({}, '/opt/node/bin/node').PATH, '/opt/node/bin')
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

test('T-691：装完广播 extension:state-changed（渲染层据此重拉清单，不用重启）', async () => {
  const h = harness({ lines: ['added 1 package in 1s'], code: 0 })
  const pkg = { name: 'dsh-todo', version: '0.2.0', main: 'index.js' }
  try {
    fakeInstalledPackage(h.root, 'dsh-todo', pkg)
    const result = await startInstall('req-691', 'dsh-todo@0.2.0', h.deps)
    assert.equal(result.phase, 'done')
    const changed = h.events
      .filter((e) => e.channel === 'extension:state-changed')
      .map((e) => e.payload as { extensionId?: string; enabled?: boolean })
    assert.deepEqual(changed, [{ extensionId: 'dsh-todo', enabled: true }])
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('T-691：失败/取消不广播 extension:state-changed', async () => {
  const failed = harness({ lines: ['npm error 404'], code: 1 })
  const cancelled = harness({ lines: [], code: 0, delayMs: 50 })
  try {
    const failedResult = await startInstall('req-691-fail', 'dsh-nope', failed.deps)
    assert.equal(failedResult.phase, 'failed')
    assert.equal(failed.events.some((e) => e.channel === 'extension:state-changed'), false)

    const running = startInstall('req-691-cancel', 'dsh-slow', cancelled.deps)
    await new Promise((resolve) => setTimeout(resolve, 5))
    cancelInstall('req-691-cancel')
    const cancelledResult = await running
    assert.equal(cancelledResult.phase, 'cancelled')
    assert.equal(cancelled.events.some((e) => e.channel === 'extension:state-changed'), false)
  } finally {
    rmSync(failed.root, { recursive: true, force: true })
    rmSync(cancelled.root, { recursive: true, force: true })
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

// 浏览器半（T-390）与补丁行半（T-484）在单独一份里 —— 本文件已贴 500 行门禁。
registerClientBundleTests(test)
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
