/**
 * T-512：**用户层补丁**（`cordis.patch.yml`）里「我们替插件立的那一行」的维护。
 *
 * ## 为什么需要这一层
 *
 * 官方 `configEditor.edit()`（`@deepseek-ai/dsh-config-editor/lib/index.js:121`）写完配置要
 * 对账：它用 `readProfilePatches("dsh", profile, …)` 重新组合 **bundle 层 + 本文件 + home 层
 * + overlays**，`composeEntries` 以**空数组**为底 —— 只有「insert 进组合里」的行才找得到；
 * 找不到就 `patch: entry … not found`，`?? {}` 与 `next` 一比必然不等，于是报
 * `Configuration for "X" is overridden by a home patch or command-line overlay`。
 *
 * 插件条目是运行时 `tree.create()` 出来的**动态条目**（`extension-loader-entries.ts`），盘上
 * 原本没有这一行 —— 于是插件的设置卡「勾了保存不了」，而市场自己装的插件（行在市场写的
 * `cordis.patch.yml` 里）一直是好的。实测：手工把这一行补进本文件，探针
 * `.wishful-work/notes/t511-settings-mutate.js` 当场 `ok: true`。
 *
 * 另一半是**读回**：`edit()` 只把新值塞进条目 fiber 并写盘；下次启动条目由我们重建，
 * config 必须取盘上那条覆盖行，否则「保存」只在本次运行有效（实测 describe.user=true 而
 * value=false）。
 *
 * ## 文本级、只追加
 *
 * 这份文件是**官方与市场共有的用户层**：市场会往里写它自己的行、用户可能手改。
 * 所以这里不 dump YAML（那会连带丢注释、改格式、和市场的写入打架），只在最后一个 `insert:`
 * 组末尾补三行；`config` 用 JSON 写法 —— JSON 本身就是合法 YAML 流式标量。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshHostDir, loadVendorModule } from './dsh-platform'

/**
 * profile 的**用户层补丁**文件名（官方 `PROFILE_PATCH_FILENAME` 同值）。
 *
 * 它比根配置更「有身份」：`readProfilePatches` 只把这一层（与 bundle 层、home 层、overlays）
 * 组合起来交给 `configEditor` 对账，`configEditor.edit()` 也只写这一个文件。
 */
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/** 一行补丁：与 `cordis.patch.yml` 的 `insert` 行同形状。 */
export interface ProfileEntryRow {
  id: string
  name: string
  config: unknown
}

/**
 * 把插件条目的**这一行**写进用户层补丁，幂等。
 *
 * 有该 id 的 insert 行就一个字节都不动（配置归 `configEditor` 写），没有才补三行。
 * 只认**insert 组里那一行**（缩进 ≥2）：官方 `edit()` 会另加一条顶层裸行 `- id: X` +
 * `config:` 做覆盖，那是「已经写过的配置」，不是「条目已声明」。
 */
export function ensureProfileEntryRow(row: ProfileEntryRow, dir: string = dshHostDir()): void {
  if (!/^[A-Za-z0-9._-]+$/.test(row.id)) return
  mkdirSync(dir, { recursive: true })
  const file = join(dir, PROFILE_PATCH_FILENAME)
  const lines = existsSync(file) ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/) : []
  const hasRow = lines.some((line) => /^\s{2,}-\s*id:\s*(\S+)\s*$/.exec(line)?.[1] === row.id)
  if (hasRow) return

  const block = [
    `    - id: ${row.id}`,
    `      name: '${row.name.replace(/'/g, "''")}'`,
    `      config: ${flowScalar(row.config)}`
  ]
  const insertAt = lastInsertGroupEnd(lines)
  if (insertAt < 0) {
    const head = lines.filter((line, index) => line.trim() !== '' || index < lines.length - 1)
    const tail = head.length > 0 && head[head.length - 1].trim() === '' ? head.slice(0, -1) : head
    writeFileSync(file, `${[...tail, '- insert:', ...block].join('\n')}\n`, 'utf8')
    return
  }
  const next = [...lines.slice(0, insertAt), ...block, ...lines.slice(insertAt)]
  writeFileSync(file, `${next.join('\n').replace(/\n{3,}/g, '\n\n')}\n`, 'utf8')
}

/**
 * T-534：清掉用户层补丁里指向**已不存在的** `file://` 模块的那些行（返回剔掉的条数）。
 *
 * 上面的 `removeProfileEntryRow` 只在「插件被卸下」那条路上被调用。但插件目录也会被别的路
 * 径搬走：T-534 把旧验证靶子移进 `.trash`、用户自己删了目录、或者一次不完整的清理。
 * 那时行还指着 ghost，官方组合会把这一行当活条目去解析 —— 一条永远 pending 的条目，
 * 每次启动都白试一次（日志里能看到「行 id 没找到」或直接静默）。
 *
 * 判据只认「`file://` 且文件确实不在」：裸包名（官方或市场写的真包行）、相对路径、解析不
 * 了的值，一律原样保留 —— 这些都有别的解析路径，不能拿「此刻文件不在」当理由删。
 */
export function pruneGhostEntryRows(dir: string = dshHostDir()): number {
  const file = join(dir, PROFILE_PATCH_FILENAME)
  if (!existsSync(file)) return 0
  const lines = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)

  // 只认 insert 组里（缩进 ≥4）的 `- id:`，它下面第一条 `name:` 就是它的模块地址。
  const ghostIds = new Set<string>()
  for (let index = 0; index < lines.length; index += 1) {
    const idMatch = /^(\s*)-\s*id:\s*(\S+)\s*$/.exec(lines[index])
    if (!idMatch || indentOf(lines[index]) < 4) continue
    for (let probe = index + 1; probe < lines.length; probe += 1) {
      const nameMatch = /^\s+name:\s*(.+)$/.exec(lines[probe])
      if (!nameMatch) continue
      const url = nameMatch[1].trim().replace(/^['"]|['"]$/g, '')
      if (url.startsWith('file://')) {
        try {
          if (!existsSync(fileURLToPath(url))) ghostIds.add(idMatch[2])
        } catch {
          // 解析不了就不当 ghost —— 宁可留一行，不能删错一行。
        }
      }
      break
    }
  }

  let removed = 0
  for (const id of ghostIds) {
    if (removeProfileEntryRow(id, dir)) removed += 1
  }
  return removed
}

/**
 * 扩展被卸下 / 停用时，把它那一行从用户层补丁里摘掉（返回是否真删了）。
 *
 * 留着不留：行还指着已删的目录时，下次启动官方组合会把这一行当「活条目」，
 * `reconcileProfilePatches` 会照它去解析一个不存在的 `file://` —— 那是一条永远 pending 的条目。
 */
export function removeProfileEntryRow(id: string, dir: string = dshHostDir()): boolean {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return false
  const file = join(dir, PROFILE_PATCH_FILENAME)
  if (!existsSync(file)) return false
  let lines = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
  let removed = false

  // 两处都要删：insert 组里那行（声明）+ 顶层裸行（官方 `edit()` 写的配置覆盖）。
  // 只删前者，覆盖行会留在组合里变成一条 `patch: entry … not found` 的死行。
  for (;;) {
    const at = lines.findIndex((line) => line.trim() === `- id: ${id}`)
    if (at < 0) break
    removed = true
    const indent = indentOf(lines[at])
    let end = at + 1
    while (end < lines.length) {
      const line = lines[end]
      if (line.trim() === '') {
        end += 1
        continue
      }
      if (indentOf(line) <= indent) break
      end += 1
    }
    lines = [...lines.slice(0, at), ...lines.slice(end)]
    // 组内空了就把这行组头也删掉：`- insert:` 无值是 null，官方会当普通行报 `patch: id is required`。
    const header = lines.findIndex(
      (line, index) => index >= 0 && /^\s{0,2}-\s*insert:\s*$/.test(line) && !hasInsertBody(lines, index)
    )
    if (header >= 0) lines.splice(header, 1)
  }
  if (!removed) return false

  const rest = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  writeFileSync(file, rest.length === 0 ? '[]\n' : `${rest}\n`, 'utf8')
  return true
}

/**
 * 读回某个条目在用户层补丁里的**覆盖配置**（官方 `configEditor.edit()` 写的那条顶层行）。
 *
 * 只认**顶层行**（无 `insert`）：那才是官方写的覆盖；`insert` 组里那行是条目声明，config 是
 * 清单值。解析失败一律当没有（回退清单值），不让一个手改坏的 YAML 把插件装载整个挡下来。
 */
export async function readProfileEntryConfig(
  id: string,
  dir: string = dshHostDir()
): Promise<unknown | undefined> {
  const file = join(dir, PROFILE_PATCH_FILENAME)
  if (!existsSync(file)) return undefined
  try {
    // 用官方同一个解析器（`loadOptionalPatches`）读这份文件：文件格式、`js` 标签、报错文案
    // 都跟 `readProfilePatches` 一致。不自己引 yaml 包 —— 它的主出口只有 AST 类，`load` 在
    // 内部子路径上，硬取会静默拿不到（实测过一次，表现为「盘上明明有行却读成无」）。
    const appBoot = (await loadVendorModule('@deepseek-ai/dsh-app-boot')) as
      | { loadOptionalPatches?: (binName: string, file: string) => unknown }
      | null
    const rows = appBoot?.loadOptionalPatches?.('dsh', file)
    if (!Array.isArray(rows)) return undefined
    let found: unknown
    for (const row of rows as { id?: unknown; insert?: unknown; config?: unknown }[]) {
      if (row?.id === id && row.insert === undefined) found = row.config
    }
    return found
  } catch {
    return undefined
  }
}

/** 最后一个顶层 `- insert:` 组的**末尾行号**（插在这一行之前）；没有组返回 -1。 */
function lastInsertGroupEnd(lines: string[]): number {
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (/^-\s*insert:\s*$/.test(lines[index])) start = index
  }
  if (start < 0) return -1
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    if (line.trim() === '') {
      // 空行不结束组，但不能把它算进组尾
      let probe = end
      while (probe < lines.length && lines[probe].trim() === '') probe += 1
      if (probe < lines.length && indentOf(lines[probe]) >= 4) {
        end = probe
        continue
      }
      break
    }
    if (indentOf(line) < 4) break
    end += 1
  }
  return end
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

/** 写进 YAML 的标量：JSON 文本本身就是合法的 YAML 流式写法。 */
function flowScalar(value: unknown): string {
  if (value === undefined) return '{}'
  try {
    return JSON.stringify(value) ?? '{}'
  } catch {
    return '{}'
  }
}

/** `insert:` 这一行之后，缩进 ≥4 的非空行还有没有（没有 = 空组）。 */
function hasInsertBody(lines: string[], headerIndex: number): boolean {
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (indentOf(line) < 4) return false
    return true
  }
  return false
}
