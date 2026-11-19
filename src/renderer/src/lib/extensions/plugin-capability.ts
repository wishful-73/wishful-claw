/**
 * T-393 刀 1：把一个 dsh 客户端插件分成「能跑 / 缺东西」三类，**求值之前就判**。
 *
 * ## 为什么要在执行前判
 *
 * 现在只有执行后才知道：`ctx.remote.$mount()` 抛了错（刀 2），日志里留一条。
 * 但用户看到的是「装完了，界面没变」，而分类能在他点安装之前就说清楚：
 * 这个插件要的一半能力我们这儿没有。
 *
 * ## 三类怎么判（都只看产物源码，不执行）
 *
 * - `needs-host-runtime`：源码里挂 remote（`$mount(...)`）—— 它要 host 半注册的方法，
 *   而 host 半要 dsh 运行时。这类插件装上也只是装上了。
 * - `needs-missing-service`：`inject` 里点名的服务我们没有（`dsh-client-ui-settings` 这类）。
 * - `client-only`：只要座位（`slots` / `theme`）、locale、样式就够 —— 这类是真能跑起来的。
 *
 * ## 只做文字判定，不假装精确
 *
 * 扫源码一定会有误判（压缩产物里字符串可能长得像调用）。所以：
 * 判定是「提示」不是「拦安装」；抓不到命名空间就空着，不编一个。
 */

/** 三类结论。 */
export type PluginCapabilityKind = 'client-only' | 'needs-host-runtime' | 'needs-missing-service'

export interface PluginCapability {
  kind: PluginCapabilityKind
  /** `needs-host-runtime`：它要挂的 remote 命名空间（抓不到就是空数组）。 */
  namespaces: string[]
  /** `needs-missing-service`：点名了但我们没提供的服务名。 */
  missing: string[]
}

/**
 * 座位名与生命周期动词：它们在 `ctx` 上，却不走服务表。
 *
 * 算成「缺服务」会让几乎每个插件都报缺 —— 那是噪音，不是分析。
 */
const SEAT_NAMES = new Set(['slots', 'theme', 'effect', 'inject', 'logger'])

/** 产物里挂 remote 的痕迹。两个都要有才算：`$mount` 单看可能是别的东西。 */
const MOUNT_PATTERN = /\$mount\s*\(/
const REMOTE_REF_PATTERN = /\bremote\b/
/** `namespace: "resumeButton"` —— dsh 的远程贡献里必带这一项。 */
const NAMESPACE_PATTERN = /namespace\s*:\s*['"]([^'"]+)['"]/g
/** `exports.inject = ['remote', …]` / `inject: ['slots']`。 */
const INJECT_PATTERN = /(?:exports\.inject|inject)\s*[:=]\s*\[([^\]]*)\]/g
const STRING_LITERAL = /['"]([^'"]+)['"]/g

/**
 * 从产物源码里读 `inject` 声明。
 *
 * 多个数组声明时取**并集**（产物里可能 `exports.inject` 与内联对象都出现），
 * 空数组不算「声明了空依赖」—— 拿不到就当没声明，交给 `available` 兜。
 */
export function readInjectFromSource(source: string): string[] {
  const names = new Set<string>()
  for (const match of source.matchAll(INJECT_PATTERN)) {
    const body = match[1] ?? ''
    for (const literal of body.matchAll(STRING_LITERAL)) {
      const name = literal[1]?.trim()
      if (name) names.add(name)
    }
  }
  return [...names]
}

/** 源码里声明的 remote 命名空间（去重、保序）。 */
export function readRemoteNamespaces(source: string): string[] {
  const names: string[] = []
  for (const match of source.matchAll(NAMESPACE_PATTERN)) {
    const name = match[1]?.trim()
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

/**
 * 判一个客户端插件的类别。
 *
 * `available` 是宿主真的能给的服务名（`dsh-client-services` 那几张表）。
 * 不传就只按「有没有挂 remote」判 —— 缺服务那一档需要它才说得准。
 */
export function classifyClientHalf(input: {
  source: string
  inject?: readonly string[]
  available?: readonly string[]
}): PluginCapability {
  const namespaces = readRemoteNamespaces(input.source)
  if (MOUNT_PATTERN.test(input.source) && REMOTE_REF_PATTERN.test(input.source)) {
    return { kind: 'needs-host-runtime', namespaces, missing: [] }
  }

  const available = new Set((input.available ?? []).map((name) => name.trim()))
  const missing: string[] = []
  for (const name of input.inject ?? []) {
    const key = name.trim()
    if (!key || SEAT_NAMES.has(key) || available.has(key)) continue
    // `remote.credentials` 这类带点的名字是「同一个服务的子面」：根段在就说明那个服务我们有，
    // 子面缺不缺是运行时的事 —— 在这里报缺会把市场插件（它真写着 `remote.credentials`）判成缺服务。
    const root = key.split('.')[0] ?? ''
    if (root && available.has(root)) continue
    if (!missing.includes(key)) missing.push(key)
  }
  if (missing.length > 0) return { kind: 'needs-missing-service', namespaces, missing }
  return { kind: 'client-only', namespaces, missing: [] }
}

/** 一句话结论 —— 日志、卡片 title、面板都用同一句，别处不再各写一份。 */
export function describeCapability(capability: PluginCapability): string {
  if (capability.kind === 'needs-host-runtime') {
    const who = capability.namespaces.length > 0 ? `（${capability.namespaces.join('、')}）` : ''
    return `要 dsh 宿主服务${who}：这一半依赖 dsh 运行时，本壳没有`
  }
  if (capability.kind === 'needs-missing-service') {
    return `我们要不出的服务：${capability.missing.join('、')}`
  }
  return '只用座位与样式，本壳能跑'
}

/* ── 结果账本：loader 写、市场卡片读 ──────────────────────────────────── */

const recorded = new Map<string, PluginCapability>()
const listeners = new Set<() => void>()
let snapshot: ReadonlyMap<string, PluginCapability> = new Map()

function publish(): void {
  snapshot = new Map(recorded)
  for (const listener of listeners) listener()
}

/** 记一条分类结果（同一个 id 覆盖）。 */
export function recordCapability(extensionId: string, capability: PluginCapability): void {
  const previous = recorded.get(extensionId)
  if (
    previous &&
    previous.kind === capability.kind &&
    previous.namespaces.join() === capability.namespaces.join() &&
    previous.missing.join() === capability.missing.join()
  ) {
    return
  }
  recorded.set(extensionId, capability)
  publish()
}

/** 读某个已装插件的分类结果；没记过就是 `undefined`（卡片据此什么都不显示）。 */
export function capabilityOf(extensionId: string): PluginCapability | undefined {
  return recorded.get(extensionId)
}

/** 订阅分类结果（`useSyncExternalStore` 用）。 */
export function subscribeCapabilities(listener: () => void): () => void {
  listeners.add(listener)
  return (): void => {
    listeners.delete(listener)
  }
}

/** 当前快照（同一个对象直到下次变更 —— `useSyncExternalStore` 要求引用稳定）。 */
export function capabilitySnapshot(): ReadonlyMap<string, PluginCapability> {
  return snapshot
}
