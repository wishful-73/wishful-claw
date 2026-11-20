/*
 * 插件安装执行器 —— T-389 刀 2。
 *
 * 病根：安装这件事原本外包给 agent（点「安装」只把一段 prompt 填进会话输入框）。
 * 它既慢又不可控，用户还看不到进度。这里把它变成宿主自己的确定性动作：
 *   解析 spec → 建目录 → 跑 npm → 逐行广播日志 → 收尾或回滚。
 *
 * 与 dsh `plugin-manager` 的对应关系（`packages/boot/plugin-manager/src/types.ts`）：
 *   - `phase: installing | cancelling | applying` —— 我们多两个终态 `done` / `failed`，
 *     因为我们的「applying」是本地写清单，可以当场判定成败，不需要它那份 `restart-required`；
 *   - `install-log` 分块 —— 同名同形（`{requestId, stream, text}`）；
 *   - 取消要等进程真死 —— 同一条规矩；
 *   - 失败回滚 —— 同一条规矩，回滚的是**本次新建的那个目录**。
 *
 * 不做（T-389 §七）：多源回退、postinstall 审批、受保护包。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { resolveDataPath } from '../lib/data-dir'
import { logInfo } from '../lib/logger'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { projectIntoProfile } from './install-projection'
import {
  InvalidInstallSpecError,
  extensionIdForSpec,
  parseInstallSpec,
  type ParsedInstallSpec
} from './install-spec'

/** 安装阶段。`done` / `failed` / `cancelled` 是终态。 */
export type InstallPhase = 'installing' | 'applying' | 'cancelling' | 'done' | 'failed' | 'cancelled'

/** 一次安装的进度快照 —— 就是广播出去的东西。 */
export interface InstallProgress {
  requestId: string
  extensionId: string
  spec: string
  phase: InstallPhase
  /** 给人看的一句话（中文）。失败时是原因摘要。 */
  note?: string
  /** npm 报的 `added N packages`；拿不到就不给 —— 不编假百分比。 */
  addedPackages?: number
  /** 失败时的原始错误尾部（不翻译）。 */
  error?: string
}

/** 一行日志。 */
export interface InstallLog {
  requestId: string
  stream: 'stdout' | 'stderr'
  text: string
}

/** 可注入的外部依赖，单测用假实现替换。 */
export interface InstallDeps {
  spawn: typeof spawn
  emit: (channel: string, payload: unknown) => void
  extensionsRootDir: () => string
  now: () => number
}

const defaultDeps: InstallDeps = {
  spawn,
  emit: (channel, payload) => safeSendMessagePackToAllWindows(channel, payload),
  extensionsRootDir: () => resolveDataPath('extensions'),
  now: () => Date.now()
}

/** 日志尾部保留上限（字符）：足够看懂失败原因，又不至于把内存撑爆。 */
const LOG_TAIL_LIMIT = 8192

interface Run {
  requestId: string
  extensionId: string
  spec: ParsedInstallSpec
  dir: string
  /** 本次安装前该目录是否存在；不存在才允许回滚删除。 */
  freshDir: boolean
  child: ChildProcessWithoutNullStreams | null
  cancelled: boolean
  logs: string[]
  addedPackages?: number
  settled: boolean
}

const runs = new Map<string, Run>()

/** 正在跑的安装数 —— 供 `sidecar/activity` 把「安装中」算成忙（T-380 那一域）。 */
export function activeInstallCount(): number {
  let count = 0
  for (const run of runs.values()) if (!run.settled) count += 1
  return count
}

/** 安装目录：与 `extension-js-runtime` 的 `extensionDirectory` 同一口径。 */
export function installTargetDir(id: string, deps: InstallDeps = defaultDeps): string {
  return join(deps.extensionsRootDir(), id)
}

/**
 * npm 可执行文件。
 *
 * 顺序：随包的 npm（`resources/npm/bin/npm-cli.js`，用 sidecar 的 node.exe 跑）
 * → 系统 `npm.cmd`（Windows）/ `npm`。
 * 两条都没有时**不静默失败**：返回 null，由调用方给出「需要 Node.js」的明确错误。
 */
export function resolveNpmCommand(
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
  resourcesDir?: string,
  pathEnv: string = process.env.PATH ?? process.env.Path ?? ''
): { command: string; prefixArgs: string[] } | null {
  const bundled = resourcesDir === undefined ? undefined : join(resourcesDir, 'npm', 'bin', 'npm-cli.js')
  if (bundled !== undefined && exists(bundled)) {
    return { command: process.execPath, prefixArgs: [bundled] }
  }
  const name = platform === 'win32' ? 'npm.cmd' : 'npm'
  const seen = pathEnv.split(platform === 'win32' ? ';' : ':').filter(Boolean)
  for (const dir of seen) {
    const candidate = join(dir, name)
    if (!exists(candidate)) continue
    // Windows 的 `npm.cmd` 是批处理，不是一个可执行映像：Node 直接 spawn 会 EINVAL，
    // 而实测这条兜底就是它 —— dev 下 `resourcesPath` 指向 `target\debug`（没有随包 npm），
    // 正式包的 `resources` 里也没有，于是每次都落到系统 npm.cmd 上装不动。
    // 同一个 npm 自己就有 js 入口：改跑 `node npm-cli.js`，不用 shell、不用转义参数。
    if (platform === 'win32') {
      const cli = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      if (exists(cli)) return { command: process.execPath, prefixArgs: [cli] }
    }
    return { command: candidate, prefixArgs: [] }
  }
  return null
}

/**
 * `npm install` 的参数：不写全局、不嫌吵、要人读得懂的日志级别。
 *
 * **不带 `--prefix`**：实测（npm 11）`--prefix <dir>` 在 cwd 不是项目时只把
 * lock 写到 dir、包一个不落地，还退 0 —— 于是卡在「包里没有 package.json」。
 * 装到哪个目录交给 spawn 的 `cwd`（与 dsh 的 `pnpm add` 同一种做法）。
 *
 * `--legacy-peer-deps` 不是保险丝，是必需品：dsh 生态的包彼此把 cordis 钉在
 * 不同的次版本上（市场插件要 `~4.0.4`，它 peer 依赖的 dsh-agent 要 `~4.1.0`），
 * npm 8+ 默认遇 peer 冲突直接 ERESOLVE 拒绝安装，实测 `dsh-agent-plugins-market`
 * 秒失败、加这个开关后 5 秒装完 173 个包。dsh 自己用 pnpm（peer 默认宽松），
 * 所以它那边从不撞这堵墙。
 */
export function buildInstallArgs(spec: ParsedInstallSpec): string[] {
  return [
    'install',
    spec.spec,
    '--no-audit',
    '--no-fund',
    '--loglevel',
    'info',
    '--save',
    '--legacy-peer-deps'
  ]
}

/** 从一行 npm 输出里抓「已装包数」；抓不到返回 undefined（不猜）。 */
export function parseAddedPackages(line: string): number | undefined {
  const match = /added (\d+) packages?/i.exec(line)
  if (match === null) return undefined
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) ? value : undefined
}

function tail(run: Run): string {
  const joined = run.logs.join('\n')
  return joined.length <= LOG_TAIL_LIMIT ? joined : joined.slice(joined.length - LOG_TAIL_LIMIT)
}

function progress(run: Run, phase: InstallPhase, note?: string, error?: string): InstallProgress {
  return {
    requestId: run.requestId,
    extensionId: run.extensionId,
    spec: run.spec.spec,
    phase,
    ...(note === undefined ? {} : { note }),
    ...(run.addedPackages === undefined ? {} : { addedPackages: run.addedPackages }),
    ...(error === undefined ? {} : { error })
  }
}

function publish(run: Run, phase: InstallPhase, note?: string, error?: string, deps = defaultDeps): InstallProgress {
  const payload = progress(run, phase, note, error)
  deps.emit('extension:install-progress', payload)
  return payload
}

/**
 * 开跑之前就失败的那几种（写法不对 / 同一个在装 / 没 npm）。
 *
 * 必须也广播一次：渲染端只认广播，不认 invoke 的返回值（见 `extension-install-handlers.ts`
 * 为什么不等到底）。早退不广播 = 弹窗永远停在「正在下载」，用户只能强关。
 */
function earlyFail(
  requestId: string,
  extensionId: string,
  spec: string,
  note: string,
  error: string,
  deps: InstallDeps
): InstallProgress {
  const payload: InstallProgress = { requestId, extensionId, spec, phase: 'failed', note, error }
  deps.emit('extension:install-progress', payload)
  return payload
}

/** 最小 `package.json`：没有它 npm 会把 `--prefix` 目录当成「安装目标」而不是「项目」。 */
async function ensurePackageJson(dir: string, id: string): Promise<void> {
  const file = join(dir, 'package.json')
  if (existsSync(file)) return
  await writeFile(
    file,
    `${JSON.stringify({ name: `wishful-extension-${id}`, version: '0.0.0', private: true }, null, 2)}\n`,
    'utf8'
  )
}

/** 卸载/回滚用：只删本次新建的目录。 */
async function rollback(run: Run): Promise<void> {
  if (!run.freshDir) return
  await rm(run.dir, { recursive: true, force: true })
}

/**
 * 开始一次安装。
 *
 * 单飞：同一个扩展 id 同时只允许一条。第二条直接拒 —— 双击、市场连点两次都是常见操作。
 */
export async function startInstall(
  requestId: string,
  rawSpec: string,
  deps: InstallDeps = defaultDeps
): Promise<InstallProgress> {
  let spec: ParsedInstallSpec
  try {
    spec = parseInstallSpec(rawSpec)
  } catch (error) {
    const reason = error instanceof InvalidInstallSpecError ? error.reason : String(error)
    return earlyFail(requestId, '', rawSpec, '不是能安装的写法', reason, deps)
  }

  const extensionId = extensionIdForSpec(spec)
  for (const run of runs.values()) {
    if (!run.settled && run.extensionId === extensionId) {
      return earlyFail(
        requestId,
        extensionId,
        spec.spec,
        '这个插件正在安装中',
        `已有安装在进行（requestId=${run.requestId}）`,
        deps
      )
    }
  }

  const npm = resolveNpmCommand(
    process.platform,
    existsSync,
    typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined
  )
  if (npm === null) {
    return earlyFail(
      requestId,
      extensionId,
      spec.spec,
      '找不到 npm',
      '随包的 npm 与系统 npm 都没找到；装插件需要 Node.js（见 T-389 §五）',
      deps
    )
  }

  const dir = installTargetDir(extensionId, deps)
  const freshDir = !existsSync(dir)
  const run: Run = {
    requestId,
    extensionId,
    spec,
    dir,
    freshDir,
    child: null,
    cancelled: false,
    logs: [],
    settled: false
  }
  runs.set(requestId, run)

  await mkdir(dir, { recursive: true })
  await ensurePackageJson(dir, extensionId)

  publish(run, 'installing', `正在安装 ${spec.spec}`, undefined, deps)
  logInfo('ipc', `extension-install start ${requestId} ${spec.kind} ${spec.spec} → ${dir}`)

  const args = [...npm.prefixArgs, ...buildInstallArgs(spec)]
  const child = deps.spawn(npm.command, args, {
    // 装到哪个目录就站在哪个目录：`--prefix` 在 npm 11 上不会把包落下（只写 lock）。
    cwd: dir,
    env: { ...process.env, npm_config_yes: 'true' },
    windowsHide: true
  }) as ChildProcessWithoutNullStreams
  run.child = child

  const onLine = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
    for (const raw of chunk.toString('utf8').split(/\r?\n/)) {
      const line = raw.trimEnd()
      if (line === '') continue
      run.logs.push(line)
      const added = parseAddedPackages(line)
      if (added !== undefined) run.addedPackages = added
      deps.emit('extension:install-log', {
        requestId,
        stream,
        text: line
      } satisfies InstallLog)
    }
  }
  child.stdout.on('data', (chunk: Buffer) => onLine('stdout', chunk))
  child.stderr.on('data', (chunk: Buffer) => onLine('stderr', chunk))

  const exitCode = await new Promise<number | null>((resolve) => {
    child.on('error', (error: Error) => {
      run.logs.push(`spawn: ${error.message}`)
      resolve(null)
    })
    child.on('close', (code) => resolve(code))
  })

  run.settled = true

  if (run.cancelled) {
    await rollback(run)
    logInfo('ipc', `extension-install cancelled ${requestId}`)
    return publish(run, 'cancelled', '已取消，目录已清理', undefined, deps)
  }

  if (exitCode !== 0) {
    const error = tail(run)
    await rollback(run)
    logInfo('ipc', `extension-install failed ${requestId} exit=${String(exitCode)}`)
    return publish(run, 'failed', `npm 退出码 ${String(exitCode ?? 'null')}`, error, deps)
  }

  publish(run, 'applying', '正在写入扩展清单', undefined, deps)
  try {
    await writeExtensionManifest(run, deps)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await rollback(run)
    logInfo('ipc', `extension-install apply failed ${requestId}: ${message}`)
    return publish(run, 'failed', '装好了但写不进扩展清单', message, deps)
  }

  logInfo('ipc', `extension-install done ${requestId} → ${extensionId}`)
  return publish(run, 'done', '已安装，可以用了', undefined, deps)
}

/** 包的入口，按 package.json 的声明顺序取：`main` → `exports["."]`（可能是字符串或 {default}）。 */
function packageEntry(pkg: Record<string, unknown>): string | undefined {
  if (typeof pkg.main === 'string' && pkg.main.trim()) return pkg.main.trim()
  return exportTarget(pkg.exports, '.')
}

/**
 * 取某个 export 子路径指向的文件。
 *
 * `exports` 在真实包里有三种写法（都在市面产物里撞得到）：
 * `"main"` 式字符串 / `{ "./client": "./lib/client.js" }` / `{ "./client": { default: … } }`。
 * 少认一种，就有一类 UI 插件装上之后「找不到客户端入口」。
 */
function exportTarget(exports: unknown, key: string): string | undefined {
  if (typeof exports === 'string') return key === '.' ? exports : undefined
  if (!exports || typeof exports !== 'object') return undefined
  const map = exports as Record<string, unknown>
  const value = map[key]
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const def = (value as Record<string, unknown>).default
    if (typeof def === 'string') return def
  }
  return undefined
}

/**
 * dsh 客户端入口（浏览器半）。没有就是纯 host 插件，不算错。
 *
 * 优先看包自己声明的 `dsh.client.entry`（少数包这么做），否则走 `exports["./client"]` ——
 * 后者是 dsh 构建的约定，`client-resume-button@0.1.9` 就是这个形状。
 */
export function resolveClientEntry(pkg: Record<string, unknown>): string | undefined {
  const dsh = pkg.dsh && typeof pkg.dsh === 'object' ? (pkg.dsh as Record<string, unknown>) : undefined
  const client = dsh?.client && typeof dsh.client === 'object' ? (dsh.client as Record<string, unknown>) : undefined
  if (typeof client?.entry === 'string' && client.entry.trim()) return client.entry.trim()
  return exportTarget(pkg.exports, './client')
}

/**
 * 收尾：把装下来的包写成我们的扩展清单。
 *
 * 只做**如实转写**：包怎么声明就怎么写，不猜、不补默认。
 * `dsh.client` / `dsh.bundle.patch` 原样记下，交给 T-390 / T-391 消费。
 */
export async function writeExtensionManifest(run: Run, deps: InstallDeps = defaultDeps): Promise<void> {
  const pkgPath = join(run.dir, 'node_modules', ...packageSegments(run))
  const pkgJsonPath = join(pkgPath, 'package.json')
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`包里没有 package.json：${pkgJsonPath}`)
  }
  const pkg = JSON.parse(await readFile(pkgJsonPath, 'utf8')) as Record<string, unknown>
  const name = typeof pkg.name === 'string' ? pkg.name : run.extensionId
  const version = typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  const dsh = pkg.dsh && typeof pkg.dsh === 'object' ? (pkg.dsh as Record<string, unknown>) : undefined
  const client = dsh?.client
  const bundle = dsh?.bundle

  const entry = packageEntry(pkg)
  const clientEntry = resolveClientEntry(pkg)
  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    id: run.extensionId,
    name,
    version,
    ...(typeof pkg.description === 'string' ? { description: pkg.description } : {}),
    // entry 走包自身的出口；`resolveModule` 认得 `./` 开头的相对路径。
    ...(entry === undefined
      ? {}
      : { entry: `./node_modules/${name}/${entry.replace(/^\.\//, '')}` }),
    // 浏览器半的入口：只有 UI 插件有。路径同样是相对扩展目录。
    ...(clientEntry === undefined
      ? {}
      : { dshClientEntry: `./node_modules/${name}/${clientEntry.replace(/^\.\//, '')}` }),
    ...(client === undefined ? {} : { dshClient: client }),
    ...(bundle === undefined ? {} : { dshBundle: bundle }),
    source: { kind: run.spec.kind, spec: run.spec.spec }
  }
  await writeFile(join(run.dir, 'extension.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  // T-438：装完投影到 profile 根（根 package.json + junction），否则市场判「什么都没装」。
  const projection = await projectIntoProfile({
    root: deps.extensionsRootDir(),
    packagePath: pkgPath,
    name,
    version
  })
  if (projection.error !== undefined) {
    logInfo('ipc', `extension-install 投影 profile 失败 ${run.extensionId}：${projection.error}`)
  }
}

/**
 * 包在 `node_modules` 里的路径段。
 *
 * registry spec 自带包名；git / tarball / path 装完后 npm 把它放在**包自己声明的名字**下，
 * 这时只能扫 `node_modules` 找唯一的一级条目 —— 不猜名字，直接看目录。
 */
function packageSegments(run: Run): string[] {
  if (run.spec.kind === 'registry') return run.spec.name.split('/')
  const nm = join(run.dir, 'node_modules')
  const entries = existsSync(nm)
    ? readdirSync(nm, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
    : []
  if (entries.length === 1) return [entries[0]]
  throw new Error(`装完了但找不到唯一的目标包（node_modules: ${entries.join(', ') || '空'}）`)
}

/** 取消：杀进程 → 回滚（由 `startInstall` 的收尾统一做）→ 回报三种结果。 */
export function cancelInstall(requestId: string): { status: 'cancelled' | 'too-late' | 'not-running' } {
  const run = runs.get(requestId)
  if (run === undefined) return { status: 'not-running' }
  if (run.settled) return { status: 'too-late' }
  run.cancelled = true
  const child = run.child
  if (child === null) return { status: 'too-late' }
  publish(run, 'cancelling', '正在取消', undefined)
  try {
    child.kill()
  } catch {
    // 进程可能已经自己退了；收尾那条路径仍然会把 cancelled 报出来。
  }
  return { status: 'cancelled' }
}
