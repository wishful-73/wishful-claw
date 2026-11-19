/**
 * 扩展的清单解析与模块定位 —— 从 `extension-js-runtime.ts` 拆出（500 行门禁）。
 *
 * 那边管「起容器、装工具、判状态」，这边只管「把一个目录读成清单、把包名读成文件路径」。
 * 拆分的实质边界：本文件不认识 Cordis，也不持有任何运行时开闭状态，纯输入输出。
 */

import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { createRequire } from 'node:module'

export const MANIFEST_FILE = 'extension.json'

/**
 * 从扩展目录解析裸包名。
 *
 * `createRequire` 挂在扩展目录下的一个假文件上，所以解析起点就是扩展自己 ——
 * 它 `npm i` 装的依赖能被找到，仓里的依赖不会被误用。
 */
function resolveFrom(dir: string, spec: string): string {
  const require = createRequire(join(dir, '__wishful_resolve.cjs'))
  return require.resolve(spec)
}

/** 相对路径（`./adapter.mjs`）按扩展目录解析，裸包名走 node_modules。 */
export function resolveModule(dir: string, spec: string): string {
  if (spec.startsWith('.') || isAbsolute(spec)) {
    const target = isAbsolute(spec) ? spec : resolve(dir, spec)
    if (!existsSync(target)) {
      throw new Error(`模块不存在：${target}`)
    }
    return target
  }
  return resolveFrom(dir, spec)
}

export function readManifest(dir: string): Record<string, unknown> {
  const file = join(dir, MANIFEST_FILE)
  if (!existsSync(file)) {
    throw new Error(`扩展清单缺失：${file}`)
  }
  // T-369：记事本「另存为 UTF-8」、PowerShell 5.1 的 Set-Content -Encoding UTF8 都会写 BOM，
  // 而 JSON.parse 不跳 BOM。只跳这一个已知前缀，其余语法错仍要如实报。
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${MANIFEST_FILE} 必须是对象`)
  }
  return parsed as Record<string, unknown>
}

export function manifestTools(manifest: Record<string, unknown>): Record<string, unknown>[] {
  const tools = manifest.tools
  if (!Array.isArray(tools)) return []
  return tools.filter(
    (item): item is Record<string, unknown> =>
      !!item && typeof item === 'object' && !Array.isArray(item)
  )
}

/**
 * 执行上下文的桩。
 *
 * `signal` 给一个永不取消的信号：dsh 的 `execute` 普遍 `exec.signal` 传给下游，
 * 缺了会 TypeError。真正的取消要等我们把壳的 abort 接进来，届时在这里换成真信号。
 *
 * `agent.session.header.cwd` **不是可选项**（T-248 §8.5 坑 4）：`dsh-tool-fs` 的
 * `sessionCwd()` 读 `exec.agent?.session.header.cwd`，缺了会静默拿 `undefined`，
 * 实测报成 `Cannot read properties of undefined (reading 'cwd')`。缺省用宿主进程 cwd，
 * 调用方可传会话工作目录覆盖。
 */
export function createExec(cwd?: string): unknown {
  return {
    agent: {
      session: {
        header: { cwd: cwd ?? process.cwd() },
        // 写进空气 —— 见 runtime 文件头「桩的边界」。
        append: (): void => undefined
      }
    },
    signal: new AbortController().signal
  }
}

export function toInputSchema(tool: Record<string, unknown>): Record<string, unknown> {
  const parameters = tool.parameters
  if (parameters && typeof parameters === 'object' && !Array.isArray(parameters)) {
    return parameters as Record<string, unknown>
  }
  return { type: 'object', properties: {} }
}
