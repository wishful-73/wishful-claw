/*
 * T-426 回归：第三方壳契约 `desktopProfiles` + `desktopPnpm`。
 *
 * 这一层错一个字段的代价不是「报个错」，而是 dshmarket 直接掉进 CLI 分支、
 * 去调一个我们根本不存在的 `dsh plugin` 命令 —— 用户看到的就是「安装没反应」。
 * 所以这里把四条路径（成 / 败 / 取消 / 拒收参数）+ 两个服务名 + profile 目录隔离
 * 全用假进程走一遍，真 npm 一次不跑。
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { PassThrough, type Readable } from 'node:stream'

import {
  createDesktopPnpm,
  createDesktopProfiles,
  desktopProfileDir,
  type DesktopPnpmDone,
  type DesktopPnpmHandle,
  type DesktopPnpmOptions
} from '../../src/host/extensions/desktop-pnpm'
import { HOST_PROVIDED_SERVICES, provideGlobalHostServices } from '../../src/host/extensions/extension-service-stubs'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  constructor(readonly script: { lines: string[]; code: number; delayMs?: number; onSpawn?: () => void }) {
    super()
  }
  kill(): boolean {
    this.killed = true
    this.emit('close', null)
    return true
  }
  run(): void {
    this.script.onSpawn?.()
    setTimeout(() => {
      for (const line of this.script.lines) this.stdout.write(`${line}\n`)
      if (!this.killed) this.emit('close', this.script.code)
    }, this.script.delayMs ?? 0)
  }
}

interface Harness {
  options: DesktopPnpmOptions
  root: string
  spawned: string[][]
  children: FakeChild[]
  /** `runPlugin` 广播出去的每一帧（T-465：卸载成功后要能看见 `extension:state-changed`）。 */
  emitted: Array<{ channel: string; payload: unknown }>
}

function harness(script: {
  lines: string[]
  code: number
  delayMs?: number
  onSpawn?: () => void
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'wishful-desktop-pnpm-'))
  const spawned: string[][] = []
  const children: FakeChild[] = []
  const emitted: Array<{ channel: string; payload: unknown }> = []
  const options: DesktopPnpmOptions = {
    spawn: ((_command: string, args: string[]) => {
      spawned.push(args.slice())
      const child = new FakeChild(script)
      children.push(child)
      child.run()
      return child
    }) as unknown as DesktopPnpmOptions['spawn'],
    extensionsRootDir: () => root,
    emit: (channel, payload) => {
      emitted.push({ channel, payload })
    }
  }
  return { options, root, spawned, children, emitted }
}

/** 成功路径要求包真的在 node_modules 里；替 npm 干这一步。 */
function fakeInstalledPackage(root: string, dir: string, pkg: Record<string, unknown>): void {
  const target = join(root, dir, 'node_modules', String(pkg.name))
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'package.json'), JSON.stringify(pkg), 'utf8')
}

/**
 * 按市场的用法跑一条句柄：先接流、再等 `done`。
 *
 * 这里必须坚持「先接流」的顺序 —— T-437 的 bug 就是市场拿到的东西上
 * `stdout` 是 `undefined`（我们当时返回的是 Promise），`undefined.on(...)` 直接炸。
 */
async function drain(handle: DesktopPnpmHandle): Promise<{ done: DesktopPnpmDone; stdout: string; stderr: string }> {
  const out: string[] = []
  const err: string[] = []
  handle.stdout.on('data', (chunk: unknown) => out.push(String(chunk)))
  handle.stderr.on('data', (chunk: unknown) => err.push(String(chunk)))
  const done = await handle.done
  // `done` 在 `finally` 里才 end 两条流；不等 end 就读，最后几行还在缓冲里。
  await Promise.all([ended(handle.stdout), ended(handle.stderr)])
  return { done, stdout: out.join(''), stderr: err.join('') }
}

function ended(stream: Readable): Promise<void> {
  if (stream.readableEnded) return Promise.resolve()
  return new Promise<void>((resolve) => stream.once('end', () => resolve()))
}

/** 等一件事发生（不引真时钟：`npm run` 的 spawn 在 `await mkdir` 之后）。 */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 2))
  }
}

test('服务名：清单里带 desktopProfiles + desktopPnpm，且全局宿服务入口真的 provide 了（T-510 刀二）', () => {
  assert.ok(HOST_PROVIDED_SERVICES.includes('desktopProfiles'))
  assert.ok(HOST_PROVIDED_SERVICES.includes('desktopPnpm'))

  const provided: string[] = []
  const ctx = {
    provide: (name: string, value: unknown): void => {
      provided.push(name)
      assert.ok(value !== undefined && value !== null, `${name} 不能 provide 一个空值`)
    }
  }
  // T-510 刀二：两个服务从桥条目搬到共享容器上的全局一份。
  const names = provideGlobalHostServices(ctx as never, {
    isActive: () => true,
    setEnabled: async () => undefined
  })
  assert.ok(provided.includes('desktopProfiles'), JSON.stringify(provided))
  assert.ok(provided.includes('desktopPnpm'), JSON.stringify(provided))
  assert.ok(names.includes('desktopPnpm'))
})

test('profile：current.dir 是绝对路径，且绝不指向官方 ~/.dsh/profiles', () => {
  const profiles = createDesktopProfiles()
  assert.equal(profiles.current.name, 'wishful-claw')
  assert.ok(isAbsolute(profiles.current.dir), profiles.current.dir)
  assert.ok(!/[\\/]\.dsh[\\/]/.test(profiles.current.dir), `不许碰官方目录：${profiles.current.dir}`)
  assert.equal(profiles.current.dir, desktopProfileDir())
})

test('句柄形状：runPlugin 同步返回 { stdout, stderr, done, cancel }，不是 Promise（T-437 回归）', async () => {
  const h = harness({ lines: ['added 1 package'], code: 0 })
  try {
    const handle = createDesktopPnpm(h.options).runPlugin(['add', 'dsh-todo'])
    assert.ok(!(handle instanceof Promise), 'runPlugin 不许返回 Promise：市场要接流')
    assert.equal(typeof (handle as { stdout?: { on?: unknown } }).stdout?.on, 'function', 'stdout 必须是能 .on() 的流')
    assert.equal(typeof (handle as { stderr?: { on?: unknown } }).stderr?.on, 'function', 'stderr 必须是能 .on() 的流')
    assert.equal(typeof (handle as { done?: { then?: unknown } }).done?.then, 'function', 'done 必须是 thenable')
    assert.equal(typeof (handle as { cancel?: unknown }).cancel, 'function', 'cancel 必须能让用户点取消')
    // 开了就得收：install-runner 是全局单任务，留一个在跑会把后面的用例全拒掉。
    handle.cancel()
    await drain(handle)
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('成功：add <spec> 落在 install-runner 上，done 给 exitCode 0，输出从 stdout 流出来', async () => {
  const h = harness({ lines: ['added 3 packages in 2s'], code: 0 })
  try {
    fakeInstalledPackage(h.root, 'dsh-todo', { name: 'dsh-todo', version: '0.2.0', main: 'index.js' })
    const pnpm = createDesktopPnpm(h.options)
    const { done, stdout, stderr } = await drain(pnpm.runPlugin(['add', 'dsh-todo@0.2.0']))
    assert.equal(done.exitCode, 0, `${JSON.stringify(done)} stderr=${stderr}`)
    assert.equal(done.signal, null)
    assert.match(stdout, /added 3 packages/)
    // 真的是 npm install，不是 pnpm add（我们没有 pnpm，也不该假装有）
    assert.ok(h.spawned[0].includes('install'), h.spawned[0].join(' '))
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('失败：npm 退出码非 0 → done 给 exitCode 1，错误从 stderr 流出来，绝不抛给市场', async () => {
  const h = harness({ lines: ['npm error code E404'], code: 1 })
  try {
    const { done, stderr } = await drain(createDesktopPnpm(h.options).runPlugin(['install', 'dsh-nope']))
    assert.equal(done.exitCode, 1, JSON.stringify(done))
    assert.notEqual(stderr.trim(), '')
    assert.match(stderr, /E404/)
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('取消：AbortSignal 一响就真杀进程，done 不判失败（exitCode 0）', async () => {
  const controller = new AbortController()
  // 一帧之后再取消：同步 abort 会赶在 install-runner 把 child 登记进表之前，
  // 那测的就不是「取消能杀进程」，而是「取消早于登记时不会崩」。
  const h = harness({
    lines: ['added 1 package'],
    code: 0,
    delayMs: 10,
    onSpawn: () => setTimeout(() => controller.abort(), 0)
  })
  try {
    const { done, stderr } = await drain(createDesktopPnpm(h.options).runPlugin(['add', 'dsh-todo'], undefined, controller.signal))
    assert.equal(done.exitCode, 0, `${JSON.stringify(done)} stderr=${stderr}`)
    assert.equal(h.children[0]?.killed, true, '取消必须真杀进程，否则下一次安装互相踩')
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('cancel()：市场的取消按钮走的那条路，同样真杀进程', async () => {
  const h = harness({ lines: ['added 1 package'], code: 0, delayMs: 50 })
  try {
    const handle = createDesktopPnpm(h.options).runPlugin(['add', 'dsh-todo'])
    // 等真进程起来再按取消：取消早于 spawn 时 install-runner 只能记一笔 cancelled，没有进程可杀。
    await waitFor(() => h.children.length > 0)
    handle.cancel()
    const { done, stderr: cancelErr } = await drain(handle)
    assert.equal(done.exitCode, 0, `${JSON.stringify(done)} stderr=${cancelErr}`)
    assert.equal(h.children[0]?.killed, true)
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('卸载：remove <包名> 真的调卸载器，目录消失就 exitCode 0，并广播 state-changed', async () => {
  const calls: string[] = []
  const h = harness({ lines: [], code: 0 })
  h.options.removeExtension = async (id) => {
    calls.push(id)
    rmSync(join(h.root, id), { recursive: true, force: true })
    return { ok: true }
  }
  try {
    mkdirSync(join(h.root, 'dsh-todo'), { recursive: true })
    writeFileSync(join(h.root, 'dsh-todo', 'extension.json'), JSON.stringify({ name: 'dsh-todo' }), 'utf8')
    const { done, stdout, stderr } = await drain(createDesktopPnpm(h.options).runPlugin(['remove', 'dsh-todo']))
    assert.equal(done.exitCode, 0, `${JSON.stringify(done)} stderr=${stderr}`)
    assert.deepEqual(calls, ['dsh-todo'], '卸载器要拿到扩展 id')
    assert.match(stdout, /已卸载/)
    assert.equal(h.spawned.length, 0, '卸载不许落 npm')
    const broadcast = h.emitted.find((frame) => frame.channel === 'extension:state-changed')
    assert.ok(broadcast, '卸载完要告诉渲染层重拉列表')
    assert.deepEqual(broadcast?.payload, { extensionId: 'dsh-todo', enabled: false })
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('卸载：目录名与包名不一致时按 extension.json 的 name 找 id（scoped 包 slug 过）', async () => {  const calls: string[] = []
  const h = harness({ lines: [], code: 0 })
  h.options.removeExtension = async (id) => {
    calls.push(id)
    rmSync(join(h.root, id), { recursive: true, force: true })
    return { ok: true }
  }
  try {
    const dir = join(h.root, 'linxin666-dsh-client-ui-session-id')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'extension.json'), JSON.stringify({ name: '@linxin666/dsh-client-ui-session-id' }), 'utf8')
    const { done, stderr } = await drain(
      createDesktopPnpm(h.options).runPlugin(['remove', '@linxin666/dsh-client-ui-session-id'])
    )
    assert.equal(done.exitCode, 0, `${JSON.stringify(done)} stderr=${stderr}`)
    assert.deepEqual(calls, ['linxin666-dsh-client-ui-session-id'])
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('卸载：name 是显示名时靠 id / source.spec 认出目录（T-506，qoder 现场）', async () => {
  const calls: string[] = []
  const h = harness({ lines: [], code: 0 })
  h.options.removeExtension = async (id) => {
    calls.push(id)
    rmSync(join(h.root, id), { recursive: true, force: true })
    return { ok: true }
  }
  try {
    // 现场就是这样：目录名是包名末段，name 是展示名，包名只写在 source.spec 里。
    const dir = join(h.root, 'dsh-connect-qoder')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'extension.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'dsh-connect-qoder',
        name: 'DSH Connect Qoder',
        version: '1.27.1',
        source: { kind: 'registry', spec: '@dmh2002/dsh-connect-qoder@1.27.1' }
      }),
      'utf8'
    )
    const { done, stderr } = await drain(
      createDesktopPnpm(h.options).runPlugin(['remove', '@dmh2002/dsh-connect-qoder'])
    )
    assert.equal(done.exitCode, 0, `${JSON.stringify(done)} stderr=${stderr}`)
    assert.deepEqual(calls, ['dsh-connect-qoder'], '要按 source.spec 的包名认回目录，不是按显示名')
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('卸载：scoped 包连 source.spec 都没有时，按包名末段对目录名（T-506 第二道兜底）', async () => {
  const calls: string[] = []
  const h = harness({ lines: [], code: 0 })
  h.options.removeExtension = async (id) => {
    calls.push(id)
    rmSync(join(h.root, id), { recursive: true, force: true })
    return { ok: true }
  }
  try {
    mkdirSync(join(h.root, 'dsh-connect-trae'), { recursive: true })
    const { done, stderr } = await drain(
      createDesktopPnpm(h.options).runPlugin(['remove', '@dmh2002/dsh-connect-trae'])
    )
    assert.equal(done.exitCode, 0, `${JSON.stringify(done)} stderr=${stderr}`)
    assert.deepEqual(calls, ['dsh-connect-trae'])
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('卸载：卸载器说成功但目录还在 → exitCode 1（与市场同一份盘上判据）', async () => {
  const h = harness({ lines: [], code: 0 })
  h.options.removeExtension = async () => ({ ok: true })
  try {
    mkdirSync(join(h.root, 'dsh-todo'), { recursive: true })
    const { done, stderr } = await drain(createDesktopPnpm(h.options).runPlugin(['remove', 'dsh-todo']))
    assert.equal(done.exitCode, 1, JSON.stringify(done))
    assert.match(stderr, /还在/)
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('卸载：卸载器报错 / 目标不在盘上 / 没给包名 → 都给 exitCode 1 + 人话，且不 spawn', async () => {
  const h = harness({ lines: [], code: 0 })
  h.options.removeExtension = async () => ({ ok: false, error: '目录被占用' })
  try {
    const pnpm = createDesktopPnpm(h.options)
    mkdirSync(join(h.root, 'dsh-todo'), { recursive: true })
    const failed = await drain(pnpm.runPlugin(['remove', 'dsh-todo']))
    assert.equal(failed.done.exitCode, 1)
    assert.match(failed.stderr, /目录被占用/)

    const missing = await drain(pnpm.runPlugin(['remove', 'dsh-nope']))
    assert.equal(missing.done.exitCode, 1)
    assert.match(missing.stderr, /磁盘上没有这个插件/)

    const nameless = await drain(pnpm.runPlugin(['remove']))
    assert.equal(nameless.done.exitCode, 1)
    assert.match(nameless.stderr, /没说卸哪个/)
    assert.equal(h.spawned.length, 0, '拒收的调用不许落到真进程上')
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('拒收：认不出的参数给 exitCode 1 + 人话到 stderr，且不 spawn', async () => {
  const h = harness({ lines: [], code: 0 })
  try {
    const weird = await drain(createDesktopPnpm(h.options).runPlugin(['--version']))
    assert.equal(weird.done.exitCode, 1)
    assert.equal(h.spawned.length, 0, '拒收的调用不许落到真进程上')
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('list：目录名即扩展 id，排好序；目录不存在算空', async () => {
  const h = harness({ lines: [], code: 0 })
  try {
    const pnpm = createDesktopPnpm(h.options)
    assert.deepEqual(await pnpm.list(), [])
    mkdirSync(join(h.root, 'dsh-todo'), { recursive: true })
    mkdirSync(join(h.root, 'dsh-550c-boot'), { recursive: true })
    writeFileSync(join(h.root, 'loose.txt'), 'x', 'utf8')
    assert.deepEqual(await pnpm.list(), ['dsh-550c-boot', 'dsh-todo'])
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ok ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(error instanceof Error ? error.stack : String(error))
    }
  }
  console.log(`desktop-pnpm: ${String(tests.length - failed)}/${String(tests.length)} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
