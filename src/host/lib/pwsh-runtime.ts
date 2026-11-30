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
 * `exists` 可注入：单测不该碰真盘。
 */
export function resolveRuntimePwshExe(
  root: string = runtimePwshRoot(),
  exists: (path: string) => boolean = existsSync
): string | null {
  const record = readRuntimeRecord(root)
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
 * 把「用户选了 pwsh」翻译成「数据目录里那个 pwsh 的绝对路径」。
 *
 * 为什么必须在这里翻译，而不是在 C# 的候选链里再加一条数据目录候选：
 * `WISHFUL_SHELL` 是**唯一**注入点，两处各认一套的话，换版本后必有一边失效
 * （T-527 §8.4 定案）。不是 pwsh 的名字原样返回，交给后面的候选链。
 */
export function resolvePwshShell(shell: string): string {
  if (!isPwshCommand(shell)) return shell
  return resolveRuntimePwshExe() ?? shell
}
