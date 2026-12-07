/*
 * 数据目录里的 PowerShell 7 运行时 —— T-527 刀 4。
 *
 * 为什么有这一层
 * --------------
 * 官方从 7.7 起不再发 MSI，翼 gen 出装的 pwsh 也不一定在 PATH 上（本机实测
 * `where pwsh` 失败）。所以运行时由壳自己托管到 `<数据目录>/runtime/pwsh/<版本>/`，
 * 与 Node 运行时同一口径（T-526）。这里只负责「把它找出来」，下载与校验在
 * `src/tauri/src/runtime_pwsh.rs`。
 *
 * 版本只有一个真相：`runtime/pwsh/current.json` 的 `version`。**不猜版本**：
 * 没有记录、或记录指向的目录里没有 `pwsh.exe`，一律返回 null，让调用方回落到
 * 系统里的 5.1 —— 猜错的表现是「选了个不存在的解释器」，比回落难查得多。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { resolveDataPath } from './data-dir'
import { readRuntimeRecord } from './node-runtime'

/** 官方 zip 里的可执行文件名。与 Rust 侧 `pwsh_fetch.rs` 的 `PWSH_EXE_NAME` 同一口径。 */
export const PWSH_EXE_NAME = 'pwsh.exe'

/** `<数据目录>/runtime/pwsh` —— 所有版本的父目录。 */
export function runtimePwshRoot(): string {
  return resolveDataPath('runtime', 'pwsh')
}

/**
 * 运行时里的 pwsh 绝对路径；没有可用运行时返回 null。
 *
 * `exists` / `read` 可注入：单测不该碰真盘。
 */
export function resolveRuntimePwshExe(
  root: string = runtimePwshRoot(),
  exists: (path: string) => boolean = existsSync,
  read?: (path: string) => string
): string | null {
  const record = read === undefined ? readRuntimeRecord(root) : readRuntimeRecord(root, read)
  if (record === null) return null
  const exe = join(root, record.version, PWSH_EXE_NAME)
  return exists(exe) ? exe : null
}

/**
 * 这个 shell 名字是不是「要 pwsh」。
 *
 * 只认裸名（`pwsh` / `pwsh.exe`）和以它结尾的路径 —— 用户手填的
 * `C:\Program Files\PowerShell\7\pwsh.exe` 也算，但 `mypwsh.exe` 不算。
 */
export function isPwshCommand(shell: string | null | undefined): boolean {
  const trimmed = shell?.trim()
  if (!trimmed) return false
  const base = trimmed.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? ''
  return base === 'pwsh' || base === 'pwsh.exe'
}

/**
 * PowerShell 7 的**系统安装**位置（按优先级，越前越优先）。
 *
 * 为什么需要它（T-544）：`resolveRuntimePwshExe` 只认数据目录里我们自己托管的那份。
 * 用户自己从官方装的 7.x 落在 `C:\Program Files\PowerShell\7`，官方从 7.7 起不再发 MSI，
 * 装完也**不会**自动进 PATH —— 本机实测 `where pwsh` 失败（见文件头 T-527 的记录）。
 * 只看数据目录，等于把「用户自己装的 7」判成「没有 pwsh」。
 */
export function systemPwshCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files'
  const candidates = [
    join(programFiles, 'PowerShell', '7', PWSH_EXE_NAME),
    join(programFiles, 'PowerShell', '7-preview', PWSH_EXE_NAME)
  ]
  const localAppData = env.LOCALAPPDATA
  if (localAppData) {
    candidates.push(join(localAppData, 'Microsoft', 'WindowsApps', PWSH_EXE_NAME))
  }
  return candidates
}

/** 系统里第一个存在的 pwsh；都没有返回 null。`exists` 可注入：单测不该碰真盘。 */
export function resolveSystemPwshExe(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync
): string | null {
  for (const candidate of systemPwshCandidates(env)) {
    if (exists(candidate)) return candidate
  }
  return null
}

/**
 * 把「用户选了 pwsh」翻译成可执行的绝对路径。
 *
 * 顺序（T-580，老大 2026-12-07 08:31 / 08:34）：
 * **本机已装 → 数据目录里我们托管的那份 → 原样返回**。
 *
 * 为什么本机排在前面：老大原话「常规情况下 本机已安装优先」；
 * 「如果要在我们下进行更新，那可以下载最新的，地址也用我们的」——
 * 我们那份只在本机没有可用版本时才轮到它，不为「曾经下过」永远占着位置。
 *
 * 与 Rust 侧 `pwsh_shell.rs::translate_pwsh_shell_with` **同一条顺序**
 * （T-544 的教训：两条链各认一套，换后端就有一边复发）。
 * Rust 侧多了「试跑 + 7.4 提示」；这里只做顺序解析 —— 在终端创建路径上
 * 同步 spawn 一次 pwsh 太贵，而且版本提示在启动日志里已经有一条了。
 *
 * 最后那个「原样返回」是必要的：用户可能把 pwsh 放在 PATH 里或自己填了路径，
 * 我们不该在他机器上替 PATH 做判定 —— 交给 spawn 试一次，失败再走候选链。
 *
 * `options` 只给单测用（不碰真盘、不依赖跑测机器的环境）；生产调用一个参数都不传。
 */
export function resolvePwshShell(
  shell: string,
  options?: {
    runtimeRoot?: string
    env?: NodeJS.ProcessEnv
    exists?: (path: string) => boolean
    read?: (path: string) => string
  }
): string {
  if (!isPwshCommand(shell)) return shell
  const exists = options?.exists ?? existsSync
  const system = resolveSystemPwshExe(options?.env ?? process.env, exists)
  if (system !== null) return system
  const runtime = resolveRuntimePwshExe(
    options?.runtimeRoot ?? runtimePwshRoot(),
    exists,
    options?.read
  )
  if (runtime !== null) return runtime
  return shell
}
