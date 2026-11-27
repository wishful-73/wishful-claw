/*
 * T-390 刀 2 的宿主侧：把已装插件的**浏览器半源码**取出来交给渲染层。
 *
 * 为什么不直接读 `extension.json` 的 `entry`：那个是 host 半（我们的工具执行器用它），
 * dsh 的 UI 插件是**两半**——`main` 走宿主，`exports["./client"]` 走浏览器。
 * 安装收尾时已经把 `dshClientEntry` 写进清单（`install-runner.ts` 的 `resolveClientEntry`），
 * 这里只负责读文件，不再猜路径。
 *
 * 为什么不在安装时把源码一起塞进扩展列表：源码是几十 KB 的文本，列表每次刷新都带着它，
 * 一个插件中心开两次就把内存撑起来了。按需取、取完即用。
 */

import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, normalize, sep } from 'node:path'

import { resolveDataPath } from '../lib/data-dir'
import { readPatchRows } from './extension-patch-rows'

/** 失败原因的分类。`no-client-half` 是**正常情况**（纯宿主插件占多），调用方不应报警。 */
export type ClientBundleFailureCode =
  | 'bad-id'
  | 'no-manifest'
  | 'bad-manifest'
  | 'no-client-half'
  | 'escape'
  | 'missing-file'
  | 'read-failed'

export type ClientBundleReadResult =
  | {
      ok: true
      extensionId: string
      entry: string
      source: string
      /** 主包的 npm 包名 —— 子包半 `require(它)` 要的就是这个键。 */
      packageName: string
      /** 补丁行里带浏览器半的子包（T-484）；没有就是空数组，**永远不是 undefined**。 */
      siblings: ClientHalfSibling[]
    }
  | { ok: false; extensionId: string; code: ClientBundleFailureCode; reason: string }

/**
 * 补丁行里带浏览器半的子包（T-484）。
 *
 * 上游把功能拆成独立 npm 包，每个子包的 `exports["./client"]` 是它自己的浏览器产物，
 * 靠 `require(主包名)` 取主包的宿主键集。不装它们 = 插件少一整页（壁纸引擎的「壁纸库」）。
 */
export interface ClientHalfSibling {
  /** 子包真名（同时也是它在我们模块表里的 id）。 */
  packageName: string
  /** 相对扩展目录的产物路径（`./node_modules/<pkg>/lib/client.x.js`）。 */
  entry: string
  source: string
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * `./node_modules/<pkg>/lib/client.js` → `<pkg>`。
 *
 * 补丁行里 `name` 已经是真包名，但主包的包名只能从 `dshClientEntry` 的路径段推 ——
 * 清单的 `name` 是显示名（`壁纸引擎` 这种），不能拿来当 `require` 的键。
 */
function packageNameOfEntry(entry: string): string | null {
  const normalized = entry.replace(/\\/g, '/')
  const marker = '/node_modules/'
  const at = normalized.lastIndexOf(marker)
  if (at < 0) return null
  const parts = normalized.slice(at + marker.length).split('/')
  if (parts[0]?.startsWith('@') && parts.length >= 2) return `${parts[0]}/${parts[1]}`
  return parts[0] || null
}

/**
 * 包名白名单。
 *
 * `cordis.patch.yml` 是**插件可控内容** —— 不校验就等于允许它拼出 `../../` 去读别人的文件。
 */
function isSafePackageName(name: string): boolean {
  return /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)
}

/** `exports["./client"]` 可能是字符串，也可能是 `{ default | import | require }`。 */
function pickExportEntry(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim()
  const record = asRecord(value)
  for (const key of ['default', 'import', 'require']) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return null
}

/**
 * 子包声明的浏览器半边入口。**没声明 `dsh.client` 就返回 null**（纯宿主子包是多数，
 * `about-notice` / `mascot-avatar` 本来就只有宿主半，缺席是正常态、不是错）。
 */
function clientEntryOfPackage(pkgDir: string): string | null {
  const manifest = join(pkgDir, 'package.json')
  if (!existsSync(manifest)) return null

  let pkg: Record<string, unknown>
  try {
    pkg = asRecord(JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')))
  } catch {
    return null
  }

  const client = asRecord(asRecord(pkg.dsh).client)
  if (Object.keys(client).length === 0) return null

  const platform = client.platform
  if (typeof platform === 'string' && platform !== 'web') return null
  if (Array.isArray(platform) && !platform.includes('web')) return null

  return pickExportEntry(asRecord(pkg.exports)['./client'])
}

/**
 * 读补丁行里**每一个**带浏览器半的子包（T-484）。
 *
 * 上游契约：`cordis.patch.yml` 的 `insert` 行是独立 npm 包，`name` 是真包名；
 * 子包的 `dsh.client` + `exports["./client"]` 就是它的浏览器产物。主包只负责
 * 「按注册表续接」，自己一节都不内置 —— 所以缺它们不是少一块样式，是**整页消失**。
 *
 * 首行（主包自身）、`disabled: true` 的行、以及没声明 `dsh.client` 的纯宿主子包都跳过。
 * 任何一步失败都**静默跳过**：兄弟半缺席不该拦住主半，否则一个包装残缺就把整个插件弄红。
 */
function readClientSiblings(
  extDir: string,
  manifest: Record<string, unknown>,
  mainPackageName: string | null
): ClientHalfSibling[] {
  const siblings: ClientHalfSibling[] = []
  const seen = new Set<string>()
  if (mainPackageName !== null) seen.add(mainPackageName)

  for (const row of readPatchRows(extDir, manifest).rows) {
    if (row.disabled) continue
    const packageName = row.name.trim()
    if (packageName === '' || seen.has(packageName)) continue
    seen.add(packageName)
    if (!isSafePackageName(packageName)) continue

    const pkgDir = join(extDir, 'node_modules', ...packageName.split('/'))
    const clientEntry = clientEntryOfPackage(pkgDir)
    if (clientEntry === null) continue

    const relative = normalize(clientEntry.replace(/^\.\//, ''))
    if (relative.startsWith('..') || relative.includes(`..${sep}`)) continue
    const file = join(pkgDir, relative)
    if (!existsSync(file)) continue

    try {
      siblings.push({
        packageName,
        entry: `./node_modules/${packageName}/${relative.replace(/\\/g, '/')}`,
        source: readFileSync(file, 'utf8')
      })
    } catch {
      // 读不了就跳过 —— 见函数头。
    }
  }

  return siblings
}

/**
 * 读一个扩展的浏览器半源码。
 *
 * `entry` 来自清单，而清单可能是**手写的**（`extension/install-from-folder` 那条老路），
 * 所以路径必须落回扩展目录之内：`../../` 这种写法不该因为「清单是我们自己写的」就放行。
 */
export async function readClientBundle(
  extensionId: string,
  extensionsRoot: string = resolveDataPath('extensions')
): Promise<ClientBundleReadResult> {
  if (!/^[a-z0-9_-]{2,64}$/.test(extensionId)) {
    return { ok: false, extensionId, code: 'bad-id', reason: `扩展 id 不合法：${extensionId}` }
  }

  const extensionDir = join(extensionsRoot, extensionId)
  const manifestPath = join(extensionDir, 'extension.json')
  if (!existsSync(manifestPath)) {
    return { ok: false, extensionId, code: 'no-manifest', reason: `没有找到扩展清单：${manifestPath}` }
  }

  let manifest: Record<string, unknown>
  try {
    manifest = asRecord(JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, '')))
  } catch (error) {
    return {
      ok: false,
      extensionId,
      code: 'bad-manifest',
      reason: `扩展清单读不出来：${error instanceof Error ? error.message : String(error)}`
    }
  }

  const entry = typeof manifest.dshClientEntry === 'string' ? manifest.dshClientEntry.trim() : ''
  if (entry === '') {
    return {
      ok: false,
      extensionId,
      code: 'no-client-half',
      reason: '这个插件没有浏览器半（清单里没有 dshClientEntry）'
    }
  }

  const relative = normalize(entry.replace(/^\.\//, ''))
  if (relative.startsWith('..') || relative.includes(`..${sep}`)) {
    return { ok: false, extensionId, code: 'escape', reason: `浏览器半入口越出了扩展目录：${entry}` }
  }

  const file = join(extensionDir, relative)
  if (!existsSync(file)) {
    return { ok: false, extensionId, code: 'missing-file', reason: `清单写了 ${entry}，但文件不存在` }
  }

  try {
    const source = await readFile(file, 'utf8')
    const packageName = packageNameOfEntry(entry)
    return {
      ok: true,
      extensionId,
      entry,
      source,
      // 手写清单可能把产物放在 `node_modules` 之外 —— 那种情况没有包名可登记，退回扩展 id。
      packageName: packageName ?? extensionId,
      // T-484：补丁行的浏览器半。空数组 = 这个插件没有子包（`dshmarket` / `dsh-media-desk` 就是这样）。
      siblings: readClientSiblings(extensionDir, manifest, packageName)
    }
  } catch (error) {
    return {
      ok: false,
      extensionId,
      code: 'read-failed',
      reason: `浏览器半源码读不出来：${error instanceof Error ? error.message : String(error)}`
    }
  }
}

/**
 * T-445：这台扩展有没有**浏览器半**，同步答。
 *
 * 与 `readClientBundle` 同一套口径（清单 `dshClientEntry` 非空、不越界、文件在），
 * 但**不读源码** —— 状态分级是高频调用，为判定「这插件有没有产出」去读几十 KB 体文件不值。
 * 只给「三样全零」那条失败判据用，不把 `readClientBundle` 换掉（那边要真源码）。
 */
export function hasClientHalf(
  extensionDir: string,
  manifest: Record<string, unknown>
): boolean {
  const entry = typeof manifest.dshClientEntry === 'string' ? manifest.dshClientEntry.trim() : ''
  if (entry === '') return false
  const relative = normalize(entry.replace(/^\.\//, ''))
  if (relative.startsWith('..') || relative.includes(`..${sep}`)) return false
  return existsSync(join(extensionDir, relative))
}

/**
 * 方法表：`extension-js/client-bundle`。
 *
 * 和安装那三条同一域（`extension-js:` 前缀整域转发，加方法不用改 Rust）。
 */
export const extensionClientBundleHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
  'extension-js/client-bundle': async (params) => {
    const record = asRecord(params)
    const extensionId = typeof record.extensionId === 'string' ? record.extensionId.trim() : ''
    if (extensionId === '') return { ok: false, extensionId: '', code: 'bad-id', reason: '没给 extensionId' }
    return readClientBundle(extensionId)
  }
}
