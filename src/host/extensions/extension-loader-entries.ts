/**
 * T-499 刀 3b：扩展在官方 Loader 树里的座位。
 *
 * ## 一条扩展 = 一个条目
 *
 * 条目的 `name` 指向**桥模块**（`extension-host-bridge.ts`），不是插件本体 ——
 * 因为服务只能在「条目自己的 ctx 上」覆盖才不会撞名（探针 A/B）。
 * 插件本体、扩展目录、它自己的配置，全塞进条目的 `config` 交给桥。
 *
 * ## 为什么不直接 `ctx.plugin()`
 *
 * 之前每个扩展一个私有 `new Context()`，插件跑得挺好，但 `configEditor.entries()`
 * 只认 `parent.tree.ctx.fiber.entry.id === 'include'` 的条目 —— 私有容器里的东西
 * 它一辈子看不见，设置卡永远只有座位没有内容（T-507 §6.3）。
 *
 * ## 落盘吗
 *
 * 不落。探针 C（`.wishful-claw/notes/probe-t499-3b-write.mjs`）实测：`tree.create` /
 * `tree.remove` 之后 `cordis.yml` 仍是 `[]`，`commit` 只发 `loader/config-update`。
 * 所以动态条目不会在下次启动时被 `mountRootInclude` 抢着加载 —— 启停仍由我们自己的
 * `runtimeStates` 说话（D-003）。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sharedVendorLoader } from './extension-vendor-services'
import { ensureHostBridgeModule, type HostBridgeConfig } from './extension-host-bridge'
import { ensureProfileEntryRow, readProfileEntryConfig, removeProfileEntryRow } from './profile-patch-rows'

/** `include` 条目在官方树里的 id（`dsh-app-boot` 的约定，探针第 1 条）。 */
const INCLUDE_ID = 'include'

/** fiber 状态里代表「已挂上」的值（cordis：0 = pending，2 = active，5 = disposed）。 */
const FIBER_ACTIVE = 2

interface EntryLike {
  options: { id: string }
  fiber?: { state?: number }
  parent: { tree: TreeLike }
}

interface TreeLike {
  create: (options: Record<string, unknown>) => Promise<string>
  remove: (id: string) => void
}

interface LoaderFace {
  resolve: (id: string) => EntryLike
  await?: () => Promise<unknown>
}

/** 建条目的入参。`entries` 是这条扩展要启动的插件入口（`file://` URL + 配置）。 */
export interface ExtensionEntryInput {
  extensionId: string
  dir: string
  entries: { spec: string; pluginConfig: unknown }[]
  manifest: Record<string, unknown>
}

/** 建条目的结果。`state` 是**主条目**（插件本体）的官方 fiber 状态（`undefined` = 还没起来）。 */
export interface ExtensionEntryResult {
  /** 这次建的全部条目的树本地 id（拆时逐个 remove）。 */
  entryIds: string[]
  /** 主条目的全局 id（`loader.resolve` 认这个，形如 `include:<本地 id>`）。 */
  resolveId: string
  state: number | undefined
}

/** 条目 id 规则：一条扩展可能有多个插件入口（清单里多条 cordis 工具），用序号区分。 */
function entryIdFor(extensionId: string, index: number): string {
  // 只留 loader 认的安全字符：扩展 id 本身是目录名（`@scope/name` 的 `/` 会被当成嵌套路径）。
  const safe = extensionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return `wishful-ext-${safe}-${String(index)}`
}

/** 桥条目的 id：与插件条目平级、但不与插件自己的行 id 抢。 */
function bridgeEntryIdFor(extensionId: string): string {
  const safe = extensionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return `wishful-bridge-${safe}`
}

/**
 * T-509 实测补：条目 id 必须用**包自己 patch 声明的行 id**，市场才认得出「它是活的」。
 *
 * dshmarket 的 `/dsh-market/installed` 判活有两条路（`lib/routes.js#liveNames` +
 * `lib/verify.js#carriedRowLive`）：
 *   1. `entry.options.name` 等于包名 —— 我们的条目 name 是桥的 `file://` URL，认不出；
 *   2. `entry.options.id` 属于该包 `cordis.patch.yml` 里 insert 的行 —— 认得出。
 *
 * 我们原先的 id 是 `wishful-ext-<id>-0`，两条都不占，于是市场把每一个装好的插件都判成
 * 「已停用(市场开关或补丁层)」（实测原文），而壳这边显示已启用 —— 两本账对不上。
 * 行 id 本来就是包自己声明要插进配置的那一行（`- insert: - id: dsh-market`），
 * 我们替它立这一行，id 照抄，不是伪造。
 */
function declaredRowId(dir: string): string | null {
  const root = join(dir, 'node_modules')
  let names: string[]
  try {
    names = readdirSync(root)
  } catch (error) {
    // 静默回退是上一次实测的坑：id 没换成行 id，市场就判「已停用」，而日志一个字都不说。
    process.stderr.write(`[extension] 行 id 读不到（${root}）：${error instanceof Error ? error.message : String(error)}\n`)
    return null
  }
  const packages: string[] = []
  for (const name of names) {
    if (name.startsWith('.')) continue
    if (!name.startsWith('@')) {
      packages.push(name)
      continue
    }
    try {
      for (const sub of readdirSync(join(root, name))) packages.push(`${name}/${sub}`)
    } catch {
      // 读不动的 scoped 目录跳过：没有行 id 只是回退到 `wishful-ext-*`。
    }
  }
  for (const name of packages) {
    const patch = join(root, name, 'cordis.patch.yml')
    if (!existsSync(patch)) continue
    const id = firstInsertId(readFileSync(patch, 'utf8'))
    // loader 的 id 会进 YAML/路径，只接受安全字符；不合格就交给回退规则。
    if (id !== null && /^[A-Za-z0-9._-]+$/.test(id)) return id
  }
  process.stderr.write(`[extension] 行 id 没找到（${dir}）：候选包 ${packages.join(',') || '（空）'}\n`)
  return null
}

/** patch 文本里 `- insert:` 下第一条 `id:`（包自己声明的行 id）。 */
function firstInsertId(text: string): string | null {
  let inInsert = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '')
    if (/^\s*-\s*insert:\s*$/.test(line)) {
      inInsert = true
      continue
    }
    if (!inInsert) continue
    const matched = /^\s*-\s*id:\s*(\S+)\s*$/.exec(line)
    if (matched) return matched[1].replace(/^["']|["']$/g, '')
  }
  return null
}

function requireLoader(): LoaderFace {
  const loader = sharedVendorLoader() as LoaderFace | null
  if (!loader || typeof loader.resolve !== 'function') {
    throw new Error('官方 Loader 未就绪：扩展进不了树（T-499 刀 2 的树没立起来）')
  }
  return loader
}

/** `include` 子树：所有扩展条目都挂在这下面，`configEditor` 才看得见。 */
function includeTree(loader: LoaderFace): TreeLike {
  const include = loader.resolve(INCLUDE_ID)
  const tree = (include as unknown as { subgroup?: { tree?: TreeLike } }).subgroup?.tree
  if (!tree || typeof tree.create !== 'function') {
    throw new Error('`include` 条目没有子树：官方 boot 的根配置可能没挂上')
  }
  return tree
}

/**
 * 在 `include` 子树里给一个扩展建条目，等它落定后回报 fiber 状态。
 *
 * 建不出来就抛：调用方（`ensureRuntime`）把消息放进 `state.error` 如实报出去，
 * 不假装「插件在跑」（D-002）。
 */
/**
 * T-511 刀三：在 `include` 子树里给一个扩展建**两条（或更多）条目**，等它们落定后回报状态。
 *
 * ## 为什么不再是「一条桥条目」
 *
 * `settings.describe()` 只认「有 `runtime.Config` + 有 volatile 字段」的条目。桥模块本身没有
 * `Config`（它就是一层转交），所以无论插件有多少配置项，描出来永远是 **0 条** ——
 * trae / qoder 的设置卡有座位没内容，勾了也保存不了（T-511 §二）。
 *
 * 现在：
 *
 * - **插件本体条目**：每个入口一条，`name` = 插件自己的 `file://`，`config` = 它自己的配置。
 *   官方 configEditor 能读到它的 `Config`，设置卡才可写。
 * - **桥条目**：`entries` 置空，只留 `extensionId` / `dir` / `manifest`，职责只剩
 *   「跑补丁行 + 记状态账」；它不 import 插件本体，也不会抢设置卡的命名空间。
 *
 * 两条都是 `include` 的直接子条目（并行），所以插件条目**继承不到**桥条目 ctx 上的东西 ——
 * 这正是 T-510 刀二要把 `loader` / `desktopProfiles` / `desktopPnpm` 搬上共享容器的原因。
 *
 * 建不出来就抛：调用方（`ensureRuntime`）把消息放进 `state.error` 如实报出去，
 * 不假装「插件在跑」（D-002）。
 */
export async function createExtensionEntry(
  input: ExtensionEntryInput,
  index = 0
): Promise<ExtensionEntryResult> {
  const loader = requireLoader()
  const tree = includeTree(loader)
  const entryIds: string[] = []
  const rowId = index === 0 ? declaredRowId(input.dir) : null

  // 1) 插件本体：每个入口一条真条目。
  for (let i = 0; i < input.entries.length; i += 1) {
    const entry = input.entries[i]
    const id =
      (i === 0 ? rowId : null) ??
      entryIdFor(input.extensionId, input.entries.length === 1 ? index : i)
    // T-512：盘上那条覆盖行优先于清单里的 `config` —— 那是用户在设置卡里保存过的值，
    // 不读它的话「保存」只在本次运行有效，重启即回默认（实测 describe.user=true / value=false）。
    const stored = i === 0 ? await readProfileEntryConfig(id) : undefined
    // 只在真读到保存值时说话：每个插件每启动一次刷一行「无」没有信息量。
    if (stored !== undefined) {
      process.stderr.write(`[extension] ${input.extensionId} 采用盘上保存的配置：${JSON.stringify(stored)}\n`)
    }
    const created = await tree.create({
      id,
      name: entry.spec,
      config: (stored ?? entry.pluginConfig ?? {}) as Record<string, unknown>,
      // 不隔离（2026-11-26 实机定，D-011）：官方服务全局一份，隔离只会让插件看不见
      // 本该继承的 `fs` / `skills` / `llm`，代价在 T-508 已经付过一次。
      isolate: {}
    })
    entryIds.push(typeof created === 'string' ? created : id)
    // T-512：主入口这一行必须**落进用户层补丁**，否则官方 `configEditor.edit()` 对账时
    // 在盘上组合里找不到它（`patch: entry … not found` → `?? {}` 与 `next` 不等），
    // 插件的设置卡永远「勾了保存不了」。根因与实测写在 `dsh-platform.ts` 的
    // `ensureProfileEntryRow` 头上；profile 目录是宿主那侧，不传扩展目录。
    if (i === 0) ensureProfileEntryRow({ id, name: entry.spec, config: entry.pluginConfig ?? {} })
  }

  // 2) 桥条目：只做补丁行 + 状态账（`entries: []` 意味着它不导任何插件）。
  const bridgeConfig: HostBridgeConfig = {
    extensionId: input.extensionId,
    dir: input.dir,
    entries: [],
    manifest: input.manifest
  }
  const bridgeId = bridgeEntryIdFor(input.extensionId)
  const bridged = await tree.create({
    id: bridgeId,
    name: ensureHostBridgeModule(),
    config: bridgeConfig,
    isolate: {}
  })
  entryIds.push(typeof bridged === 'string' ? bridged : bridgeId)

  // 条目的异步生命（import + apply）不 await 就查 fiber，永远像「没起来」（探针第 3 条同因）。
  await loader.await?.()

  // 诊断（T-511 刀三）：本体条目 pending 时不能只剩一句「没注册路由」——
  // 是哪个条目、卡在哪个服务，必须看得见（D-002）。
  for (const id of entryIds) {
    const globalId = id.includes(':') ? id : `${INCLUDE_ID}:${id}`
    try {
      const entry = loader.resolve(globalId) as unknown as {
        fiber?: { state?: number; error?: unknown; inject?: unknown }
      }
      const fiber = entry.fiber
      const error = fiber?.error
      process.stderr.write(
        `[extension] 条目 ${id} 状态=${String(fiber?.state ?? '无 fiber')}` +
          (error ? ` 错误=${error instanceof Error ? error.message : String(error)}` : '') +
          '\n'
      )
    } catch (diagnoseError) {
      process.stderr.write(
        `[extension] 条目 ${id} 读不到：${diagnoseError instanceof Error ? diagnoseError.message : String(diagnoseError)}\n`
      )
    }
  }

  // 回报**主条目**（第一条插件本体）的状态：桥条目成功不代表插件起来了。
  const primaryId = entryIds[0] ?? bridgeId
  const resolveId = primaryId.includes(':') ? primaryId : `${INCLUDE_ID}:${primaryId}`
  let state: number | undefined
  for (const candidate of [resolveId, primaryId]) {
    try {
      state = loader.resolve(candidate).fiber?.state
      break
    } catch {
      state = undefined
    }
  }
  return { entryIds, resolveId, state }
}

/** 条目是否真的挂上了（`pending` 与 `disposed` 都不算）。 */
export function isEntryActive(result: ExtensionEntryResult): boolean {
  return result.state === FIBER_ACTIVE
}

/**
 * 摘掉一个扩展的条目。
 *
 * `tree.remove` 认**树本地 id**，不认 `include:<id>`（探针 B 撞过这条：
 * `cannot resolve entry include:probe-bridge-entry`）。
 */
export function removeExtensionEntry(entryId: string): void {
  const loader = requireLoader()
  const localId = entryId.includes(':') ? entryId.slice(entryId.lastIndexOf(':') + 1) : entryId
  // T-512：树上的座位收了，盘上那一行也要收 —— 留着的话下次启动官方会把一个
  // 指向已删目录的 `file://` 当活条目组合进去。桥条目没有盘上行，这里是空转。
  removeProfileEntryRow(localId)
  try {
    loader.resolve(entryId).parent.tree.remove(localId)
  } catch {
    // 已经不在树上（重复释放 / 树没立起来）：释放是幂等动作，不报错。
  }
}

/** 诊断：当前树上有哪些扩展条目（`extension:list` 与日志用）。 */
export function listExtensionEntryIds(): string[] {
  const loader = sharedVendorLoader() as (LoaderFace & { entries?: () => Iterable<EntryLike> }) | null
  if (!loader || typeof loader.entries !== 'function') return []
  // 条目 id 已改成包自己的行 id（见 `declaredRowId`），不能再按前缀认；
  // 桥条目的配置里一定有 `extensionId`，那才是「这是我们的条目」的判据。
  return [...loader.entries()]
    .filter((entry) => {
      const config = (entry.options as { config?: { extensionId?: unknown } }).config
      return typeof config?.extensionId === 'string'
    })
    .map((entry) => String(entry.options?.id ?? '?'))
}
