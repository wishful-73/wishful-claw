/*
 * T-426：dsh 官方给第三方壳留的那道门 —— `desktopProfiles` + `desktopPnpm`。
 *
 * 为什么非接不可（`dshmarket@1.73.23` 的 `index.js:242-436` 原文）：
 *
 *   > A third-party shell announces itself through `desktopProfiles`, and this whole block
 *   > runs only when that service is absent, so this never takes a third-party shell's profile.
 *
 * 三条分支：官方 Electron → `pluginManager`；普通 dsh → `dsh plugin` CLI；
 * **第三方壳（我们）→ `desktopPnpm` + `current.dir`**。不接就等于掉进 CLI 分支去调
 * 我们不存在的 `dsh` 命令 —— 这是上游给非官方壳的唯一受支持路径。
 *
 * 契约面只有四个成员（拆包实测）：
 *   `desktopProfiles.current`      `{ name, dir }`，`dir` 必须绝对路径
 *   `desktopProfiles.pluginActivation`  可选，不给则上游按 `hostReplayWaitMs: 8000` 等我们重放
 *   `desktopPnpm.runPlugin(args, cwd, signal)` → **句柄**（不是 Promise，见下）
 *   `desktopPnpm.list()`
 *
 * ## T-437：`runPlugin` 返回的是「句柄」，不是「结果」
 *
 * 市场 1.73.23 的 `createDesktopPluginRuntime`（`lib/dsh-cli.js:1270` 起）这样用它：
 *
 *     handle = service.runPlugin(args, invokingDir, abort.signal)   // 同步拿句柄
 *     handle.stdout.on('data', …); handle.stderr.on('data', …)     // 接流，边跑边画进度
 *     const outcome = await handle.done                            // { exitCode, signal }
 *     handle.cancel()                                              // 用户点取消
 *
 * 我们原先按 `install-runner` 的「结果」形状实现（`async runPlugin → Promise<{ exitCode, stdout: string }>`），
 * 于是 `handle` 是个 Promise：`handle.stdout` 是 `undefined`，`undefined.on(...)` 直接炸，
 * 市场只能把它吞成一句 `route error: Cannot read properties of undefined (reading 'on')` ——
 * 用户看到的就是「点了安装，弹一个报错」。
 * 结果形状是对的，包错了：现在同步返回句柄，`done` 里兑现原来的 exitCode。
 *
 * 关键的一点：`runPlugin` 的**流水线**仍然是 `install-runner`，市场点「安装」不会另起一条。
 * 市场画脸，我们干活。
 *
 * 不做（T-426 §五）：`pluginManager`（那是官方 Electron 的分支，不冒充）、
 * `runExternalMarketPluginInstall`（Anywhere Labs 的私有边界）、`settings`（可选）。
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { PassThrough, type Readable } from 'node:stream'

import { resolveDataPath } from '../lib/data-dir'
import { logInfo } from '../lib/logger'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { cancelInstall, startInstall, type InstallDeps } from './install-runner'
import { extensionIdForSpec, parseInstallSpec } from './install-spec'

/** 内部用（流水线自己的结果形状）。市场拿到的是下面的句柄。 */
export interface DesktopPnpmRunResult {
  exitCode: number
  timedOut: boolean
  stdout: string
  stderr: string
  cancelled: boolean
}

/** 市场只要这两个字段（`DesktopPnpmHandleLike.done`），多给也算，但不编。 */
export interface DesktopPnpmDone {
  exitCode: number | null
  signal: NodeJS.Signals | null
}

/**
 * 一条在跑的包操作。字段名与市场 `DesktopPnpmHandleLike` 逐个对得上：
 * `stdout` / `stderr` 要能 `.on('data')` 与 `.off('data')`，`done` 要能 await，`cancel` 要真能杀进程树。
 */
export interface DesktopPnpmHandle {
  readonly stdout: Readable
  readonly stderr: Readable
  readonly done: Promise<DesktopPnpmDone>
  cancel: () => void
}

export interface DesktopProfilesService {
  current: { name: string; dir: string }
}

export interface DesktopPnpmService {
  /** 同步返回句柄：市场先接流、再 await `done`、中间可以 `cancel()`。 */
  runPlugin: (args: readonly string[], cwd?: string, signal?: AbortSignal) => DesktopPnpmHandle
  list: () => Promise<string[]>
}

/** 单测注入点。生产一个都不传，全走真实实现。 */
export interface DesktopPnpmOptions {
  /** 假进程（`tests/desktop-pnpm` 用它跑四条路径，真 npm 一次不跑）。 */
  spawn?: typeof spawn
  /** 扩展根目录。不传 = 本实例的数据目录。 */
  extensionsRootDir?: () => string
  /** 广播通道。不传 = 真窗口（单测里没有 Electron，必须能换掉）。 */
  emit?: (channel: string, payload: unknown) => void
  /**
   * 真卸载一个扩展（T-465）。不传 = 走 worker 的 `extension/remove`。
   *
   * 抽成注入点是为了单测：真实现要经 `getNativeWorker()` 发一轮跨进程请求，
   * 纯 node 单测里没有那条管道。
   */
  removeExtension?: (id: string) => Promise<{ ok: boolean; error?: string }>
}

/**
 * 本壳的 profile 根 = 本实例自己的扩展目录。
 *
 * **绝不指向 `~/.dsh/profiles/*`**：上游那条注释保证它不会去拿别人的 profile，
 * 我们再往官方目录里写就是把两个壳的数据搅在一起（判据 7 就是在钉这条）。
 */
export function desktopProfileDir(): string {
  return resolveDataPath('extensions')
}
export function createDesktopProfiles(rootDir?: () => string): DesktopProfilesService {
  return { current: { name: 'wishful-work', dir: (rootDir ?? desktopProfileDir)() } }
}

/** `add` / `install` 视为装；`remove` / `uninstall` 视为卸（T-465）。 */
const ADD_VERBS = new Set(['add', 'i', 'install', 'isntall', 'a'])
const REMOVE_VERBS = new Set(['remove', 'rm', 'uninstall', 'r', 'un'])

/**
 * `@scope/pkg@1.2.3` → `@scope/pkg`；`pkg@1.2.3` → `pkg`；`pkg` → `pkg`。
 *
 * 只剥版本号，不动 scope 的 `@`（`lastIndexOf('@') > 0` 才当分隔符）。
 */
function barePackageSpec(spec: string): string {
  const trimmed = spec.trim()
  const at = trimmed.lastIndexOf('@')
  return at > 0 ? trimmed.slice(0, at) : trimmed
}

/** `@scope/pkg` → `pkg`（市场装带 scope 的包时，目录名就是这个末段）。 */
function packageTail(spec: string): string {
  const bare = barePackageSpec(spec)
  const slash = bare.lastIndexOf('/')
  return slash >= 0 ? bare.slice(slash + 1) : bare
}

/**
 * 一个扩展目录「能被哪些名字认出来」（全部小写）。T-506。
 *
 * 以前只读 `name`，而 `name` 在市场装的包里是**显示名**
 * （现场：`dsh-connect-qoder` 的 `name` 是 `DSH Connect Qoder`），
 * 拿它跟包名比永远不相等 —— 卸载于是报「磁盘上没有这个插件」。
 *
 * 现在把清单里**确实表达包身份**的三个字段都收进来：
 * - `id`：我们自己的扩展 id，通常等于目录名；
 * - `source.spec`：安装来源，包名只在它里面（去掉 `@version`）；
 * - `name`：留给手拷/老数据（那批 `name` 确实等于包名）。
 */
function aliasesOfExtensionDir(root: string, dirName: string): string[] {
  const aliases = [dirName.toLowerCase()]
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(root, dirName, 'extension.json'), 'utf8').replace(/^\uFEFF/, '')
    )
    if (!parsed || typeof parsed !== 'object') return aliases
    const record = parsed as { id?: unknown; name?: unknown; source?: { spec?: unknown } }
    if (typeof record.id === 'string' && record.id.trim()) aliases.push(record.id.trim().toLowerCase())
    if (typeof record.name === 'string' && record.name.trim()) aliases.push(record.name.trim().toLowerCase())
    const spec = record.source?.spec
    if (typeof spec === 'string' && spec.trim()) aliases.push(barePackageSpec(spec).toLowerCase())
  } catch {
    /* 读不到清单就只按目录名认 */
  }
  return aliases
}

/**
 * 市场给的包名 → 我们的扩展 id（T-465 / T-506）。
 *
 * 第一判据与**安装时同一份算法**（`extensionIdForSpec`）：`dsh-todo` → `dsh-todo`，
 * `@scope/pkg` → `scope-pkg`。第二判据是兜底扫描：目录名未必等于包名
 * （带 scope 的包、手拷进来的、老版本装的），这时候按目录清单里的
 * `id` / `source.spec` 包名 / `name` 三路去比 —— 只比 `name` 是 T-506 的坑。
 * 三条都不中就原样返回第一判据的结果，让调用方如实报「磁盘上没有」。
 */
export function extensionIdForRemove(spec: string, root: string): string {
  let candidate = spec.trim()
  try {
    candidate = extensionIdForSpec(parseInstallSpec(spec))
  } catch {
    // 不是合法 spec（比如用户把路径粘进来了）：退化到末段当 id，别让卸载直接失败
    candidate = basename(spec).replace(/^@/, '').replace(/[/\\]+/g, '-').toLowerCase()
  }
  if (existsSync(join(root, candidate))) return candidate

  const wanted = barePackageSpec(spec).toLowerCase()
  try {
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory() || dir.name.startsWith('.') || dir.name === 'node_modules') continue
      if (aliasesOfExtensionDir(root, dir.name).includes(wanted)) return dir.name
    }
    // T-506：带 scope 的包（`@dmh2002/dsh-connect-qoder`）市场装下来时目录名就是末段，
    // 而 `extensionIdForSpec` 拼的是 `dmh2002-dsh-connect-qoder` —— 那一对照从来没对上过。
    const tail = packageTail(wanted)
    if (tail && tail !== wanted && existsSync(join(root, tail))) return tail
  } catch {
    /* 读不了目录 = 没有可退的，回候选值 */
  }
  return candidate
}

/**
 * 默认卸载实现：交给 worker 的 `extension/remove`（`ExtensionManifestStore.Remove`）。
 *
 * 那一侧已经把整件事做全了 —— 撤 T-438/T-460 的 profile 投影（junction + 依赖行）、
 * 删扩展目录、清 state/storage/密钥。壳里再写一份只会分叉。
 *
 * 动态 import 是故意的：单测（`tests/desktop-pnpm`，纯 node、没有 worker 管道）
 * 不该为了「装」那条路径把 worker 客户端也拉进 bundle；sidecar 打包时
 * `../lib/native-worker` 会被换成 shim（`scripts/build-sidecar.mjs` 的 onResolve）。
 */
async function removeExtensionViaWorker(id: string): Promise<{ ok: boolean; error?: string }> {
  const { getNativeWorker } = await import('../lib/native-worker')
  const response = await getNativeWorker().request<{ success?: boolean; error?: string }>(
    'extension/remove',
    { id }
  )
  if (response?.success === true) return { ok: true }
  return { ok: false, error: response?.error ?? 'worker 没有说成功' }
}

let requestSeq = 0

/**
 * `runPlugin` 的实现。
 *
 * 参数形状来自市场的安装按钮：`['add', '<spec>']`（spec 是包名 / `github:owner/repo` / tarball 路径）。
 * 我们只认「要装什么」，其余 pnpm 开关（`-D` / `--save-dev` 之类）由 `install-spec` 归一化后忽略。
 *
 * **同步返回句柄**：市场要先把两个流接上再跑（进度页边跑边画），拿 Promise 就等于没有流。
 * 拒收参数不再“提前返回结果”，而是回一句人话到 `stderr` 并把 `done` 判成 1 —— 市场只看得见句柄。
 */
export function createDesktopPnpm(options: DesktopPnpmOptions = {}): DesktopPnpmService {
  const spawnImpl = options.spawn ?? spawn
  const rootDir = options.extensionsRootDir ?? desktopProfileDir
  const emit = options.emit ?? safeSendMessagePackToAllWindows
  const removeExtension = options.removeExtension ?? removeExtensionViaWorker
  return {
    runPlugin(args, _cwd, signal) {
      const argv = Array.isArray(args) ? args.map((value) => String(value)) : []
      const verbIndex = argv.findIndex((value) => !value.startsWith('-'))
      const verb = verbIndex >= 0 ? argv[verbIndex] : ''
      const spec =
        verbIndex >= 0 ? argv.slice(verbIndex + 1).find((value) => !value.startsWith('-') && value.length > 0) : undefined

      requestSeq += 1
      const requestId = `dshmarket-${String(requestSeq)}`
      // 两条流就是市场进度页的眼睛：不写进去，它只能等 `done`，中间一片空白。
      const out = new PassThrough()
      const err = new PassThrough()

      // 市场的「取消」按钮走 `handle.cancel()`；它传进来的 AbortSignal 也得真传到底（判据 5）。
      const cancel = (): void => {
        const result = cancelInstall(requestId)
        logInfo('ipc', `desktopPnpm 取消 ${requestId}：${result.status}`)
      }
      const onAbort = (): void => {
        cancel()
      }
      signal?.addEventListener('abort', onAbort)

      const done = (async (): Promise<DesktopPnpmDone> => {
        // 所有失败都折成 exitCode + 可读 stderr，绝不把异常穿透给市场（判据 6）。
        const reject = (reason: string): DesktopPnpmDone => {
          err.write(reason.endsWith('\n') ? reason : `${reason}\n`)
          return { exitCode: 1, signal: null }
        }
        try {
          if (REMOVE_VERBS.has(verb)) {
            // T-465：市场点「卸载」就是这一条。卸载是真去删目录 ——
            // 判据与市场同一份：**盘上没了才算卸掉**，它读的也是盘。
            if (!spec) return reject('没说卸哪个：`remove <包名>`')
            const id = extensionIdForRemove(spec, rootDir())
            out.write(`正在卸载 ${spec}（扩展 id ${id}）\n`)
            if (!existsSync(join(rootDir(), id))) {
              return reject(`磁盘上没有这个插件：extensions/${id}`)
            }
            let removed: { ok: boolean; error?: string }
            try {
              removed = await removeExtension(id)
            } catch (error) {
              return reject(error instanceof Error ? error.message : String(error))
            }
            if (!removed.ok) return reject(removed.error ?? `卸载 ${spec} 失败`)
            if (existsSync(join(rootDir(), id))) {
              return reject(`${spec} 的目录还在（extensions/${id}），这次卸载没落盘，重试一次`)
            }
            // 渲染层那本账也得分得清：它听到这条会重拉扩展列表，侧栏入口随之消失。
            emit('extension:state-changed', { extensionId: id, enabled: false })
            out.write(`已卸载 ${spec}\n`)
            logInfo('ipc', `desktopPnpm ${requestId} remove ${spec} → extensions/${id}`)
            return { exitCode: 0, signal: null }
          }
          if (!ADD_VERBS.has(verb) || !spec) return reject(`不认识的 desktopPnpm 参数：${argv.join(' ') || '(空)'}`)

          // 复用 install-runner 的广播通道：市场进度页读的是这两条流，
          // 窗口那侧的「扩展中心」也照旧能看到同一份逐行日志（不抢它的消息）。
          const deps: InstallDeps = {
            spawn: spawnImpl,
            emit: (channel, payload) => {
              if (channel === 'extension:install-log') {
                const line = payload as { stream?: unknown; text?: unknown } | null
                const text = typeof line?.text === 'string' ? line.text : ''
                if (text) {
                  const stream = line?.stream === 'stderr' ? err : out
                  stream.write(text.endsWith('\n') ? text : `${text}\n`)
                }
              }
              emit(channel, payload)
            },
            extensionsRootDir: rootDir,
            now: () => Date.now()
          }

          try {
            const progress = await startInstall(requestId, spec, deps)
            logInfo('ipc', `desktopPnpm ${requestId} ${spec} → ${progress.phase}`)
            // 用户主动取消不算失败：市场自己记了 userCancelled，这里给 0。
            if (progress.phase === 'cancelled') return { exitCode: 0, signal: null }
            if (progress.phase !== 'done') {
              return reject(progress.error ?? progress.note ?? `安装停在 ${progress.phase}`)
            }
            return { exitCode: 0, signal: null }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            logInfo('ipc', `desktopPnpm ${requestId} 抛了：${message}`)
            return reject(message)
          }
        } finally {
          // 装、卸、拒收三条路都得走这里：市场在 `done` 之后就不再读了，
          // 没收尾的流会把它挂在那儿（T-465：卸载那条路就漏过这一下）。
          signal?.removeEventListener('abort', onAbort)
          out.end()
          err.end()
        }
      })()

      return { stdout: out, stderr: err, done, cancel }
    },

    /** 列已装插件：目录名就是扩展 id（与 `loader.entries()` 同一份真相源）。 */
    async list() {
      const root = rootDir()
      if (!existsSync(root)) return []
      try {
        return readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
      } catch {
        // 读不了目录 = 一条都没装，不是错误。
        return []
      }
    }
  }
}
