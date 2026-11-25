/**
 * T-407 刀 1：宿主向 Cordis 插件提供的服务面。
 *
 * 从 `extension-js-runtime.ts` 拆出来的两个理由：
 * 1. 那个文件已经 463 行，接近 500 行门禁 —— 每加一个服务都要拆，不如现在就分界；
 * 2. 服务名单是**契约**（插件 `inject` 里写的名字），值得有独立一处可以一眼看全。
 *
 * ## 桩的边界（与 runtime 文件头同一句话，重复一次因为它最重要）
 *
 * `tools` / `sessionProjections` / `systemPrompt` 是**空实现**：工具能跑、能返回、
 * 片段能进 prompt，但 dsh 的会话事件模型本仓不认。
 * `webServer` 是**真实现**：路由表在 `extension-http.ts`，插件注册的 handler 会被真正调用。
 * `loader`（T-423）是**只读视图**：`entries()` 每次重算已装扩展清单，不持有插件树。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { registerPluginHttpRoute, type PluginHttpRoute } from './extension-http'
import { createProfileContext } from './extension-profile-context'
import { loadVendorModule } from './dsh-platform'
import { resolveDataPath } from '../lib/data-dir'
import { createDesktopPnpm, createDesktopProfiles } from './desktop-pnpm'

/** 宿主实际提供的服务名。`inject` 缺服务时 cordis 只停在 pending，靠这张表算差集。 */
export const HOST_PROVIDED_SERVICES: string[] = [
  'tools',
  'sessionProjections',
  'systemPrompt',
  'webServer',
  'loader',
  'commands',
  // T-426：dshmarket 的第三方壳分支。两个必须同时在场 —— 它先探 `desktopProfiles`
  // 分流，再在分支里嵌套 inject `desktopPnpm`；少任何一个都回落到 CLI 分支。
  'desktopProfiles',
  'desktopPnpm',
  // T-447：市场靠 `profileContext.installAnchor` 找 `@deepseek-ai/dsh` 的版本；
  // 不给它，声明过 `engines.dsh` 的插件一律显示「未知版本」并被挡下安装。
  'profileContext',
  // T-468：`llm` / `agentDefaultModel` 由 `host-llm-service.ts` 挂（vendor `LlmRuntime`
  // + 宿主 adapter）。名单在这里是因为报「缺服务」时算的是这张表。
  'llm',
  'agentDefaultModel'
]

// `skills`（T-413）不在上表：它要 await 加载 vendor 的 `SkillRegistry`，
// 由 runtime 在 `provideHostServices` 之后单独 `push`，名单与实况仍是一处算的。

/** 我们只用到 Context 的 `provide`，其余一概不碰（与 runtime 的 ContextLike 同口径）。 */
interface ContextProvideLike {
  provide: (name: string, value: unknown) => void
}

export interface HostServiceHooks {
  extensionId: string
  /** 插件通过 `ctx.tools.register()` 收割到的工具定义，原样交给调用方入表。 */
  onTool: (definition: unknown) => void
  /** `ctx.systemPrompt.append(text)` 的片段。 */
  onSection: (text: string) => void
  /**
   * T-423：某条已装扩展当前是否真的跑着（`fiber` 已挂）。
   *
   * 不给时按「装着就算跑着」处理 —— 清单里有、运行时还没加载，对消费方仍是可管条目。
   */
  isActive?: (extensionId: string) => boolean
  /**
   * T-461：启停的真动作。不给时 `entry.update` 明确抛错 ——
   * 宁可让市场看到一条错误，也不能像以前那样「静默成功、实际没停」。
   */
  setEnabled?: (extensionId: string, enabled: boolean) => Promise<void>
}

/** `loader.entries()` 的元素。字段只列 dshmarket 真会读的那几个（T-423 §二，T-461 补写侧）。 */
export interface LoaderEntryView {
  /** `disabled` 是 getter：市场会让回滚时读它（`themes.js` 的 `previous.push`）。 */
  options: { id: string | number; name: string; config?: unknown; readonly disabled: boolean }
  /** 只用来判「挂没挂上」（`entry.fiber === undefined`）。T-461 起是 getter，不是快照。 */
  readonly fiber: Record<string, never> | undefined
  /**
   * T-461：上游 `dshmarket/lib/themes.js` 停/启用插件就是调这个。
   * 签名照抄上游：`entry.update({ disabled }, false, true)`，后两个参数我们不用。
   */
  update: (patch?: unknown, ...rest: unknown[]) => Promise<void>
}

/** 挂上了的标记。给个真值即可，dshmarket 只判 `=== undefined`。 */
const MOUNTED_FIBER: Record<string, never> = {}

/**
 * T-423：把「已装的扩展清单」摊成 dsh 的 loader 条目视图。
 *
 * 数据源是 `<dataDir>/extensions/<id>/extension.json`（`install-runner` 落的同一份），
 * 不引第二个真相源。**每次调用重算**：装完插件 dshmarket 会重新遍历，快照会让它看不见新条目。
 */
export function loaderEntries(
  isActive: (id: string) => boolean,
  setEnabled?: (id: string, enabled: boolean) => Promise<void>
): LoaderEntryView[] {
  const root = resolveDataPath('extensions')
  if (!existsSync(root)) return []

  let dirs: string[]
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    // 读不了目录 = 一条都没装，不是错误。
    return []
  }

  const entries: LoaderEntryView[] = []
  for (const dir of dirs) {
    const manifestPath = join(root, dir, 'extension.json')
    if (!existsSync(manifestPath)) continue
    let manifest: Record<string, unknown>
    try {
      // 同 `readManifest`：记事本另存 UTF-8 会写 BOM，JSON.parse 不跳。
      const raw = readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')
      manifest = JSON.parse(raw) as Record<string, unknown>
    } catch {
      // 清单坏了就是这条用不了，不该让整张表消失。
      continue
    }

    // `id` 保留原类型：上游有 YAML `id: 1` 变数字的先例（#1071），
    // 消费方自己会 normalizeRowId；我们在这里强转成 string 反而会把那条路堵掉。
    const rawId = manifest.id
    const id =
      typeof rawId === 'string' && rawId
        ? rawId
        : typeof rawId === 'number'
          ? rawId
          : dir
    const name = typeof manifest.name === 'string' && manifest.name ? manifest.name : String(id)

    const idText = String(id)

    entries.push({
      options: {
        id,
        name,
        ...(manifest.config === undefined ? {} : { config: manifest.config }),
        // 市场把 `options.disabled` 当作「之前是什么状态」记下来供回滚用（`themes.js:245`）。
        // 写成 getter：它读的时候必须是眼下的事实，不能是构造时那次快照。
        get disabled(): boolean {
          return !isActive(idText)
        }
      },
      get fiber(): Record<string, never> | undefined {
        return isActive(idText) ? MOUNTED_FIBER : undefined
      },
      async update(patch?: unknown): Promise<void> {
        if (!setEnabled) {
          // 抛错是故意：旧实现让市场以为「off ok=true」，实际插件一直在跑，
          // 用户看到的就是「停止不了」。现在至少失败会被它记进日志并回滚 UI。
          throw new Error('宿主没有提供启停能力（loader.update 不可用）')
        }
        const wanted = (patch ?? {}) as { disabled?: unknown }
        // 上游语义：`{ disabled: true }` = 停用。没给 `disabled` 就是启用。
        const enabled = wanted.disabled !== true
        await setEnabled(idText, enabled)
      }
    })
  }

  // 顺序稳定：`include:` 前缀推导与集合比较都依赖它不抖。
  return entries.sort((a, b) => String(a.options.id).localeCompare(String(b.options.id)))
}

/**
 * 挂上全部服务，返回**这次真的提供了哪些**。
 *
 * 返回值不是常量：将来某天要按插件白名单收窄面，这里就是唯一改动点，
 * 而 `provided` 与报错文案自动跟上（T-368 的差集算法读的正是它）。
 */
export function provideHostServices(ctx: ContextProvideLike, hooks: HostServiceHooks): string[] {
  ctx.provide('tools', {
    register: (definition: unknown): (() => void) => {
      hooks.onTool(definition)
      return (): void => undefined
    }
  })

  ctx.provide('sessionProjections', {
    register: (): (() => void) => () => undefined
  })

  ctx.provide('systemPrompt', {
    append: (section: unknown): void => {
      if (typeof section === 'string' && section.trim()) hooks.onSection(section)
    },
    // T-414：`section({ name, order, text })` 是 dsh 的**主力**接口（`tool-fs` 用它注册了
    // 3 段），只有 `append` 会直接 `TypeError: ctx.systemPrompt.section is not a function`
    // 把插件卡在 apply 里（T-248 §8.5 坑 3 已记，本次又撞一次）。
    // 消费侧同 `append`：片段进 `state.sections`，由 T-367 接到请求。
    section: (value: unknown): void => {
      const candidate = value as { text?: unknown } | null
      const text = typeof candidate?.text === 'string' ? candidate.text : null
      if (text && text.trim()) hooks.onSection(text)
    }
  })

  // dsh 的 webServer 语义：`register({ kind, path, handler })` 返回一个 disposer。
  // 插件普遍把它 push 进自己的 disposers 数组（composer-ease 的 `apply` 就是这样）。
  ctx.provide('webServer', {
    register: (route: unknown): (() => void) => {
      const candidate = route as PluginHttpRoute | null
      if (!candidate || typeof candidate.path !== 'string' || typeof candidate.handler !== 'function') {
        throw new Error('webServer.register 需要 { path, handler }')
      }
      return registerPluginHttpRoute(hooks.extensionId, candidate)
    }
  })

  // T-413：`commands` **必须提供，哪怕是空的**。
  // cordis 的 `inject` 缺服务时插件永远停在 pending、`apply` 一句都不跑 ——
  // 市场的「不支持就不注册命令」兑底分支也长在 `apply` 里，所以不给服务就连兑底都没有，
  // 它会永远 `waiting commands`（实测 T-412 之后就是这样）。
  // 空 `register` 等于「接受注册但不执行」，与它自己的兑底语义一致；
  // 本仓没有命令面板，真做一套注册表是 T-413 §五 明写不做的事。
  ctx.provide('commands', {
    register: (): (() => void) => () => undefined
  })

  // T-423：dshmarket 的 host 半第一句就是 `ctx.inject(['webServer','loader'], …)`，
  // 两个服务全齐才回调 —— 少了 `loader`，市场插件装进来也不 apply、不画界面。
  // 它全 `lib/` 只消费 `loader.entries()` 一种形态（只读遍历，零写操作），
  // 所以这里给一个只读视图，不给 commit / create / update / remove。
  const isActive = hooks.isActive ?? ((): boolean => true)
  ctx.provide('loader', {
    entries: (): LoaderEntryView[] => loaderEntries(isActive, hooks.setEnabled)
  })

  // T-426：第三方壳契约。`current.dir` 是本实例自己的扩展目录（绝不碰 `~/.dsh/profiles/*`）；
  // `pluginActivation` 故意不给 —— 上游会用 `hostReplayWaitMs: 8000` 等我们自己重放。
  ctx.provide('desktopProfiles', createDesktopProfiles())
  // `runPlugin` 的返回值形状与 `install-runner` 一致：市场点安装 → 落在我们自己的流水线上。
  ctx.provide('desktopPnpm', createDesktopPnpm())

  // T-447：官方给嵌入式宿主留的那条通道。只报位置不编版本（见 `extension-profile-context.ts`）。
  ctx.provide('profileContext', createProfileContext())

  return [...HOST_PROVIDED_SERVICES]
}

/**
 * 挂上 `fs` 服务（T-414）。
 *
 * 不手写 11 个方法：`@deepseek-ai/dsh-fs-local` 的 `LocalFileSystem` 就是官方本地后端
 * （`FileSystem extends Service`，构造里 `super(ctx, 'fs')`），`ctx.plugin()` 一挂就有，
 * 行为与 dsh 自己跑时逐字节一致（版本号语义、原子写、`FS_STALE_VERSION`、errno 分类）。
 *
 * 没有桩：造一个假的 `ctx.fs` 只会让 `dsh-fs` 转 green 然后一读就炸，
 * 比一直显示「等 fs」更坏（同 T-368 的裁定）。
 */
export async function provideFsService(ctx: ContextPluginLike): Promise<'vendor' | 'none'> {
  try {
    const mod = await loadVendorModule('@deepseek-ai/dsh-fs-local')
    const backend = mod?.LocalFileSystem ?? mod?.default
    if (typeof backend === 'function' && typeof ctx.plugin === 'function') {
      await ctx.plugin(backend, {})
      return 'vendor'
    }
  } catch (error) {
    // 服务已由别人 provide 时 cordis 自己会报；这里不吞错，留痕便于定位。
    process.stderr.write(`[extension] fs 服务挂载失败：${String(error)}\n`)
  }
  return 'none'
}

/** 插件拿到的 provider 控制柄（dsh 的形状：`{ signal, invalidate }`）。 */
interface SkillProviderControl {
  signal: AbortSignal
  invalidate: () => void
}

interface ContextPluginLike extends ContextProvideLike {
  plugin?: (module: unknown, config?: unknown) => unknown | Promise<unknown>
}

/**
 * 挂上 `skills` 服务（T-413）。
 *
 * 能用 vendor 的真实现就用它（`@deepseek-ai/dsh-skill` 的 `SkillRegistry` 是 cordis
 * `Service` 子类，`ctx.plugin` 一挂 `ctx.skills` 就有了）；拿不到才退到最小桩。
 *
 * 为什么不自写：市场的 `apply` 里第一句就是 `ctx.skills.registerProvider(create)`，
 * 它拿到的 provider 会被 dsh 的 catalog 真去调（`provider.name` / 列表语义）。
 * 桩只保证「不报错、能起来」，真实现才能让市场真的列出技能。
 */
export async function provideSkillsService(ctx: ContextPluginLike): Promise<'vendor' | 'stub'> {
  try {
    const mod = await loadVendorModule('@deepseek-ai/dsh-skill')
    const registry = mod?.SkillRegistry ?? mod?.default
    if (typeof registry === 'function' && typeof ctx.plugin === 'function') {
      await ctx.plugin(registry, {})
      return 'vendor'
    }
  } catch {
    // 落到桩：vendor 没装 / 实例不同 / 上游改形 —— 都不该把插件连坐掉
  }

  const providers = new Map<string, unknown>()
  ctx.provide('skills', {
    registerProvider: (create: (control: SkillProviderControl) => { name?: unknown }): (() => void) => {
      const lifecycle = new AbortController()
      const provider = create({ signal: lifecycle.signal, invalidate: (): void => undefined })
      const name =
        provider && typeof provider.name === 'string' && provider.name.trim()
          ? provider.name.trim()
          : `provider-${String(providers.size + 1)}`
      providers.set(name, provider)
      return (): void => {
        providers.delete(name)
        lifecycle.abort(new Error(`skill provider "${name}" disposed`))
      }
    },
    /** 只有桩才有；真实现走 dsh 自己的 collect / list。 */
    list: (): string[] => [...providers.keys()]
  })
  return 'stub'
}
