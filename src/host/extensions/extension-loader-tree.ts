/**
 * T-499 刀 2：把官方 cordis **Loader** 挂进我们的共享容器（走甲，D-010）。
 *
 * ## 为什么不是我们自己的加载器
 *
 * 官方配置链是三层：`settings → configEditor → loader`。`configEditor.entries()` 的
 * 第一行就按 `entry.parent.tree.ctx.fiber.entry?.id === 'include'` 过滤，写盘还要
 * `entry.fiber.resolveConfig` —— 也就是说，**没有一棵真的 Loader 树，插件的设置卡
 * 永远出不来**（qoder 的 PAT 无处可填，T-498 §二）。
 *
 * 之前我们给插件的是一个「只读的条目视图」（`extension-service-stubs.ts` 的 `loader` 桩），
 * 条目是摊扩展目录摊出来的、`fiber` 是个空对象。那份东西够市场画界面，但喂不了官方
 * `configEditor`：它要的是活 fiber、`parent`、`options.name`，全都是桩没有的。
 *
 * ## 照官方 boot 顺序来（`@deepseek-ai/dsh-app-boot` 的 `boot()`）
 *
 * ```
 * ctx.baseUrl = <profile 目录>/         // 裸包名从这里解析
 * await ctx.plugin(Loader)              // 服务名 loader
 * await mountRootInclude(ctx, <cordis.yml>, patches)
 * await ctx.get('loader').await()       // 等树上的条目全部落定
 * ```
 *
 * 三处与官方对齐、与之前的猜测不同，都是实测出来的（`.wishful-claw/notes/probe-t499-loader.mjs`）：
 *
 * 1. **根配置文件是 `cordis.yml`**，不是 `cordis.patch.yml`（后者是「用户层补丁」，
 *    由 `readProfilePatches` 叠在根配置上）。根配置本身留空数组 —— 官方 profile 就这样。
 * 2. **插入类补丁必须写成 `{ insert: [...] }`**。裸行 `{ id, name, config }` 是「改已有条目」，
 *    传进去只会得到一行 `patch: entry ... not found`，树里一条也不多。
 * 3. `await loader.await()` 之后条目才是已挂载状态（`fiber.state === 2`）；不 await 就
 *    `ctx.get('webServer')` 立刻拿到 `undefined`，看起来像「没挂上」。
 *
 * ## webServer 为什么进树
 *
 * dsh 的 `dsh-base` 就是把 `webServer` 声明成树上的一个条目（id 也叫 `webServer`）。
 * 我们跟着走：`ctx.get('webServer')` 照样拿得到实例（服务从子 fiber 冒到根），
 * T-491 装的账本也照样生效，而树里从此有真条目 —— `configEditor` 有东西可读。
 *
 * ## 这一刀**不做**什么
 *
 * - 不挂官方 bundle 的 101 条条目（`session` / `agent` / `hmr` / `plugin-manager` …）：
 *   那是另一套 agent 运行时，我们的 agent 在 C# 侧。刀 2 只证明「树能立、条目有 fiber」。
 * - 不给共享容器 provide `profileContext`：`dsh-base` 里 `plugin-manager` / `hmr` 的启用条件
 *   正是 `!ctx.get('profileContext')`，现在给出去会让官方插件管理器在我们的树上另开一本账，
 *   与 T-461 自管的启停直接打架。它跟 `configEditor` 一起在刀 4 落地时再定归属。
 * - 不换掉插件看到的 `loader` 桩：那要等刀 3（扩展加载改走 Loader）一次换到位。
 *   现在换，市场会立刻看不见任何条目（我们的树里只有 webServer）。
 */

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PROFILE_ROOT_FILENAME, dshHostDir, ensureProfileRootConfig, loadVendorModule, pruneExtensionRows } from './dsh-platform'
import { pruneGhostEntryRows } from './profile-patch-rows'
import { wishfulHostPatchRows } from './wishful-host-bundle'

/** vendor 里的 Loader 本体与官方 boot 胶水（`mountRootInclude` 在后者里）。 */
const LOADER_PACKAGE = '@deepseek-ai/cordis-plugin-loader'
const APP_BOOT_PACKAGE = '@deepseek-ai/dsh-app-boot'
/**
 * 容器面。`get` 可选：拿不到查询面就说明这不是 cordis 容器，调用方自己回退。
 * 结构上与 `extension-vendor-services.ts` 的 `PluginHost` 兼容，所以直接传它即可。
 */
export interface LoaderTreeHost {
  /** cordis 的模块解析基址，裸包名从这儿算。 */
  baseUrl?: string
  plugin: (mod: unknown, config?: unknown) => Promise<unknown>
  get?: (name: string) => unknown
}

export interface LoaderTreeState {
  mounted: boolean
  /** 树上现有的条目 id（诊断 / 日志用；不含分组内部）。 */
  entryIds: string[]
  /** 没挂上的原因（人话，直接进 stderr）。 */
  error?: string
}

interface RootIncludeEntry {
  options?: { id?: unknown }
}

interface LoaderFace {
  await?: () => Promise<unknown>
  entries: () => Iterable<RootIncludeEntry>
}

/**
 * T-509 刀一：**只挂 Loader 本体**（服务名 `loader`）。
 *
 * 为什么与 `mountLoaderIncludes` 拆开：`include` 子树一立就会 apply `cordis.yml` 里的插件
 * 条目，而条目 apply 时 `inject` 的服务必须已经在了。把两件事绑在一个函数里，就必然出现
 * 「条目先跑、webServer/connection 后到」——那正是 T-508 §3.1 的现场。
 *
 * 失败不抛：返回 `{ mounted: false, error }`，由调用方按 D-002 如实报出去。
 */
export async function mountVendorLoader(
  host: LoaderTreeHost
): Promise<{ mounted: boolean; error?: string }> {
  const dir = dshHostDir()
  if (typeof host.get !== 'function') return { mounted: false, error: '容器没有 get()，立不了 Loader' }

  const loaderMod = await loadVendorModule(LOADER_PACKAGE)
  const Loader = (loaderMod?.default ?? loaderMod?.Loader) as unknown
  if (typeof Loader !== 'function') {
    return { mounted: false, error: `vendor 缺包或包形状不对：${LOADER_PACKAGE}` }
  }

  // 根配置必须先在盘上（官方 `_read` 遇 ENOENT 且无 `initial` 时直接抛「config file not found」）。
  ensureProfileRootConfig(dir)

  try {
    host.baseUrl = pathToFileURL(dir).href + '/'
    await host.plugin(Loader, {})
    if (host.get('loader') === undefined) {
      return { mounted: false, error: 'Loader 服务没挂上（ctx.get(loader) 为空）' }
    }
    return { mounted: true }
  } catch (error) {
    return { mounted: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * T-509 刀一：立根 `include` 子树（读 `cordis.yml`），条目**在这一刻**才 apply。
 *
 * 调用点必须排在所有官方服务之后 —— 这是本单的核心顺序约束，不是可选优化。
 *
 * T-510 刀一：现在会带一行 `wishful-host` 的补丁（`wishfulHostPatchRows()`）——
 * 官方核心服务组（`systemPrompt` / `fs` / `tools` / `config-editor` / `settings`）从此
 * 是**树上的行**，而不是树外手工 `ctx.plugin()`。行序不承载加载语义，激活由 `inject` 驱动。
 * webServer / connection / credentials / subprocess 仍然直接 `plugin` 到共享容器：它们不参与
 * 设置卡的对账，直接挂反而避开了「服务晚于条目」的死结。
 */
export async function mountLoaderIncludes(host: LoaderTreeHost): Promise<LoaderTreeState> {
  const dir = dshHostDir()
  if (typeof host.get !== 'function') {
    return { mounted: false, entryIds: [], error: '容器没有 get()，立不了 include' }
  }

  const appBoot = await loadVendorModule(APP_BOOT_PACKAGE)
  const mountRootInclude = appBoot?.mountRootInclude as unknown
  if (typeof mountRootInclude !== 'function') {
    return { mounted: false, entryIds: [], error: `vendor 缺包或包形状不对：${APP_BOOT_PACKAGE}` }
  }

  // T-509 刀三：先剔掉盘上残留的桥条目，再读根配置 —— 否则同一个插件会被 apply 两次
  // （旧 `wishful-ext-*` 一遍 + 行 id 一遍），`dsh-boot-suite` 直接因路由重复起不来。
  pruneExtensionRows(dir)
  // T-534：插件目录被移走（旧靶子进了 `.trash`、用户手删）之后，用户层补丁里指向它的行
  // 就成了 ghost —— 官方组合会每次启动都去解析一个不存在的 `file://`。
  pruneGhostEntryRows(dir)

  try {
    await (
      mountRootInclude as (
        ctx: unknown,
        rootConfig: string,
        rows: unknown[],
        bareModuleBaseUrl: string | undefined,
        binName: string
      ) => Promise<unknown>
    )(host, join(dir, PROFILE_ROOT_FILENAME), wishfulHostPatchRows(), undefined, 'dsh')

    const loader = host.get('loader') as LoaderFace | undefined
    if (!loader || typeof loader.entries !== 'function') {
      return { mounted: false, entryIds: [], error: 'Loader 服务没挂上（ctx.get(loader) 为空）' }
    }
    // 条目是异步落定的：不 await 就查服务，永远像「没挂上」。
    await loader.await?.()
    const entryIds = [...loader.entries()].map((entry) => String(entry.options?.id ?? '?'))
    return { mounted: true, entryIds }
  } catch (error) {
    return { mounted: false, entryIds: [], error: error instanceof Error ? error.message : String(error) }
  }
}
