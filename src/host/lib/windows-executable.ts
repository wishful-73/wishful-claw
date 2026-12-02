/*
 * 把一个 Windows shell 名字落成能直接交给 `spawn` 的绝对路径 —— T-544 刀 2。
 *
 * 为什么单独一层
 * --------------
 * 以前 `getShellLaunchCandidates` 的 Windows 分支**一个候选都不验**，靠 `spawn` 抛错兜底，
 * 而且完全不记日志。后果是：裸名 `pwsh.exe` 在 PATH 里没命中时，终端静默落到下一个候选
 * （5.1），用户只看到「终端里还是 5.1」，日志里一个字都没有 —— 老大 2026-12-01 那台机器
 * 就是这样无从下手。
 *
 * 这里只回答一个问题：「这个名字现在能不能变成一个真实存在的文件」。能不能跑起来是
 * `spawn` 的事，不是这里的判断。所以 `WindowsApps` 下的重解析点即使 `access` 失败，
 * 调用方也应当保留原名再试一次，而不是当成「没有这个 shell」。
 */

import { accessSync, constants } from 'node:fs'
import { join } from 'node:path'

/** 默认存在性判定。可注入：单测不该碰真盘。 */
export type FileProbe = (path: string) => boolean

function defaultProbe(path: string): boolean {
  try {
    accessSync(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/** 带目录的写法：`C:\...`、`\\server\...`、含 `/` 或 `\` 的都算。 */
function looksLikePath(name: string): boolean {
  return /[\\/]/.test(name)
}

/**
 * 解析 Windows 命令名为绝对路径；找不到返回 `null`。
 *
 * - 带目录：只看文件在不在；
 * - 裸名：按 `PATH` 的目录顺序、`PATHEXT` 的扩展名顺序找，返回**第一个**命中的；
 * - 已带扩展名的裸名不再拼 `PATHEXT`（否则会出现 `pwsh.exe.EXE`）。
 */
export function resolveWindowsExecutable(
  name: string,
  env: Record<string, string | undefined>,
  probe: FileProbe = defaultProbe
): string | null {
  const trimmed = name.trim()
  if (!trimmed) return null

  if (looksLikePath(trimmed)) {
    return probe(trimmed) ? trimmed : null
  }

  const pathValue = env.PATH ?? env.Path ?? env.path ?? ''
  const dirs = pathValue
    .split(';')
    .map((dir) => dir.trim().replace(/^"/, '').replace(/"$/, ''))
    .filter(Boolean)

  const exts = /\.[^\\/]+$/.test(trimmed)
    ? ['']
    : (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((ext) => ext.trim())
        .filter(Boolean)

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, trimmed + ext)
      if (probe(candidate)) return candidate
    }
  }
  return null
}
