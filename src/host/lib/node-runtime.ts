/*
 * 数据目录里的 Node 运行时 —— T-526。
 *
 * 为什么有这一层
 * --------------
 * 安装包不再内置 `sidecar/node.exe`（87 MiB），运行时改成「用到才取」，
 * 落到**数据目录** `<数据目录>/runtime/node/<版本>/`。落数据目录而不是安装目录，
 * 是因为升级/重装要换掉整个安装目录，运行时没必要跟着重下 87 MiB。
 *
 * 版本只有一个真相：`runtime/node/current.json` 的 `version`（下载 / 更新落地时写）。
 * 这里**不猜版本**：没有记录、或目录里有多个版本而没有记录时，一律返回 null，
 * 让调用方继续往下走（系统 node 兜底）。猜错的后果是起了个半旧解释器，
 * 比明确报错难查得多。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveDataPath } from './data-dir'

/** 打包后 node 可执行文件的名字。与 Rust 侧 `entry.rs` 的 `NODE_EXE_NAME` 同一口径。 */
export const NODE_EXE_NAME = process.platform === 'win32' ? 'node.exe' : 'node'

/** `<数据目录>/runtime/node` —— 所有版本的父目录。 */
export function runtimeNodeRoot(): string {
  return resolveDataPath('runtime', 'node')
}

/** `current.json` 的内容。字段只认这几个，多写的忽略。 */
export interface RuntimeNodeRecord {
  /** 目录名即版本号，例如 `v24.15.0`。 */
  version: string
  /** 下载来源，排障用（手工指进来的写 `manual`）。 */
  source?: string
  /** 落地时间（ISO 字符串），排障用。 */
  installedAt?: string
  /** zip 的 SHA256，排障用。 */
  sha256?: string
}

/** 读版本记录。**不抛**：文件缺失、坏 JSON、缺 `version` 都返回 null。 */
export function readRuntimeRecord(
  root: string = runtimeNodeRoot(),
  read: (path: string) => string = (path) => readFileSync(path, 'utf8')
): RuntimeNodeRecord | null {
  let raw: string
  try {
    raw = read(join(root, 'current.json'))
  } catch {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const version = (parsed as { version?: unknown }).version
    if (typeof version !== 'string' || version.trim() === '') return null
    const record = parsed as Record<string, unknown>
    return {
      version: version.trim(),
      source: typeof record.source === 'string' ? record.source : undefined,
      installedAt: typeof record.installedAt === 'string' ? record.installedAt : undefined,
      sha256: typeof record.sha256 === 'string' ? record.sha256 : undefined
    }
  } catch {
    return null
  }
}

/**
 * 运行时里的 node 可执行文件绝对路径；没有可用运行时返回 null。
 *
 * `exists` 可注入：单测不该碰真盘。
 */
export function resolveRuntimeNodeExe(
  root: string = runtimeNodeRoot(),
  exists: (path: string) => boolean = existsSync,
  read?: (path: string) => string
): string | null {
  const record = readRuntimeRecord(root, read)
  if (record === null) return null
  const exe = join(root, record.version, NODE_EXE_NAME)
  return exists(exe) ? exe : null
}

/**
 * 同族应用装好的那份 node（`<家目录>/<应用>/runtime/node/<版本>/node.exe`）。
 *
 * T-625：`work` 与 `claw` 各自的数据目录互不可见，但两边下的 node 是同一份东西 ——
 * 在 work 里装过一次，claw 不该再下一个几十 MB。与 Rust `sidecar/entry.rs`
 * 的 `SIBLING_DATA_DIR_NAMES` **同一份清单**（那边只多认几个不给它加新名字）。
 */
export const SIBLING_DATA_DIR_NAMES = [
  // ⚠️ 前两个是「同族另一个实现」的数据目录，**不能改成 .wishful-claw**：
  // T-625 靠「名字不同」才能区分「别家装的」与「自家装的」，改重了互认直接失效。
  // 同步归一规则会命中这几行，每次同步后都要核一遍。
  '.wishful-work',
  '.wishful-work-dev',
  '.wishful-claw',
  '.wishful-claw-dev'
] as const

export function resolveSiblingRuntimeNodeExe(
  home: string = homedir(),
  ownRoot: string = runtimeNodeRoot(),
  exists: (path: string) => boolean = existsSync,
  read?: (path: string) => string
): string | null {
  for (const name of SIBLING_DATA_DIR_NAMES) {
    const root = join(home, name, 'runtime', 'node')
    // 自己那份走自家那条顺位：混进来会让日志里分不清「我们下的」和「别人给的」。
    if (root === ownRoot) continue
    const exe = resolveRuntimeNodeExe(root, exists, read)
    if (exe !== null) return exe
  }
  return null
}

/**
 * 同一个运行时里的 npm 入口（`node_modules/npm/bin/npm-cli.js`）。
 *
 * 用 js 入口而不是 `npm.cmd`：Windows 上 `.cmd` 是批处理，直接 spawn 会 EINVAL，
 * 而 node zip 里自带的 npm 本来就有 js 入口 —— 不用 shell、不用转义参数。
 */
export function resolveRuntimeNpmCli(
  root: string = runtimeNodeRoot(),
  exists: (path: string) => boolean = existsSync,
  read?: (path: string) => string
): string | null {
  const record = readRuntimeRecord(root, read)
  if (record === null) return null
  const cli = join(root, record.version, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return exists(cli) ? cli : null
}
