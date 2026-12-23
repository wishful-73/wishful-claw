/**
 * T-412 刀 1：宿主 vendor 的一代 dsh 平台包。
 *
 * ## 为什么需要它
 *
 * 从市场装的 dsh 插件把 `@deepseek-ai/dsh-*` 全写在 `peerDependencies` 里
 * （`dsh-agent-plugins-market@0.15.3` 有 25 条，除 cordis 外全是 `>=0.2.2-rc.3 <0.3.0-0`）。
 * 在 dsh 里这些包**本来就在宿主自己的 node_modules 里**，所以插件从不需要它们落地；
 * 我们不是 dsh，于是 `import '@deepseek-ai/dsh-session'` 一运行就 `ERR_MODULE_NOT_FOUND`。
 *
 * 所以宿主自己 vendor 一份 `@deepseek-ai/dsh` 的树，再靠 `dsh-loader.mjs` 的 resolve hook 兜住：
 * 扩展目录里有的先用自己的，没找到才落到这里。
 *
 * ## 目录
 *
 * `<全局数据目录>/dsh-host/`：不随安装包发（版本迭代快、体积不划算），
 * 跨版本保留（升级壳不该重装一遍 dsh 运行时）。
 *
 * ## 装什么
 *
 * 装的是 **`@deepseek-ai/dsh` 这一棵**（1 个聚合包、672 个传递依赖），不是逐个装插件
 * 声明的 peer。首版就是逐个装，`@deepseek-ai/dsh-error` 这种「精确版本的 peer」
 * 没落地，市场 `import` 到一半就炸。一棵树自洽，这是唯一可靠的做法。
 *
 * ## 版本
 *
 * 取插件 peer 里下限最高的那条范围（`>=0.2.2-rc.3 <0.3.0-0`）。
 * **绝不装 `latest`**：npm 上 `@deepseek-ai/dsh-session` 的 latest 是 `0.0.1-rc.1`，
 * 而市场要的是 `0.2.2-rc.*`，装上能 import 成功、缺导出（实测
 * `The requested module '@deepseek-ai/dsh-system-prompt' does not provide an export named
 * 'PERSONA_PREFIX_SECTION'`）。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { register, createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { pruneProfileRootRows } from './profile-root-rows'
import { logError, logInfo } from '../lib/logger'
import { resolveDataPath } from '../lib/data-dir'
import { npmChildEnv, resolveNpmCommand } from './install-runner'
import { scanExtensionIds } from './extension-directory-scan'
import { HOST_REQUIRED_VENDOR_PACKAGES, inspectVendorTree } from './dsh-vendor-tree'
import { compareVersions, floorOf } from './dsh-semver'
import { allowsPinnedDsh, chooseDshInstallSpec, PINNED_DSH_VERSION } from './dsh-install-spec'

export { chooseDshInstallSpec, PINNED_DSH_VERSION } from './dsh-install-spec'

/**
 * 参与「决定 dsh 代际」的包名。`@deepseek-ai/cordis` 刻意排除在外：它是容器本身，
 * 不是 dsh 平台包，拿它的版本去推 dsh 聚合包的版本会推出个 `~4.0.4` 的怪物。
 * （插件真要 import cordis 时，`dsh-loader.mjs` 仍会把它回落到 vendor。）
 */
const DSH_SPEC = /^(@deepseek-ai\/dsh-|dsh-)/

export function dshHostDir(): string {
  return resolveDataPath('dsh-host')
}

export function dshHostNodeModules(): string {
  return join(dshHostDir(), 'node_modules')
}

/** vendor 顶层是否有这个包（给 `dsh-loader.mjs` 的判据用，导出便于文档对齐）。 */
export function resolveVendorModule(specifier: string): string | null {
  const anchor = join(dshHostDir(), '__wishful_dsh_resolve.cjs')
  try {
    return createRequire(anchor).resolve(specifier)
  } catch {
    return null
  }
}

/** 从 vendor 加载一个模块（拿不到就 null，不抛）。 */
export async function loadVendorModule(
  specifier: string
): Promise<Record<string, unknown> | null> {
  const entry = resolveVendorModule(specifier)
  if (!entry) return null
  try {
    const mod: unknown = await import(pathToFileURL(entry).href)
    return (mod as Record<string, unknown>) ?? null
  } catch {
    return null
  }
}

let resolverRegistered = false

/**
 * 注册 ESM 解析回落。**只注册一次**，进程内全局生效。
 *
 * 放在这里而不是 `runtime.mjs` 顶部，是因为 vendor 目录要靠 `resolveDataPath()`
 * 算出来（依赖 sidecar 里的 `host-api` 垫片），而它在模块求值期还没准备好。
 * 运行期注册对**之后**发生的 import 生效 —— 扩展都是之后才 import 的。
 */
export function ensureDshResolverRegistered(): void {
  if (resolverRegistered) return
  resolverRegistered = true
  const hookUrl = new URL('./dsh-loader.mjs', import.meta.url)
  register(hookUrl.href, { data: { vendor: dshHostNodeModules() } })
  logInfo('main', `[dsh-host] 解析回落已注册 → ${dshHostNodeModules()}`)
}

/** vendor 目录里已装的那版（没有则 null）。 */
function installedVersion(name: string): string | null {
  const manifest = join(dshHostNodeModules(), ...name.split('/'), 'package.json')
  if (!existsSync(manifest)) return null
  try {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')) as {
      version?: unknown
    }
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

/**
 * 从已装扩展里收集 dsh 平台包的版本范围。
 *
 * 两个来源，都读：
 * 1. 扩展目录自己的 `package.json`（我们安装流水线合成的，通常只有 dependencies）；
 * 2. 扩展 `node_modules` 下每个包的 `package.json` —— 真正的 peer 声明在这里
 *    （市场包 24 条 peer 就写在它自己的清单里）。
 *
 * 同一包被多个插件声明时**选下限更高那个**：老一代插件（`dsh-fs@0.0.1-rc.1`，要
 * `^0.0.1-rc.x`）和新一代插件（`dsh-agent-plugins-market@0.15.3`，要
 * `>=0.2.2-rc.3 <0.3.0-0`）会撞同一个包名，而 vendor 顶层只装得下一份。谁新谁占位，
 * 老的装上去会「缺导出」，反而干扰排查。
 */
export function collectDshPeers(dirs: readonly string[]): Record<string, string> {
  const ranges: Record<string, string> = {}
  const absorb = (file: string): void => {
    for (const [name, range] of Object.entries(readPeerRanges(file))) {
      const current = ranges[name]
      if (current === undefined) {
        ranges[name] = range
        continue
      }
      const mine = floorOf(current)
      const theirs = floorOf(range)
      if (!mine || !theirs) continue
      if (compareVersions(theirs, mine) > 0) ranges[name] = range
    }
  }
  for (const dir of dirs) {
    absorb(join(dir, 'package.json'))
    for (const file of listPackageJson(join(dir, 'node_modules'))) absorb(file)
  }
  return ranges
}

function readPeerRanges(file: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as {
      peerDependencies?: unknown
    }
    const peers = parsed.peerDependencies
    if (!peers || typeof peers !== 'object' || Array.isArray(peers)) return {}
    const out: Record<string, string> = {}
    for (const [name, range] of Object.entries(peers as Record<string, unknown>)) {
      if (typeof range !== 'string' || !DSH_SPEC.test(name)) continue
      out[name] = range
    }
    return out
  } catch {
    return {}
  }
}

/** `node_modules` 下两层（含 scope 目录）的 `package.json` 路径。 */
function listPackageJson(modulesDir: string): string[] {
  const out: string[] = []
  for (const name of safeReadDirNames(modulesDir)) {
    if (name.startsWith('@')) {
      for (const inner of safeReadDirNames(join(modulesDir, name))) {
        out.push(join(modulesDir, name, inner, 'package.json'))
      }
      continue
    }
    out.push(join(modulesDir, name, 'package.json'))
  }
  return out
}

function safeReadDirNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/** dsh 的聚合包：装它一棵树，就相当于把「dsh 宿主自己的 node_modules」搬到本地。 */
const DSH_META = '@deepseek-ai/dsh'

/**
 * 所有 dsh 系 peer 里，代际最高的那条范围 —— 它就是宿主该用的那一代。
 *
 * 为什么不按名字逐个装：平台包之间互相把对方写成 peer，而且**不全是可选的**
 * （`dsh-llm` 的 peer 里就有 `@deepseek-ai/dsh-error@0.2.2-rc.5` 这种精确版）。
 * 首版就是逐个装，结果 `@deepseek-ai/dsh-error` 没落地，market 的 `import` 在
 * 解析它的依赖时炸掉。反过来装 `@deepseek-ai/dsh` 这一棵，npm 会自己把 672 个包
 * 解成自洽的一树（实测 `dsh-error` / `dsh-llm` / `dsh-session` / `dsh-tools` 全在顶层）。
 */
export function pickDshRange(ranges: Record<string, string>): string | null {
  let best: string | null = null
  let bestFloor = null as ReturnType<typeof floorOf>
  for (const range of Object.values(ranges)) {
    const floor = floorOf(range)
    if (!floor) continue
    if (!bestFloor || compareVersions(floor, bestFloor) > 0) {
      best = range
      bestFloor = floor
    }
  }
  return best
}

const installing = new Map<string, Promise<{ ok: boolean; error?: string }>>()

/**
 * T-499 刀 1：profile 里声明的官方 bundle。
 *
 * 实测（`.wishful-claw/notes/probe-t499-layers.mjs`）：只挂这两个，
 * `loadProfileDirectory` 给 2 层、`composeEntries` 展开 **101 条条目**，
 * 其中就有 `config-editor` / `settings` / `hmr` / `llm` / `credentials` ——
 * 也就是说配置能力是官方 bundle 自带的，不用我们实现（D-010）。
 *
 * 不挂 `@deepseek-ai/dsh-web-app`：它带 5 个 preset，会声明官方 Web UI 那套条目，
 * 而我们是 Tauri 自带外壳，不需要第二套界面。
 */
const PROFILE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] as const

/**
 * T-512：这两层的服务行与本进程 provide 的同名服务撞名，**不许**回到 `dsh.profile.bundles` 里。
 *
 * 留在常量里是为了两件事：①清单需要时（老用户已有声明）能按名单摘掉；
 * ②注释里写明它们为什么被摘 —— 别再有人“补回来让它更官方”。
 */
const CONFLICTING_BUNDLES: ReadonlySet<string> = new Set<string>(PROFILE_BUNDLES)

/**
 * profile 的**根配置**文件名。与 `@deepseek-ai/dsh` 的 `PROFILE_ROOT_FILENAME` 同值
 * （它在 `lib/profile-boot-*.js` 里拼 `join(profile.dir, PROFILE_ROOT_FILENAME)`），不另起名字。
 *
 * 注意它**不是** `cordis.patch.yml`：后者是「用户层补丁」，由 `readProfilePatches` 叠在根配置上。
 * 两者的分工在 `extension-loader-tree.ts` 的头注释里写了实测结论。
 */
export const PROFILE_ROOT_FILENAME = 'cordis.yml'

/**
 * T-499 刀 2：根配置文件必须在盘上。
 *
 * 官方 `Include` 读不到根配置时（`_read` 抛 ENOENT，且 `config.initial` 未给）直接
 * `new Error('config file not found: …')` —— 树就立不起来。官方 `initProfile` 会写
 * `cordis.patch.yml` 模板但**不写**根配置，所以这一份得我们来落。
 *
 * 内容就是空数组（官方 profile 的根配置本来就空，条目全由补丁叠上去）。
 * 已存在一律不动：用户/插件可能自己往里加过东西。
 */
export function ensureProfileRootConfig(dir: string = dshHostDir()): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, PROFILE_ROOT_FILENAME)
  if (!existsSync(file)) writeFileSync(file, '[]\n', 'utf8')
  return file
}

/**
 * T-509 刀三 / T-534：根配置里「不该在盘上」的块（桥条目、指向 ghost 的插件本体行）
 * 已拆到 `profile-root-rows.ts`；调用处仍从本模块入口拿 —— 文件名常量留在这里，
 * 免得 loader tree 那侧也记一遍。
 */
export function pruneExtensionRows(dir: string = dshHostDir()): number {
  return pruneProfileRootRows(dir, PROFILE_ROOT_FILENAME)
}

/**
 * 确保 vendor 目录是个**能被官方认出来的 dsh profile**。
 *
 * 官方 `loadProfileDirectory(binName, dir, installAnchor)` 只读
 * `package.json` 的 `dsh.profile.bundles`；没有这一段时它不抛错，但 `layers` 是 0 ——
 * profile 立不起来，`configEditor` / `settings` 也就无从产生。
 *
 * 已有声明一律尊重：`bundles` 非空就不动它（用户或插件安装流程可能自己改过）。
 * 幂等，可以每次加载都调。
 */
export function ensureProfileManifest(dir: string = dshHostDir()): void {
  mkdirSync(dir, { recursive: true })
  // 根配置与清单是一件事的两面（profile 的形状）：`bundles` 早已声明时也要补上它，
  // 所以放在下面那道 early return **之前**。
  ensureProfileRootConfig(dir)
  const manifest = join(dir, 'package.json')
  let parsed: Record<string, unknown> = {}
  if (existsSync(manifest)) {
    try {
      parsed = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
    } catch {
      // 清单坏了就重写一份合法的：一个坏文件不该让整条插件体系起不来。
      parsed = {}
    }
  }

  const base: Record<string, unknown> = { name: 'wishful-dsh-host', version: '0.0.0', private: true, ...parsed }
  const dsh = isRecord(base.dsh) ? base.dsh : {}
  const profile = isRecord(dsh.profile) ? dsh.profile : {}
  const existing = Array.isArray(profile.bundles) ? profile.bundles.filter((item): item is string => typeof item === 'string') : []
  // T-512：`dsh-base` / `dsh-headless` 的服务行与本进程已 provide 的同名服务撞名
  // （`llm` / `skills` / `commands` / `systemPrompt` / `subprocess` / `sessionProjections` /
  // `agentDefaultModel` …）。官方 `config-editor.edit()` 写完配置会 `reconcileProfilePatches`
  // **重装这两层**，撞名时 11 条 activate 失败、树不完整，之后每次写配置都被判
  // `overridden by a home patch or command-line overlay` —— 设置页「保存」不落地就是这么来的。
  //
  // 所以清单只留我们那一层（T-510 刀一的 `wishful-host`）；用户 / 插件自己加的 bundle 一律保留。
  const kept = existing.filter((bundle) => !CONFLICTING_BUNDLES.has(bundle))
  const desired = kept.includes(WISHFUL_HOST_BUNDLE_NAME) ? kept : [...kept, WISHFUL_HOST_BUNDLE_NAME]
  const unchanged =
    existing.length === desired.length && existing.every((bundle, index) => bundle === desired[index])
  if (unchanged) return

  const next = { ...base, dsh: { ...dsh, profile: { ...profile, bundles: desired } } }
  writeFileSync(manifest, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
}

/**
 * 我们自己的 profile 层包名（T-510）。
 *
 * 写在这里而不是 import `wishful-host-bundle.ts`：那边 import 本文件取 `dshHostDir`，
 * 反向再 import 会成环。两处同值由 `wishful-host-bundle.ts` 的断言守（见其 `WISHFUL_HOST_BUNDLE`）。
 */
const WISHFUL_HOST_BUNDLE_NAME = 'wishful-host'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 按需把 dsh 平台包那一代装进 vendor 目录。
 *
 * 同一时刻只允许一趟（按待装范围去重）：多个扩展同时 `ensureRuntime` 时，
 * 并发跑两个 `npm i` 会把同一个 node_modules 写坏。
 */
export async function ensureDshPackages(
  ranges: Record<string, string>
): Promise<{ ok: boolean; error?: string }> {
  const range = pickDshRange(ranges)
  if (!range) return { ok: true }
  const have = installedVersion(DSH_META)
  // T-545：版本满足以外还要验树 —— 「已装好」和「真的完整」是两件事。
  // 2026-12-22：还要验宿主必用包 —— 老一代 dsh（0.1.x）自己的依赖清单里没有
  // webserver 等新包，只看聚合包依赖会误判「完整」，于是旧树永不升级、市场报缺包。
  const inspected =
    have === null
      ? { missing: [], undeclared: [] }
      : inspectVendorTree(dshHostNodeModules(), HOST_REQUIRED_VENDOR_PACKAGES)
  const missing = inspected.missing
  const complete = have !== null && missing.length === 0
  const spec = chooseDshInstallSpec(have, range, complete, inspected.undeclared)
  if (have !== null) {
    const offPin = allowsPinnedDsh(range) && have !== PINNED_DSH_VERSION
    const reason = offPin
      ? `已装 ${have} 不是验证过的 ${PINNED_DSH_VERSION}，重装验证代`
      : !complete
        ? inspected.undeclared.length > 0
          ? `已装 ${have} 这一代没有 ${inspected.undeclared.slice(0, 3).join(', ')}，需要升级`
          : `缺 ${missing.length} 个必需包（如 ${missing.slice(0, 3).join(', ')}），重新安装 ${have}`
        : null
    if (reason !== null) logError('main', `[dsh-host] vendor 树不可用：${reason}`)
  }
  if (spec === null) {
    logInfo('main', `[dsh-host] 保留已装的 ${have}，不降级到 ${range}`)
    return { ok: true }
  }

  const running = installing.get(spec)
  if (running) return running

  const job = runNpmInstall([spec]).finally(() => installing.delete(spec))
  installing.set(spec, job)
  return job
}
function runNpmInstall(specs: readonly string[]): Promise<{ ok: boolean; error?: string }> {
  const npm = resolveNpmCommand(process.platform, existsSync, process.env.WISHFUL_RESOURCES_DIR)
  if (!npm) {
    return Promise.resolve({ ok: false, error: '找不到 npm：宿主 dsh 运行时需要它来装平台包' })
  }

  const dir = dshHostDir()
  // T-499 刀 1：vendor 目录同时是 dsh profile —— 清单里必须有 `dsh.profile.bundles`。
  ensureProfileManifest(dir)

  const args = [
    ...npm.prefixArgs,
    'install',
    ...specs,
    '--no-audit',
    '--no-fund',
    '--save',
    '--loglevel',
    'error'
  ]
  // 不加 `--legacy-peer-deps`：平台包之间的 peer 就是它们的真实依赖（dsh-error 那种），
  // 跳过 peer 会装出一棵缺零件的树，import 到一半才炸。
  logInfo('main', `[dsh-host] 装运行时：${specs.join(' ')}（首次约 1 分钟）`)

  return new Promise((resolve) => {
    // T-555：npm 执行包的安装脚本时靠 PATH 找 node（koffi 的 cnoke 就是 `node ./cnoke.cjs`），
    // 而宿主 PATH 里没有 node —— 于是 koffi 装不上、cordis 缺失、整个共享容器立不起来。
    const child = spawn(npm.command, args, { cwd: dir, env: npmChildEnv(), windowsHide: true })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    child.on('error', (error) => resolve({ ok: false, error: error.message }))
    child.on('exit', (code) => {
      if (code === 0) {
        logInfo('main', '[dsh-host] 运行时已就绪')
        resolve({ ok: true })
        return
      }
      resolve({
        ok: false,
        error: `npm 装 dsh 运行时失败（退出码 ${String(code)}）：${stderr.trim() || '无输出'}`
      })
    })
  })
}

/** 已经检查过的扩展目录：peer 扫描是一次性开销，不必每次 `ensureRuntime` 重做。 */
const prepared = new Set<string>()

/**
 * 全部扩展目录（`<数据目录>/extensions/*`，判据同 `scanExtensionIds`）。
 *
 * T-487：`dsh-host/` 里那一代是**一台机器一份**的资源 —— 跨版本保留、所有插件共用一份顶层
 * `node_modules`（`dsh-platform.ts:16`）。所以「装哪一代」的决策输入必须是**全机**的，
 * 只喂当前要 import 的那一个扩展，装出来的代际就由「谁先装载」决定：
 * 正式包上 `dshmarket@1.80.0`（peer floor `0.2.1-rc.1`）先跑，于是整台机器停在 `0.2.1-rc.5`；
 * dev 上先跑的是新一代插件（floor `0.2.2-rc.3`），于是 `0.2.2-rc.5`。同一份代码，两代运行时。
 */
function allExtensionDirectories(): string[] {
  const root = resolveDataPath('extensions')
  return scanExtensionIds(root).map((id) => join(root, id))
}

/**
 * 一个扩展 import 之前的一次性准备：注册 hook + 把**这台机器上**声明过的平台包装进 vendor。
 *
 * 不抛错：装不上就让插件的 `import` 自己炸（那时错误信息才指得准是哪个包）。
 */
export async function prepareDshHostFor(dir: string): Promise<void> {
  ensureDshResolverRegistered()
  if (prepared.has(dir)) return
  // T-487：合集而不是单点。`dir` 兜一层是为了测试用的临时目录（它不一定在 `extensions/` 下）。
  const dirs = allExtensionDirectories()
  if (!dirs.includes(dir)) dirs.push(dir)
  const ranges = collectDshPeers(dirs)
  if (Object.keys(ranges).length === 0) {
    prepared.add(dir)
    return
  }
  const outcome = await ensureDshPackages(ranges)
  if (!outcome.ok) {
    // T-487：装失败不落「已准备」标记 —— 否则这个进程内再也不重试，只能重启壳。
    //
    // T-545：这里以前是 `logInfo`，而日志级别默认是 `error`（`logger.ts` 的
    // `writeLog` 按 `minLevel` 过滤）—— 于是「干净机器上 dsh 运行时没装成」这个
    // **唯一能定性的原因**从来没落过盘：插件的服务端半全灭、出口全 404、市场报
    // 「已停止运行」，而日志里一条线索都没有。失败是 error，就该按 error 落盘。
    logError('main', `[dsh-host] ${outcome.error ?? '未知错'}`)
    return
  }
  prepared.add(dir)
}
