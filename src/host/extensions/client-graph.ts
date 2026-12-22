/**
 * T-424：客户端插件发现与图生成（`WebBootGraph`）。
 *
 * ## 为什么需要它
 *
 * dshmarket 的界面不在包里的 node 半，在 `client/` 浏览器半，靠 `package.json` 的
 * `dsh.client` 声明被发现。dsh 官方由 `@deepseek-ai/dsh-client-modules` 干这件事：
 * 扫条目 → 挑声明了 `dsh.client` 的包 → 读它的 `exports["./client"]` → 按模块图排序 →
 * 组装引导图。我们手写的 `dsh-module-loader.ts` 只实现了消费端（`__ModuleLoader__.load`），
 * **谁扫、谁排序、谁组装没有** —— 所以插件装进来了，界面永远不出来。
 *
 * 这一刀只做「算」。送与执行在 T-425。
 *
 * ## 数据源
 *
 * 读 `install-runner` 落的 `extension.json`（`dshClientEntry` / `dshClient` 是它如实转写的），
 * 不回头再读一遍包的 `package.json` —— 一处真相，两处读迟早漂。
 *
 * ## 为什么纯函数、无跨调用缓存
 *
 * 装完插件要立刻可见，快照会让新条目看不见；产物只做 `stat`（mtime + size）参与 `rev`，
 * 不进内存缓存 —— 真需要优化时再加，现在先正确。
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDataPath } from '../lib/data-dir'

/** 宿主自带的基线模块：插件 `require` 它们时命中平台单例，不进 `external`。 */
export const BASELINE_MODULES: ReadonlySet<string> = new Set([
  'react',
  'react-dom',
  'react/jsx-runtime',
  '@deepseek-ai/dsh-client-ui-primitives'
])

/** 产物下发路由前缀（T-425 实现，这里只负责拼 URL）。 */
export const CLIENT_ASSET_PREFIX = '/api/client-plugins/'

export function clientAssetUrl(id: string): string {
  return `${CLIENT_ASSET_PREFIX}${encodeURIComponent(id)}.js`
}

export interface WebBootEntry {
  /** 条目名 == 包名（`require` 按它解析）。 */
  id: string
  /** T-694：扩展目录 id（渲染层 loader 的候选 id 是它；包名不一定等于目录名）。 */
  extensionId: string
  /** 相对文档的产物地址。 */
  url: string
  /** 产物修订号：内容变则变，用于判断「要不要重新引导」。 */
  rev: string
  /** 包名依赖边：这些包的工厂必须先到。 */
  inject: string[]
  /** 阶段一预取。 */
  immediately: boolean
  /** 该行额外请求的非基线模块。 */
  external: string[]
}

export interface WebBootBatch {
  phase: 'bootstrap' | 'application'
  /** 本批次要插入的脚本 id，顺序与 `entries` 一致。 */
  entries: string[]
}

/** 图里被跳过的条目。面板/日志用它解释「为什么这个插件没界面」。 */
export interface SkippedClient {
  extensionId: string
  reason: string
}

export interface WebBootGraph {
  rev: string
  entries: WebBootEntry[]
  batches: WebBootBatch[]
  skipped: SkippedClient[]
}

interface Candidate {
  extensionId: string
  id: string
  dir: string
  /** 相对扩展目录的产物路径（以 `./` 开头）。 */
  clientEntry: string
  inject: string[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function readManifest(dir: string): Record<string, unknown> | null {
  const file = join(dir, 'extension.json')
  if (!existsSync(file)) return null
  try {
    // 同 `readManifest`：记事本另存 UTF-8 会写 BOM，JSON.parse 不跳。
    return asRecord(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')))
  } catch {
    return null
  }
}

/**
 * 从产物路径推包名：`./node_modules/<pkg>/...`。
 *
 * 不能用清单里的 `name` —— 它是**显示名**（`dsh 文件工具（真机验证用）` 这种），
 * 而 `require` 要的是包名。`node_modules` 路径段是安装事实，比任何自述都硬。
 */
function packageNameOf(clientEntry: string, fallback: string): string {
  const normalized = clientEntry.replace(/\\/g, '/')
  const marker = 'node_modules/'
  const at = normalized.indexOf(marker)
  if (at < 0) return fallback
  const parts = normalized.slice(at + marker.length).split('/')
  if (parts[0]?.startsWith('@') && parts.length >= 3) return `${parts[0]}/${parts[1]}`
  if (parts.length >= 2 && parts[0]) return parts[0]
  return fallback
}

/** 收集候选：有 `dshClientEntry`、`platform` 含 web（或未声明）。 */
function collectCandidates(root: string, skipped: SkippedClient[]): Candidate[] {
  if (!existsSync(root)) return []

  let dirs: string[]
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }

  const candidates: Candidate[] = []
  for (const dir of dirs.sort()) {
    const manifest = readManifest(join(root, dir))
    if (manifest === null) continue

    const client = asRecord(manifest.dshClient)
    const clientEntry = typeof manifest.dshClientEntry === 'string' ? manifest.dshClientEntry.trim() : ''
    if (client === null || clientEntry === '') continue

    const platform = client.platform
    if (typeof platform === 'string' && platform !== 'web') {
      skipped.push({ extensionId: dir, reason: `platform=${platform}，不是 web` })
      continue
    }
    // `platform` 也可以是数组；只认 web。
    if (Array.isArray(platform) && !platform.includes('web')) {
      skipped.push({ extensionId: dir, reason: `platform=${platform.join('|')}，不是 web` })
      continue
    }

    const inject = Array.isArray(client.inject)
      ? client.inject.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : []

    candidates.push({
      extensionId: dir,
      id: packageNameOf(clientEntry, typeof manifest.name === 'string' ? manifest.name : dir),
      dir,
      clientEntry,
      inject
    })
  }
  return candidates
}

/** 产物确实落盘了吗。返回 null 表示缺失。 */
function artifactRevision(dir: string, clientEntry: string): string | null {
  const file = join(dir, clientEntry.replace(/^\.\//, ''))
  if (!existsSync(file)) return null
  try {
    const stat = statSync(file)
    return `${stat.size}:${Math.floor(stat.mtimeMs)}`
  } catch {
    return null
  }
}

/**
 * 拓扑排序：被 `inject` 的包行在前。
 *
 * 成环的行挑出来放进 `skipped`，**其余行照常出图** —— 一个坏插件不该让整个客户端起不来。
 */
function orderByDependencies(
  candidates: Candidate[],
  skipped: SkippedClient[]
): Candidate[] {
  const byId = new Map<string, Candidate>()
  for (const candidate of candidates) byId.set(candidate.id, candidate)

  const ordered: Candidate[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const cyclic = new Set<string>()
  // 当前 DFS 路径。命中 `visiting` 时要把**栈上那段**全部标记成环，
  // 只标回边起点会漏掉环上的其它节点（A→B→A 会把 B 放出去）。
  const path: string[] = []

  const visit = (candidate: Candidate): void => {
    const current = state.get(candidate.id)
    if (current === 'done') return
    if (current === 'visiting') {
      const from = path.indexOf(candidate.id)
      for (const id of path.slice(from < 0 ? 0 : from)) cyclic.add(id)
      return
    }
    state.set(candidate.id, 'visiting')
    path.push(candidate.id)
    for (const dependency of candidate.inject) {
      const target = byId.get(dependency) // 只排图内的边；图外的（平台/外置）不参与
      if (target !== undefined) visit(target)
    }
    path.pop()
    state.set(candidate.id, 'done')
    ordered.push(candidate)
  }

  for (const candidate of candidates) visit(candidate)

  for (const candidate of candidates) {
    if (cyclic.has(candidate.id)) {
      skipped.push({
        extensionId: candidate.extensionId,
        reason: `环形依赖，已踢出图（${candidate.inject.join(' → ')}）`
      })
    }
  }

  return ordered.filter((candidate) => !cyclic.has(candidate.id))
}

/**
 * 算出引导图。
 *
 * 每次调用重建：装完插件立刻可见。`rev` 由参与行 + 各自产物的 size/mtime 合成，
 * 内容变则 `rev` 变，渲染层据此判断要不要重新引导。
 */
export function buildWebBootGraph(root: string = resolveDataPath('extensions')): WebBootGraph {
  const skipped: SkippedClient[] = []
  const candidates = collectCandidates(root, skipped)

  const usable: Candidate[] = []
  const revisions = new Map<string, string>()
  for (const candidate of candidates) {
    const revision = artifactRevision(join(root, candidate.dir), candidate.clientEntry)
    if (revision === null) {
      skipped.push({
        extensionId: candidate.extensionId,
        reason: `声明了 dsh.client，但产物不存在：${candidate.clientEntry}`
      })
      continue
    }
    revisions.set(candidate.id, revision)
    usable.push(candidate)
  }

  const ordered = orderByDependencies(usable, skipped)
  const present = new Set(ordered.map((candidate) => candidate.id))

  const entries: WebBootEntry[] = ordered.map((candidate) => ({
    id: candidate.id,
    extensionId: candidate.extensionId,
    url: clientAssetUrl(candidate.id),
    rev: revisions.get(candidate.id) ?? '',
    inject: [...candidate.inject],
    immediately: candidate.inject.length === 0,
    // 基线由宿主提供；图内的包走依赖边；剩下的是该行真要额外请求的外部模块。
    external: candidate.inject.filter(
      (dependency) => !BASELINE_MODULES.has(dependency) && !present.has(dependency)
    )
  }))

  const bootstrap = entries.filter((entry) => entry.immediately).map((entry) => entry.id)
  const application = entries.filter((entry) => !entry.immediately).map((entry) => entry.id)
  const batches: WebBootBatch[] = []
  if (bootstrap.length > 0) batches.push({ phase: 'bootstrap', entries: bootstrap })
  if (application.length > 0) batches.push({ phase: 'application', entries: application })

  const hash = createHash('sha1')
  for (const entry of entries) hash.update(`${entry.id}@${revisions.get(entry.id) ?? ''};`)
  const rev = hash.digest('hex').slice(0, 16)

  return { rev, entries, batches, skipped }
}

/** 图里某条目的产物绝对路径。**只认图里有的 id**，不拼外部传入的路径。 */
export function clientAssetPath(
  id: string,
  root: string = resolveDataPath('extensions')
): string | null {
  // 先按图判定：产物缺失、成环被踢出的条目不在图里，一律不供。
  if (!buildWebBootGraph(root).entries.some((entry) => entry.id === id)) return null
  for (const candidate of collectCandidates(root, [])) {
    if (candidate.id !== id) continue
    if (artifactRevision(join(root, candidate.dir), candidate.clientEntry) === null) return null
    return join(root, candidate.dir, candidate.clientEntry.replace(/^\.\//, ''))
  }
  return null
}
