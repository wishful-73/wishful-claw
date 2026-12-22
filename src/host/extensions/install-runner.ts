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
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'

import { resolveDataPath } from '../lib/data-dir'
import { logInfo } from '../lib/logger'
import { resolveRuntimeNpmCli, resolveSiblingRuntimeNodeExe } from '../lib/node-runtime'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
// 收尾（写清单 + profile 投影）在 T-482 拆到单独文件，边界是「装完之后」这件事本身。
import { writeExtensionManifest } from './extension-manifest-writer'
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
 * 顺序（T-526 建，T-625 补一条）：**数据目录运行时里的 npm**（下载下来的 node zip 自带 npm）
 * → **同族应用 runtime 里的 npm**（work 装的那份，claw 直接用）
 * → 随包 npm（`resources/npm/bin/npm-cli.js`，历史布局，已不存在但保留兼容）
 * → 系统 `npm.cmd`（Windows）/ `npm`。
 * 都没有时**不静默失败**：返回 null，由调用方给出「需要准备运行时」的明确错误。
 *
 * 同族那条必须用**那份 node 自己**跑 npm-cli.js：`process.execPath` 是宿主进程的解释器，
 * 拿它去跑另一个安装目录里的 npm 虽然平时能跑，但版本一旦错位就是一团难查的错。
 */
export function resolveNpmCommand(
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
  resourcesDir?: string,
  pathEnv: string = process.env.PATH ?? process.env.Path ?? '',
  runtimeNpmCli: () => string | null = () => resolveRuntimeNpmCli(),
  siblingNodeExe: () => string | null = () => resolveSiblingRuntimeNodeExe()
): { command: string; prefixArgs: string[] } | null {
  // 按需下载的运行时优先：它与 sidecar 用的 node 是同一份，版本不会错位。
  // `process.execPath` 就是当前宿主进程的 node —— 与下面几条用同一个解释器跑 js 入口。
  const runtimeCli = runtimeNpmCli()
  if (runtimeCli !== null && exists(runtimeCli)) {
    return { command: process.execPath, prefixArgs: [runtimeCli] }
  }
  // T-625：同族应用（work ↔ claw）装过 node 就不该再逼用户下一遍。npm 从**同一个目录**推，
  // 不用 PATH 里随便撞一个 —— 那正是「解释器与 npm 不是一对」的根源。
  const sibling = siblingNodeExe()
  if (sibling !== null) {
    const cli = join(dirname(sibling), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (exists(cli)) return { command: sibling, prefixArgs: [cli] }
  }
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
      // T-545：这条目录里的 npm 没有 js 入口（nvm / scoop / 精简安装都长这样）。
      // 以前这里 `return { command: candidate }` —— 拿 `.cmd` 去 spawn 必 EINVAL，
      // 而且错误伪装成 `invoke extension-js/list-tools 失败`、INFO 级落盘，
      // 默认「仅错误」的用户一条都看不见，只剩满屏 404。实测：2026-12-01 在 dev 上
      // 复现了那台机器的全部现象（所有插件出口 404、市场报已停止运行）。
      // 宁可不给，也别给一个必定 EINVAL 的候选：continue 找下一条，全无则 null，
      // 由调用方报「找不到 npm」这种能被读懂的错。
      continue
    }
    return { command: candidate, prefixArgs: [] }
  }
  return null
}

/**
 * 给 npm 子进程的一组环境变量（T-555）。
 *
 * 病根：npm 本身是我们用 `process.execPath` 起的，跑得起来；但它装包时要执行**包自己的
 * 安装脚本**，Windows 上是 `cmd.exe /d /s /c node ./cnoke.cjs` —— 这一步**靠 PATH 找 node**。
 * 我们的宿主 PATH 里没有 node：干净机器本来就没装 Node，运行时是我们下载解压到数据目录的。
 * 于是 npm 退 1、stderr 是「'node' 不是内部或外部命令」：koffi 装不上 →
 * `@deepseek-ai/cordis` 缺失 → 共享容器立不起来 → 市场一直「正在加载」、插件出口全 404。
 *
 * 所以把解释器所在目录顶到 PATH 最前面。**不读操作系统的 PATH 来决定用哪个 node**：
 * 用的是我们自己那份 runtime 的目录，PATH 只负责让下游 cmd.exe 找得到它。
 */
export function npmChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath
): NodeJS.ProcessEnv {
  const nodeDir = dirname(execPath)
  // Windows 的环境变量名不区分大小写，但 Node 的 env 就是普通对象：原进程里叫 `Path` 时
  // 直接赋 `PATH` 会变成两条同名变量，谁生效看的是运气。先清两种写法，再统一写 `PATH`。
  const inherited = base.PATH ?? base.Path ?? ''
  const next: NodeJS.ProcessEnv = { ...base }
  delete next.PATH
  delete next.Path
  next.PATH = inherited === '' ? nodeDir : `${nodeDir}${delimiter}${inherited}`
  return next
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
    '--legacy-peer-deps',
    // T-482：本地目录默认只建一个符号链接（npm 11 实测：`isSymbolicLink=true`），
    // 于是收尾扫 `node_modules` 时认不出来、装完即回滚；更要紧的是「安装」语义上
    // 就该复制进来 —— 源目录一挪一删插件就死，我们要投到 profile 根的那层 junction
    // 也会变成二层链接。只对 path 型加：registry 装的是包，多这个开关只是噪音。
    ...(spec.kind === 'path' ? ['--install-links'] : [])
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
    // T-555：postinstall 在 cmd.exe 里跑，靠 PATH 找 node —— 我们自己把它顶上去。
    env: { ...npmChildEnv(), npm_config_yes: 'true' },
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
  const done = publish(run, 'done', '已安装，可以用了', undefined, deps)
  // T-691：装完要把渲染层的插件图叫醒。只发 install-progress 的话，渲染层只结束进度、
  // 不重拉扩展清单，新插件的浏览器半/插槽要重启才出现；形状与 T-461 启停广播一致。
  deps.emit('extension:state-changed', { extensionId, enabled: true })
  return done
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
