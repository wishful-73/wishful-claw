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

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs'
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
    await recordDependency(root, name, version, packagePath)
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
async function recordDependency(root: string, name: string, version: string, packagePath: string): Promise<void> {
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
  const bundles = await bundlesFor(current, name, packagePath)
  await writeFile(
    profilePkg,
    `${JSON.stringify(
      {
        ...current,
        name: typeof current.name === 'string' ? current.name : 'wishful-claw-extensions',
        private: true,
        dependencies,
        ...(bundles.length > 0 ? { dsh: { ...(isRecord(current.dsh) ? current.dsh : {}), profile: { ...(isRecord(current.dsh) && isRecord(current.dsh.profile) ? current.dsh.profile : {}), bundles } } } : {})
      },
      null,
      2
    )}\n`,
    'utf8'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 清单里现有的 `dsh.profile.bundles`。 */
function readBundles(current: Record<string, unknown>): string[] {
  const dsh = isRecord(current.dsh) ? current.dsh : {}
  const profile = isRecord(dsh.profile) ? dsh.profile : {}
  return Array.isArray(profile.bundles) ? profile.bundles.filter((item): item is string => typeof item === 'string') : []
}

/** 写回 `dsh.profile.bundles`（其余字段原样保留）。 */
async function writeBundles(root: string, bundles: string[]): Promise<void> {
  const profilePkg = join(root, 'package.json')
  let current: Record<string, unknown> = {}
  if (existsSync(profilePkg)) {
    try {
      const parsed = JSON.parse(await readFile(profilePkg, 'utf8')) as unknown
      if (isRecord(parsed)) current = parsed
    } catch {
      return
    }
  }
  const dsh = isRecord(current.dsh) ? current.dsh : {}
  const profile = isRecord(dsh.profile) ? dsh.profile : {}
  await writeFile(
    profilePkg,
    `${JSON.stringify({ ...current, dsh: { ...dsh, profile: { ...profile, bundles } } }, null, 2)}\n`,
    'utf8'
  )
}

/**
 * T-509 实测补：把「有 bundle 的包」写进 profile 的 `dsh.profile.bundles`。
 *
 * 市场判一个包装没装进装载层，只看这份名单（`lib/routes.js#unbundledPackages` →
 * `dsh.profile.bundles` 里有没有它）。名单是空数组时，dshmarket / dsh-connect-trae /
 * dsh-boot-suite 这类声明了 `dsh.bundle` 的包全被判「已停用(市场开关或补丁层)」——
 * 实测原文，而壳这边它们明明在跑。
 *
 * 这一行本来就是事实：它们是 profile 层的插件，由我们的桥条目装载。名单写对不改变装载
 * 路径（我们不把 bundles 交给 `dsh-app-boot#boot` 展开），只是让市场读到的账与运行态一致。
 */
export async function syncProfileBundles(root: string): Promise<void> {
  try {
    const current = existsSync(join(root, 'package.json'))
      ? (JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as unknown)
      : {}
    const existing = readBundles(isRecord(current) ? current : {})
    let names: string[]
    try {
      names = readdirSync(join(root, 'node_modules'))
    } catch {
      return
    }
    const packages: string[] = []
    for (const name of names) {
      if (name.startsWith('.')) continue
      if (!name.startsWith('@')) {
        packages.push(name)
        continue
      }
      try {
        for (const sub of readdirSync(join(root, 'node_modules', name))) packages.push(`${name}/${sub}`)
      } catch {
        // scoped 目录读不动就跳过
      }
    }
    // T-530：名单里有、盘上已经没有的条目必须摘掉。
    //
    // 卸载清账的第一责任在市场（它自己有 `removeBundleFromProfile`），但只要它漏一次，
    // 这条悬空账就会被这份「只补不剪」的同步器当成合法账一直留着 —— 实测代价：
    // 市场更新自己时，试启动校验逐个核对 bundles，撞上 `dsh-composer-plus: bundle
    // package is not installed`，整次更新回滚（`T-530` §二）。判据只看目录在不在，
    // 不看它是否还声明 bundle：指向空目录的账同样是假账。
    const present = new Set(packages)
    const kept = existing.filter((name) => present.has(name))
    const missing: string[] = []
    for (const name of packages) {
      if (kept.includes(name)) continue
      if (declaresBundle(join(root, 'node_modules', name))) missing.push(name)
    }
    if (missing.length === 0 && kept.length === existing.length) return
    await writeBundles(root, [...kept, ...missing])
  } catch {
    // 账本同步失败不该拦住加载：市场那一侧保持原样即可。
  }
}

/** 包是否声明了 `dsh.bundle`（市场判 bundle 层的唯一依据）。 */
function declaresBundle(packagePath: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(join(packagePath, 'package.json'), 'utf8')) as unknown
    return isRecord(parsed) && isRecord(parsed.dsh) && parsed.dsh.bundle !== undefined
  } catch {
    return false
  }
}

/** 装完一个包时，它的 bundles 名单（声明了 bundle 才加）。 */
async function bundlesFor(
  current: Record<string, unknown>,
  name: string,
  packagePath: string
): Promise<string[]> {
  const existing = readBundles(current)
  if (existing.includes(name) || !declaresBundle(packagePath)) return existing
  return [...existing, name]
}

/**
 * `<root>/node_modules/<pkg>` → 真实包。
 *
 * junction 不需要管理员权限，Windows 上跨盘也认；已经存在（真实目录或旧链接）就不动 ——
 * 那可能是 npm 自己装的，谁都别覆盖谁。
 */function linkPackage(root: string, packagePath: string, name: string): boolean {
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
