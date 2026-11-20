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
import { PassThrough } from 'node:stream'

import {
  createDesktopPnpm,
  createDesktopProfiles,
  desktopProfileDir,
  type DesktopPnpmOptions
} from '../../src/host/extensions/desktop-pnpm'
import { HOST_PROVIDED_SERVICES, provideHostServices } from '../../src/host/extensions/extension-service-stubs'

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
  const options: DesktopPnpmOptions = {
    spawn: ((_command: string, args: string[]) => {
      spawned.push(args.slice())
      const child = new FakeChild(script)
      children.push(child)
      child.run()
      return child
    }) as unknown as DesktopPnpmOptions['spawn'],
    extensionsRootDir: () => root,
    emit: () => undefined
  }
  return { options, root, spawned, children }
}

/** 成功路径要求包真的在 node_modules 里；替 npm 干这一步。 */
function fakeInstalledPackage(root: string, dir: string, pkg: Record<string, unknown>): void {
  const target = join(root, dir, 'node_modules', String(pkg.name))
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'package.json'), JSON.stringify(pkg), 'utf8')
}

test('服务名：清单里带 desktopProfiles + desktopPnpm，且 provideHostServices 真的 provide 了', () => {
  assert.ok(HOST_PROVIDED_SERVICES.includes('desktopProfiles'))
  assert.ok(HOST_PROVIDED_SERVICES.includes('desktopPnpm'))

  const provided: string[] = []
  const ctx = {
    provide: (name: string, value: unknown): void => {
      provided.push(name)
      assert.ok(value !== undefined && value !== null, `${name} 不能 provide 一个空值`)
    }
  }
  const names = provideHostServices(ctx as never, {
    extensionId: 'test',
    onTool: () => undefined,
    onSection: () => undefined
  })
  assert.ok(provided.includes('desktopProfiles'), JSON.stringify(provided))
  assert.ok(provided.includes('desktopPnpm'), JSON.stringify(provided))
  assert.ok(names.includes('desktopPnpm'))
})

test('profile：current.dir 是绝对路径，且绝不指向官方 ~/.dsh/profiles', () => {
  const profiles = createDesktopProfiles()
  assert.equal(profiles.current.name, 'wishful-work')
  assert.ok(isAbsolute(profiles.current.dir), profiles.current.dir)
  assert.ok(!/[\\/]\.dsh[\\/]/.test(profiles.current.dir), `不许碰官方目录：${profiles.current.dir}`)
  assert.equal(profiles.current.dir, desktopProfileDir())
})

test('成功：add <spec> 落在 install-runner 上，返回 exitCode 0 + 攒下的 stdout', async () => {
  const h = harness({ lines: ['added 3 packages in 2s'], code: 0 })
  try {
    fakeInstalledPackage(h.root, 'dsh-todo', { name: 'dsh-todo', version: '0.2.0', main: 'index.js' })
    const pnpm = createDesktopPnpm(h.options)
    const result = await pnpm.runPlugin(['add', 'dsh-todo@0.2.0'])
    assert.equal(result.exitCode, 0, JSON.stringify(result))
    assert.equal(result.cancelled, false)
    assert.equal(result.timedOut, false)
    assert.match(result.stdout, /added 3 packages/)
    // 真的是 npm install，不是 pnpm add（我们没有 pnpm，也不该假装有）
    assert.ok(h.spawned[0].includes('install'), h.spawned[0].join(' '))
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('失败：npm 退出码非 0 → exitCode 1，错误进 stderr，绝不抛给市场', async () => {
  const h = harness({ lines: ['npm error code E404'], code: 1 })
  try {
    const result = await createDesktopPnpm(h.options).runPlugin(['install', 'dsh-nope'])
    assert.equal(result.exitCode, 1, JSON.stringify(result))
    assert.notEqual(result.stderr.trim(), '')
    assert.match(result.stderr, /E404/)
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('取消：AbortSignal 一响就 cancelled，进程真被杀', async () => {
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
    const result = await createDesktopPnpm(h.options).runPlugin(['add', 'dsh-todo'], undefined, controller.signal)
    assert.equal(result.cancelled, true, JSON.stringify(result))
    assert.equal(h.children[0]?.killed, true, '取消必须真杀进程，否则下一次安装互相踩')
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('拒收：remove / 认不出的参数都给 exitCode 1 + 人话，且不 spawn', async () => {
  const h = harness({ lines: [], code: 0 })
  try {
    const pnpm = createDesktopPnpm(h.options)
    const removed = await pnpm.runPlugin(['remove', 'dsh-todo'])
    assert.equal(removed.exitCode, 1)
    assert.match(removed.stderr, /卸载/)
    const weird = await pnpm.runPlugin(['--version'])
    assert.equal(weird.exitCode, 1)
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
