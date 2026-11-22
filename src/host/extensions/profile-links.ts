/**
 * T-462：门面（profile）补登的另一半 —— `node_modules` 里的链接。
 *
 * ## 为什么这一半不在 C# 侧
 *
 * 市场判「装没装」读两样东西：`extensions/package.json` 的 `dependencies`，以及
 * `extensions/node_modules/<name>` 里真实存在的包（`hasDshManifest`）。`dependencies`
 * 由 worker 的 `ReconcileProfileRegistration` 补齐；链接补不了 —— Windows 上建目录链接
 * 要么 `Directory.CreateSymbolicLink`（要管理员或开发者模式，实测报「客户端没有所需的特权」），
 * 要么走 `FSCTL_SET_REPARSE_POINT` 打 junction（.NET 没有内置 API）。
 *
 * 而 node 的 `symlinkSync(target, path, 'junction')` **不需要任何特权** —— T-438 的
 * 安装投影一直用的就是它。所以分工：worker 补账，这里补链接，两边都不越界。
 *
 * ## 只在启动时做一次，且只补「已装但没登记」的
 *
 * 有 `package.json` 才算真包；已有链接（含悬空链接）一律跳过，不去猜它该指向哪。
 * 失败只 WARN 不抛 —— 补不上顶多市场里少一个按钮，不该拦住启动。
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { logInfo, logWarn } from '../lib/logger'

/** `@scope/name@1.2.3` / `name@1.2.3` → 包名。版本段可能带 `^`、tag，一律砍在最后的 `@`。 */
export function packageNameOfSpec(spec: string): string | null {
  const trimmed = spec.trim()
  if (!trimmed) return null
  // `@scope/name@1.2.3` 的 `lastIndexOf('@')` 落在版本前；`@scope/name` 无版本时落在 0，不切。
  const at = trimmed.lastIndexOf('@')
  const bare = at > 0 ? trimmed.slice(0, at) : trimmed
  return bare || null
}

function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

interface ProfileLinkResult {
  linked: string[]
  failed: { name: string; reason: string }[]
}

/**
 * 扫 `{extensions}/{id}/extension.json`，把 `source.spec` 指的真实包链接到
 * `{extensions}/node_modules/<name>`。返回补了哪些、哪些没补上（供测试断言）。
 */
export function reconcileProfileLinks(extensionsRoot: string): ProfileLinkResult {
  const result: ProfileLinkResult = { linked: [], failed: [] }
  if (!existsSync(extensionsRoot)) return result

  for (const entry of readdirSync(extensionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const manifestPath = join(extensionsRoot, entry.name, 'extension.json')
    if (!existsSync(manifestPath)) continue
    let manifest: { source?: { kind?: string; spec?: string } }
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      continue
    }
    const source = manifest.source
    if (source?.kind !== 'registry' || typeof source.spec !== 'string') continue
    const name = packageNameOfSpec(source.spec)
    if (!name) continue

    const packagePath = join(extensionsRoot, entry.name, 'node_modules', ...name.split('/'))
    if (!existsSync(join(packagePath, 'package.json'))) continue

    const linkPath = join(extensionsRoot, 'node_modules', ...name.split('/'))
    if (exists(linkPath)) continue

    try {
      mkdirSync(dirname(linkPath), { recursive: true })
      symlinkSync(packagePath, linkPath, 'junction')
      result.linked.push(name)
    } catch (error) {
      result.failed.push({ name, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}

let reconciledFor: string | null = null

/** 启动时调用一次；同一 root 不重复扫。 */
export function ensureProfileLinks(extensionsRoot: string): void {
  if (reconciledFor === extensionsRoot) return
  reconciledFor = extensionsRoot
  const { linked, failed } = reconcileProfileLinks(extensionsRoot)
  if (linked.length > 0) logInfo('main', `[profile] 补登 ${linked.length} 条插件链接: ${linked.join(', ')}`)
  for (const item of failed) logWarn('main', `[profile] 补链接失败 ${item.name}: ${item.reason}`)
}
