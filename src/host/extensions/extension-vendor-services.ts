/*
 * T-439：宿主把 dsh 自己的 vendor 服务接上（credentials / connection）。
 *
 * ## 为什么要有这一刀
 *
 * 市场装上来的 dsh 插件，`inject` 里普遍写着 `connection`（`dsh-media-desk`、
 * `dsh-plugin-image-workbench`、`dsh-composer-plus` 全是），我们只提供 11 个服务，
 * 于是它们全部停在 `waiting: 依赖未提供的服务：connection` —— 装了等于没装。
 *
 * ## 为什么不去自己实现
 *
 * 这两样都是 dsh 的正经 Service，带认证、RPC 注册表、cookie 生命周期、文件存储与热重载。
 * 照抄一份既慢又会漂。我们已经把 dsh 的整棵包族 vendor 在 `dsh-host/node_modules` 了
 * （T-412 起就这么干），那就直接 `ctx.plugin()` 官方实现：
 *
 *   - `@deepseek-ai/dsh-credentials-local` → provide `credentials`（文件后端 + env 兜底）
 *   - `@deepseek-ai/dsh-client-connection` → provide `connection`（RPC 传输 + `/api` 路由）
 *
 * 探针实测（2026-11-20，`.wishful-work/notes/probe-connection.mjs`）：两个包在我们的
 * `new Context()` 里 `plugin()` 都返回成功，`get('credentials')` / `get('connection')` 都拿得到，
 * 并各自往 webServer 注册了 `/api`（prefix）与 `/connect`（exact）。
 *
 * ## 边界（如实写）
 *
 * 每个扩展一个 Context、一份实例：`connection` 的 RPC 注册表因此是**每扩展独立**的，
 * 而`/api` 路由只有第一条注册真正挂到我们的 webServer 上。也就是说：插件 `inject connection`
 * 不再 pending、host 半能 apply、能自己的端点里收请求；但「多个插件的端点共用一张表」
 * 还没有 —— 那是下一页的事，不在这刀假装做到。
 */

import { join } from 'node:path'
import type { ContextLike } from './extension-cordis-loader'
import { dshHostDir, loadVendorModule } from './dsh-platform'

const CREDENTIALS_PACKAGE = '@deepseek-ai/dsh-credentials-local'
const CONNECTION_PACKAGE = '@deepseek-ai/dsh-client-connection'
const SUBPROCESS_PACKAGE = '@deepseek-ai/dsh-subprocess-local'

/** runtime 只用到 `plugin`（provide 已经在 provideHostServices 里做过了）。 */
interface PluginHost {
  plugin: (mod: unknown, config?: unknown) => Promise<unknown>
}

/**
 * 把 vendor 的 credentials / connection 挂到这个扩展的容器里。
 *
 * 顺序不能反：`connection` 的 `inject` 里写着 `credentials`，cordis 会等它 —— 反了只是
 * 停在 pending，看起来像没生效，其实是自己把顺序写错了。
 *
 * @returns 真的 provide 出来的服务名（vendor 包缺失时为 `[]`，不抛：插件继续按「缺服务」等）。
 */
export async function provideVendorHostServices(ctx: ContextLike): Promise<string[]> {
  const provided: string[] = []
  const host = ctx as unknown as PluginHost

  const credentials = await mount(host, CREDENTIALS_PACKAGE, {
    // 与 dsh 的 `$DSH_HOME/.credentials.yaml` 同一语义，只是放在我们的数据目录里。
    path: join(dshHostDir(), '.credentials.yaml')
  })
  if (credentials) provided.push('credentials')

  const connection = await mount(host, CONNECTION_PACKAGE, {})
  if (connection) provided.push('connection')

  // T-440：`subprocess` 是 dsh 的本地子进程运行时（终端/命令跑在它上面）。
  // 它不依赖会话引擎，单独就能站住 —— `dsh-composer-plus` 这类插件要的第一样就是它。
  const subprocess = await mount(host, SUBPROCESS_PACKAGE, {})
  if (subprocess) provided.push('subprocess')

  return provided
}

/**
 * 加载并 plugin 一个 vendor 包。
 *
 * vendor 模块的 `default` 才是插件（`export default class XxxService extends Service`）；
 * 拿不到包、或包不是插件形状，都只返回 false —— 让插件停在「缺服务」而不是整条加载失败。
 */
async function mount(host: PluginHost, specifier: string, config: unknown): Promise<boolean> {
  const mod = await loadVendorModule(specifier)
  if (!mod) {
    process.stderr.write(`[extension] vendor 缺包：${specifier}\n`)
    return false
  }
  const plugin = (mod as { default?: unknown }).default ?? mod
  if (typeof plugin !== 'function' && typeof (plugin as { apply?: unknown }).apply !== 'function') {
    process.stderr.write(`[extension] vendor 包不是插件形状：${specifier}\n`)
    return false
  }
  try {
    await host.plugin(plugin, config)
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[extension] vendor 服务挂载失败：${specifier} → ${message}\n`)
    return false
  }
}
