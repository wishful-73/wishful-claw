/*
 * 安装收尾：把装下来的 npm 包转写成我们的扩展清单（T-389 刀 2 / T-482）。
 *
 * 从 `install-runner.ts` 拆出来的边界是**生命周期**，不是行数：那边管「把包弄到磁盘上」
 * （建目录 → 跑 npm → 逐行广播 → 失败回滚），这里管「装完之后怎么登记」——
 * 读包的 `package.json` → 写 `extension.json` → 投影到 profile 根（T-438）。
 *
 * 拆的理由：`install-runner.ts` 原有的两条职责各自都有独立判据（前者错在回滚/取消/单飞，
 * 后者错在清单字段与路径解析），混在一个 500 行文件里时，改后者要读前者，反之亦然。
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { logInfo } from '../lib/logger'
import { projectIntoProfile } from './install-projection'
import type { ParsedInstallSpec } from './install-spec'

/** 收尾要用的最小上下文 —— 从 install-runner 的 `Run` 结构兼容传入。 */
export interface ManifestSource {
  /** 扩展目录：`<extensionsRoot>/<id>`。 */
  dir: string
  extensionId: string
  spec: ParsedInstallSpec
}

/** 收尾要用的外部能力（只有一件）。 */
export interface ManifestWriteDeps {
  extensionsRootDir: () => string
}

/** 包的入口，按 package.json 的声明顺序取：`main` → `exports["."]`（可能是字符串或 {default}）。 */
function packageEntry(pkg: Record<string, unknown>): string | undefined {
  if (typeof pkg.main === 'string' && pkg.main.trim()) return pkg.main.trim()
  return exportTarget(pkg.exports, '.')
}

/**
 * 取某个 export 子路径指向的文件。
 *
 * `exports` 在真实包里有三种写法（都在市面产物里撞得到）：
 * `"main"` 式字符串 / `{ "./client": "./lib/client.js" }` / `{ "./client": { default: … } }`。
 * 少认一种，就有一类 UI 插件装上之后「找不到客户端入口」。
 */
function exportTarget(exports: unknown, key: string): string | undefined {
  if (typeof exports === 'string') return key === '.' ? exports : undefined
  if (!exports || typeof exports !== 'object') return undefined
  const map = exports as Record<string, unknown>
  const value = map[key]
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const def = (value as Record<string, unknown>).default
    if (typeof def === 'string') return def
  }
  return undefined
}

/**
 * dsh 客户端入口（浏览器半）。没有就是纯 host 插件，不算错。
 *
 * 优先看包自己声明的 `dsh.client.entry`（少数包这么做），否则走 `exports["./client"]` ——
 * 后者是 dsh 构建的约定，`client-resume-button@0.1.9` 就是这个形状。
 */
export function resolveClientEntry(pkg: Record<string, unknown>): string | undefined {
  const dsh = pkg.dsh && typeof pkg.dsh === 'object' ? (pkg.dsh as Record<string, unknown>) : undefined
  const client = dsh?.client && typeof dsh.client === 'object' ? (dsh.client as Record<string, unknown>) : undefined
  if (typeof client?.entry === 'string' && client.entry.trim()) return client.entry.trim()
  return exportTarget(pkg.exports, './client')
}

/**
 * 收尾：把装下来的包写成我们的扩展清单。
 *
 * 只做**如实转写**：包怎么声明就怎么写，不猜、不补默认。
 * `dsh.client` / `dsh.bundle.patch` 原样记下，交给 T-390 / T-391 消费。
 */
export async function writeExtensionManifest(source: ManifestSource, deps: ManifestWriteDeps): Promise<void> {
  const pkgPath = join(source.dir, 'node_modules', ...packageSegments(source))
  const pkgJsonPath = join(pkgPath, 'package.json')
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`包里没有 package.json：${pkgJsonPath}`)
  }
  const pkg = JSON.parse(await readFile(pkgJsonPath, 'utf8')) as Record<string, unknown>
  const name = typeof pkg.name === 'string' ? pkg.name : source.extensionId
  const version = typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  const dsh = pkg.dsh && typeof pkg.dsh === 'object' ? (pkg.dsh as Record<string, unknown>) : undefined
  const client = dsh?.client
  const bundle = dsh?.bundle

  const entry = packageEntry(pkg)
  const clientEntry = resolveClientEntry(pkg)
  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    id: source.extensionId,
    name,
    version,
    ...(typeof pkg.description === 'string' ? { description: pkg.description } : {}),
    // entry 走包自身的出口；`resolveModule` 认得 `./` 开头的相对路径。
    ...(entry === undefined
      ? {}
      : { entry: `./node_modules/${name}/${entry.replace(/^\.\//, '')}` }),
    // 浏览器半的入口：只有 UI 插件有。路径同样是相对扩展目录。
    ...(clientEntry === undefined
      ? {}
      : { dshClientEntry: `./node_modules/${name}/${clientEntry.replace(/^\.\//, '')}` }),
    ...(client === undefined ? {} : { dshClient: client }),
    ...(bundle === undefined ? {} : { dshBundle: bundle }),
    // T-482：这份 source 也是「这不是空壳」的证据 —— 纯 host 半的 dsh 插件只有它可认，
    // 见 ExtensionManifestNormalizer.HasKnownInstallSource。
    source: { kind: source.spec.kind, spec: source.spec.spec }
  }
  await writeFile(join(source.dir, 'extension.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  // T-438：装完投影到 profile 根（根 package.json + junction），否则市场判「什么都没装」。
  const projection = await projectIntoProfile({
    root: deps.extensionsRootDir(),
    packagePath: pkgPath,
    name,
    version
  })
  if (projection.error !== undefined) {
    logInfo('ipc', `extension-install 投影 profile 失败 ${source.extensionId}：${projection.error}`)
  }
}

/**
 * 包在 `node_modules` 里的路径段。
 *
 * registry spec 自带包名；git / tarball / path 装完后 npm 把它放在**包自己声明的名字**下，
 * 这时只能扫 `node_modules` 找唯一的一级条目 —— 不猜名字，直接看目录。
 */
function packageSegments(source: ManifestSource): string[] {
  if (source.spec.kind === 'registry') return source.spec.name.split('/')
  const nm = join(source.dir, 'node_modules')
  const entries = installedEntryNames(nm)
  if (entries.length === 1) {
    const only = entries[0] as string
    // `@scope` 不是包，是包的一层目录（T-482）：下钻一级再确认。
    if (only.startsWith('@')) {
      const scoped = installedEntryNames(join(nm, only))
      if (scoped.length === 1) return [only, scoped[0] as string]
      throw new Error(`装完了但 namespace 里找不到唯一的目标包（${only}: ${scoped.join(', ') || '空'}）`)
    }
    return [only]
  }
  throw new Error(`装完了但找不到唯一的目标包（node_modules: ${entries.join(', ') || '空'}）`)
}

/**
 * `node_modules` 里的一级条目（跳过点开头的 npm 元数据）。
 *
 * T-482：判定必须**跟随链接**看真实类型。`Dirent.isDirectory()` 对符号链接返回 false，
 * 而「装本地目录」在 npm 默认行为下就是一个链接 —— 那样这里会把唯一的包当成不存在，
 * 报「node_modules: 空」并把刚装好的目录回滚掉。链接与实体目录同等对待。
 */
function installedEntryNames(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => !d.name.startsWith('.'))
    .filter((d) => {
      if (d.isDirectory()) return true
      if (!d.isSymbolicLink()) return false
      try {
        return statSync(join(dir, d.name)).isDirectory()
      } catch {
        // 悬空链接：当作不存在，别把它算成「唯一的目标包」。
        return false
      }
    })
    .map((d) => d.name)
}
