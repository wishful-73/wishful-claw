/*
 * T-438：把装好的包投影到 profile 根 —— 让 dsh 市场认账。
 *
 * 市场的安装判定不只看 npm 退出码：装完它回读 profile ——
 *   `lib/profile.js#readInstalled` 读 `<profile>/package.json` 的 `dependencies`，
 *   再用 `hasDshManifest(join(dir, 'node_modules', name))` 找真实包。
 * 我们的布局是「一插件一目录」（`extensions/<id>/node_modules/<pkg>`），市场眼里 profile 一点没变，
 * 于是把一次成功的安装判成「reported success but added nothing to the profile」并回滚。
 *
 * 所以装完补一份投影：根 `package.json` 记 dependency，`<root>/node_modules/<pkg>` 用 junction
 * 指回插件目录里的真实包。我们自己的 loader 仍读 `extensions/<id>/extension.json`，既有布局不动。
 *
 * 投影失败不抛：宁可这一次装不上（市场会自己回滚），也不能把已经装下来的包删掉。
 */

import { existsSync, lstatSync, mkdirSync, symlinkSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface ProfileProjectionInput {
  /** profile 根（我们的 `extensions/` 目录）。 */
  root: string
  /** 真实包目录（`<root>/<id>/node_modules/<pkg>`）。 */
  packagePath: string
  /** 包名，可能是 scoped（`@scope/pkg`）。 */
  name: string
  version: string
}

export interface ProfileProjectionResult {
  /** 根 `package.json` 写进了 dependency。 */
  recorded: boolean
  /** `<root>/node_modules/<pkg>` 现在指着真实包（新建或原本就在）。 */
  linked: boolean
  /** 失败原因；成功为 `undefined`。 */
  error?: string
}

export async function projectIntoProfile(input: ProfileProjectionInput): Promise<ProfileProjectionResult> {
  const { root, packagePath, name, version } = input
  const result: ProfileProjectionResult = { recorded: false, linked: false }
  try {
    await recordDependency(root, name, version)
    result.recorded = true
    result.linked = linkPackage(root, packagePath, name)
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
  }
  return result
}

/**
 * 写根 `package.json` 的 `dependencies[name]`。
 *
 * 这份文件不是我们的真源（真的清单是 `extensions/<id>/extension.json`），
 * 所以读坏了就当空的，别为了它让一次成功的安装失败。
 */
async function recordDependency(root: string, name: string, version: string): Promise<void> {
  const profilePkg = join(root, 'package.json')
  let current: Record<string, unknown> = {}
  if (existsSync(profilePkg)) {
    try {
      const parsed = JSON.parse(await readFile(profilePkg, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object') current = parsed as Record<string, unknown>
    } catch {
      current = {}
    }
  }
  const prev =
    current.dependencies && typeof current.dependencies === 'object'
      ? (current.dependencies as Record<string, string>)
      : {}
  const dependencies: Record<string, string> = { ...prev, [name]: version }
  await writeFile(
    profilePkg,
    `${JSON.stringify(
      {
        ...current,
        name: typeof current.name === 'string' ? current.name : 'wishful-work-extensions',
        private: true,
        dependencies
      },
      null,
      2
    )}\n`,
    'utf8'
  )
}

/**
 * `<root>/node_modules/<pkg>` → 真实包。
 *
 * junction 不需要管理员权限，Windows 上跨盘也认；已经存在（真实目录或旧链接）就不动 ——
 * 那可能是 npm 自己装的，谁都别覆盖谁。
 */
function linkPackage(root: string, packagePath: string, name: string): boolean {
  const linkPath = join(root, 'node_modules', name)
  try {
    lstatSync(linkPath)
    return true
  } catch {
    // 不存在，往下建。
  }
  mkdirSync(dirname(linkPath), { recursive: true })
  symlinkSync(packagePath, linkPath, 'junction')
  return true
}
