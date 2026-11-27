/**
 * T-499 刀 3a：把官方「核心服务组」装进进程级共享容器（走甲，D-011）。
 *
 * ## 这一刀要解决什么
 *
 * 插件（qoder、boot-suite、市场里的半成品）`inject` 里写着 `settings` / `configEditor`
 * / `tools` / `systemPrompt`，而我们这些名字一直是**自己手写的桩**（`extension-service-stubs.ts`）：
 * 形状对得上、语义对不上。qoder 的配置卡就是活证据 —— 座位出来了，`settings` 一问三没有，
 * host 半一条路由也不注册，面板上全是 404。
 *
 * 曾经想走的路是「给每个条目开面具」：在 `loader/patch-context` 里往 `entry.ctx` 上
 * `provide` 一份按扩展分身的假服务。探针实测证伪了这条路：
 * `.wishful-claw/notes/probe-t499-entry.mjs` 里条目一旦 `isolate: { tools, fs }`，
 * 我们在 patch-context 挂上去的 `tools` 就被隔离表挡在外面，插件 `apply` 读到的是
 * `{ tools: 'undefined', fs: 'undefined' }` —— 面具根本没戴到人脸上。
 *
 * ## 实测结论（`.wishful-claw/notes/probe-t499-core-services.mjs`）
 *
 * 反过来做就通了：**服务只装一份，装在共享容器上**，树里的条目什么都不用改。
 *
 * ```
 * systemPrompt | ok
 * fs           | ok   (LocalFileSystem)
 * credentials  | ok
 * subprocess   | ok
 * tools        | ok
 * configEditor | ok
 * settings     | ok
 * === 条目（不 isolate）看到的服务 ===
 * { tools: 'function', fsCtor: 'LocalFileSystem', settings: 'yes',
 *   configEditor: 'yes', systemPrompt: 'yes' }
 * ```
 *
 * 也就是说：条目根本不需要面具，因为官方本来就是「服务全局一份」的模型。
 * 之前拿不到，是因为我们只给了桩、真服务压根没装。
 *
 * ## 三条踩过的坑
 *
 * 1. **`fs` / `credentials` / `subprocess` 是「抽象 + 实现」成对的包**。抽象包自己也
 *    `super(ctx, '同名')`，两个都装就撞名：`service "fs" has been registered at <FileSystem>`。
 *    只装实现版（`-local`），服务面才是可用的（`readText` / `writeText` / `spawn` …）。
 * 2. **`configEditor` 和 `settings` 都要 `profileContext`**，而它全树没人 provide ——
 *    官方的 launcher 在 boot 里给。我们必须在装这两样之前先 `provide` 一份（字段照
 *    `ProfileContext` 抄，见 `extension-profile-context.ts`）。
 * 3. **`tools` 要 `systemPrompt`**，`settings` 要 `configEditor`，`configEditor` 要 `loader`。
 *    顺序错了就是「依赖未提供的服务」，所以装配顺序是写死的、不是集合。
 *
 * ## 这一刀**不做**什么
 *
 * 不挂官方 bundle 的整条运行时（`session` / `agent` / `hmr` …）：我们的 agent 在 C# 侧，
 * 那套东西上来只会另开一本账。这里只装插件 inject 得到的最小服务组。
 */

import { join } from 'node:path'
import { dshHostDir, loadVendorModule } from './dsh-platform'
import { createProfileContext } from './extension-profile-context'

/** 容器面：只用到 `plugin` / `provide` / `get` 三个。 */
export interface CoreServiceHost {
  plugin: (mod: unknown, config?: unknown) => Promise<unknown>
  provide?: (name: string, value: unknown) => void
  get?: (name: string) => unknown
}

/**
 * 装配清单：顺序即依赖顺序，别重排。
 *
 * `fs` / `credentials` / `subprocess` 只列实现版 —— 抽象版装上就撞名（见文件头坑 1）。
 * `credentials` / `subprocess` 已在 `extension-vendor-services.ts` 里装过（T-439/T-442），
 * 那边还要用实例做 fetch handler，所以这里不重复装，只装「以前没有的」。
 */
const CORE_PLAN: readonly { service: string; pkg: string }[] = [
  { service: 'systemPrompt', pkg: '@deepseek-ai/dsh-system-prompt' },
  { service: 'fs', pkg: '@deepseek-ai/dsh-fs-local' },
  { service: 'tools', pkg: '@deepseek-ai/dsh-tools' },
  { service: 'configEditor', pkg: '@deepseek-ai/dsh-config-editor' },
  { service: 'settings', pkg: '@deepseek-ai/dsh-settings' }
]

/** 装配结果。`failures` 非空就是「半真的」，调用方必须如实报出去（D-002）。 */
export interface CoreServiceState {
  /** 现在这份容器上真的拿得到的服务名。 */
  provided: string[]
  failures: { pkg: string; reason: string }[]
}

/**
 * 把官方核心服务组装进 `host`（进程级共享容器）。
 *
 * 失败不抛：逐项记进 `failures`。装不上的服务宁可没有 —— 插件会停在
 * 「依赖未提供的服务：xxx」，那是一句能被用户看懂的话；装一半的假服务会让它
 * 带着错误跑下去，错在更远的地方。
 */
export async function mountVendorCoreServices(host: CoreServiceHost): Promise<CoreServiceState> {
  const failures: CoreServiceState['failures'] = []

  // 坑 2：`configEditor` / `settings` 的 `inject` 里都有 `profileContext`，全树没人给。
  if (typeof host.provide === 'function' && host.get?.('profileContext') === undefined) {
    host.provide('profileContext', createProfileContext(dshHostDir()))
  }

  for (const { service, pkg } of CORE_PLAN) {
    if (host.get?.(service) !== undefined) continue
    const mod = await loadVendorModule(pkg)
    if (!mod) {
      failures.push({ pkg, reason: 'vendor 缺包' })
      continue
    }
    const plugin = (mod as { default?: unknown }).default ?? mod
    if (typeof plugin !== 'function' && typeof (plugin as { apply?: unknown }).apply !== 'function') {
      failures.push({ pkg, reason: '包不是插件形状' })
      continue
    }
    try {
      await host.plugin(plugin, {})
      if (host.get?.(service) === undefined) {
        failures.push({ pkg, reason: `plugin 成功但没有 ${service} 服务` })
      }
    } catch (error) {
      failures.push({ pkg, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  const provided = CORE_PLAN.map((item) => item.service).filter((name) => host.get?.(name) !== undefined)
  return { provided, failures }
}

/** 诊断：这份容器上核心服务组里哪些名字是活的。 */
export function coreServiceNames(host: CoreServiceHost): string[] {
  return CORE_PLAN.map((item) => item.service).filter((name) => host.get?.(name) !== undefined)
}

/** 配置根：`configEditor` 要读的 profile 目录（与 Loader 树的 `baseUrl` 同源）。 */
export function coreServiceProfileDir(): string {
  return join(dshHostDir())
}
