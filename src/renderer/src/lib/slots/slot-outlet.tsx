/**
 * T-386：座位出口 —— 布局里写 `<SlotOutlet name="sidebar" />`，谁来渲染由注册表说了算。
 *
 * 空座渲染 `null`（不是空 div）：判据 2 要求「撤掉后不留占位、布局无位移」，
 * 留一个空 wrapper 就已经位移了。
 *
 * 超标待拆分（2026-12-18，行数以实际为准）：T-626-70 补 hoc 分支后越过 500 行门禁。
 * 拆分方向：把 `SlotOutletImpl` 的 kind 分支与 hoc/keyed 组合抽成独立模块（`renderEntry` 作为回调传入），
 * 本文件只留入口与订阅；拆分另开一刀，不在补座单据里顺手做。
 */

import { Fragment, useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import {
  dshProjectionRevision,
  readDshProjection,
  subscribeDshProjections
} from '@renderer/lib/plugins/dsh-projections'
import { useDshChat } from '@renderer/lib/plugins/dsh-chat-snapshot'
import {
  isSlotName,
  resolveChain,
  resolveHoc,
  resolveKeyed,
  resolveList,
  resolveSingle,
  slotRegistry,
  slotSpec,
  type SlotEntry,
  type SlotName,
  type SlotRegistry,
  type SlotSpec
} from './registry'
import { crashedSeats, dshSlotToOurSlot, isDeliberatelyUnprovided, unimplementedSlots } from './dsh-slot-names'

/**
 * 读某座当前的条目。订阅的是版本号而不是数组 —— 数组每次都是新引用，
 * 拿它当快照会让 `useSyncExternalStore` 每次都判定「变了」。
 */
export function useSlotEntries(
  name: string,
  registry: SlotRegistry = slotRegistry
): readonly SlotEntry[] {
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribe(listener),
    [registry]
  )
  const snapshot = useCallback(() => registry.version(), [registry])
  const version = useSyncExternalStore(subscribe, snapshot, snapshot)
  return useMemo(() => registry.entries(name), [registry, name, version])
}

/**
 * 插件条目崩了时的兑底（T-391）。
 *
 * ## 为什么必须挂在这层
 *
 * 座位里的组件来自**外部插件**，它拿到的是我们递过去的一堆门面，里面任何一个
 * 小缺口（某个图标导出是 undefined、某个服务形状不对）都会在插件自己的 render 里炸。
 * 没有这层的话，炸的是整棵 React 树 —— 用户看到的就是一张 Renderer Error 白屏，
 * 聊天、终端、设置全没了。实测：装上一个 dsh 市场插件就能把壳打到白屏。
 *
 * 兑底是**静默的**（2026-12-19 老大口径：「渲染有问题就不显示」）：插件崩了就不画任何东西，
 * 不往界面上铺红条 —— 红条会被当成我们自己的报错，而且一条会话里每条气泡各画一次就是一大片。
 * 崩溃只落 warn 日志并记进 `crashedSeats`（供同座位收敛其余条目 / 复位用）。
 */

/**
 * T-394 刀 B：dsh 座位组件的标准 props `useProjection(key, select?)`。
 *
 * 插件在自己的组件里当 hook 调它，所以这里可以是 hook；写成模块级常量而不是每次
 * 现造函数，是因为插件常把它塞进 useEffect 的依赖数组 —— 每次换个新函数等于每帧重跑 effect。
 */
function useDshProjection(key: string, select?: (value: unknown) => unknown): unknown {
  // 订阅的是版本号：投影快照变了才重渲染，不是每个流式帧都变。
  useSyncExternalStore(subscribeDshProjections, dshProjectionRevision, dshProjectionRevision)
  const value = readDshProjection(key)
  return typeof select === 'function' ? select(value) : value
}

/** 座位名的两套写法都认（我们自己的 / dsh 的 / 父条目声明过的子座位），认不出返回 null。 */
function resolveAnySlotName(raw: string, registry: SlotRegistry = slotRegistry): string | null {
  if (isSlotName(raw)) return raw
  const mapped = dshSlotToOurSlot(raw)
  if (mapped !== null) return mapped
  // T-429：子座位名不做映射，原样用（父条目 `register({ children })` 声明过就算数）
  return registry.childSeats().has(raw) ? raw : null
}

/**
 * T-429：出口自己的座位规格。
 *
 * 静态表优先；子座位从声明里取 `kind`（只认 single / list，其余降为 list）。
 * 两边都没有时当 list —— 宁可多画一条，也不要因为一个还没声明的名字把整页炸掉。
 */
function resolveOutletSpec(name: string, registry: SlotRegistry = slotRegistry): SlotSpec {
  if (isSlotName(name)) return slotSpec(name)
  return (
    registry.childSeats().get(name) ?? {
      kind: 'list',
      dsh: name,
      description: '插件声明的子座位'
    }
  )
}

/**
 * dsh 标准 props 里的 `renderSlot(name, props?)`：插件在自己的卡片里嵌**另一个座位**。
 *
 * `dsh-550c-boot` 就是这么崩的（真机取证：`props.renderSlot is not a function`）——
 * 它在设置项里嵌一层子座位，我们没给这个函数，它整块挂掉，界面上只剩一条崩溃横条。
 *
 * 三条硬约束：
 *
 * 1. **认不出名字不许抛**。插件写的是 dsh 座位名，我们没实现的那些（占多数）应当
 *    安静地渲染 `null` 并记进「未实现座位」账本 —— 抛异常等于把插件整块打死，
 *    只为了一个内嵌小卡片。
 * 2. **不许自我递归**。座位名解析结果等于当前正在渲染的座位时直接返回 `null`，
 *    否则 `settings.section` 里 `renderSlot('settings.section')` 会把栈打穿。
 * 3. **引用要稳定**。插件会把它塞进 effect 依赖，每帧现造等于每帧重跑（见上面 `useDshProjection`）。
 *    所以按**座位条目**缓存在 WeakMap 里 —— 条目是注册表里的稳定对象。
 */
const seatPropsCache = new WeakMap<SlotEntry, Record<string, unknown>>()

function seatStandardProps(
  entry: SlotEntry,
  currentName: string,
  registry: SlotRegistry = slotRegistry
): Record<string, unknown> {
  const cached = seatPropsCache.get(entry)
  if (cached !== undefined) return cached

  const props: Record<string, unknown> = {
    useProjection: useDshProjection,
    // T-626：`conversation.input.dock` 等座位把 `useChat(selector)` 放进标准 props。
    // 不给就是 `useChat is not a function` → 整条插件条目崩掉（dsh-cheso-design 现场）。
    useChat: useDshChat,
    renderSlot: (rawName: string, slotProps?: Record<string, unknown>): React.JSX.Element | null => {
      const name = typeof rawName === 'string' ? resolveAnySlotName(rawName, registry) : null
      if (name === null) {
        // T-497 §六（甲案）：有意不提供的座位（名单在 dsh-slot-names）不进账本。
        if (!isDeliberatelyUnprovided(String(rawName))) {
          unimplementedSlots.note(String(rawName), entry.pluginId)
        }
        return null
      }
      if (name === currentName) return null
      return <DynamicSlotOutlet name={name} props={slotProps} registry={registry} />
    }
  }
  seatPropsCache.set(entry, props)
  return props
}


/**
 * T-401：一条座位条目在锚点导航里的 DOM id。
 *
 * 用 `entry.seq`（注册序号，座位内唯一）而不是 `entry.id`（含 `#`），
 * 免得在 `querySelector` 里还得转义。
 */
export function slotAnchorId(entry: SlotEntry): string {
  return `sec-slot-${entry.name.replace(/\./g, '-')}-${entry.seq}`
}

/**
 * T-401：
 * 一个插件在一页里只给一条锚点（第一行）。
 *
 * 锚点名字三级兜底：注册时自己报的名字 → 插件清单里的名字（洗成好看点的形式）→ pluginId。
 * 插件自己画标题、又不报名字的情况很常见（550C 就是），所以清单这级是必须的，否则
 * 用户看到的永远是宿主那几条。
 */
export interface SlotAnchorPick {
  /** 被当作锚点的那一条（`SlotEntry.id`）。 */
  entryId: string
  /** DOM 上用它的 `id`。 */
  id: string
  label: string
}

/** 插件清单名往往就是包名（`dsh-550c-boot`），去前缀、拆连字符，至少能当个标识。 */
function tidyPluginName(raw: string | undefined, pluginId: string): string | null {
  const source = (raw ?? pluginId).replace(/^@[^/]+\//, '').replace(/^dsh-/, '')
  const text = source.replace(/[-_]+/g, ' ').trim()
  return text.length > 0 ? text : null
}

function pickSlotAnchors(entries: readonly SlotEntry[]): SlotAnchorPick[] {
  const seen = new Set<string>()
  const out: SlotAnchorPick[] = []
  for (const entry of resolveList(entries)) {
    if (entry.pluginId === 'builtin' || seen.has(entry.pluginId)) continue
    const label =
      typeof entry.title === 'string' && entry.title.length > 0
        ? entry.title
        : tidyPluginName(entry.pluginName, entry.pluginId)
    if (label === null) continue
    seen.add(entry.pluginId)
    out.push({ entryId: entry.id, id: slotAnchorId(entry), label })
  }
  return out
}

/** 本座位里每个插件（非内置）第一条条目的 id —— 渲染时只给它们包锚点容器。 */
function anchorEntryIds(entries: readonly SlotEntry[]): Set<string> {
  const seen = new Set<string>()
  const out = new Set<string>()
  for (const entry of resolveList(entries)) {
    if (entry.pluginId === 'builtin' || seen.has(entry.pluginId)) continue
    seen.add(entry.pluginId)
    out.add(entry.id)
  }
  return out
}

/**
 * T-401：锚点导航要用的一条条目录项。
 *
 * 清单名不在这里查 —— `entry.pluginName` 注册那刻就带上了。
 * 以前那份写了 `useExtensionStore`，结果把整个 store 树拖进了
 * `lib/slots` 的测试包（`@shared/*` 解不开），现在回到纯函数。
 */
export function useSlotAnchors(
  name: string,
  registry: SlotRegistry = slotRegistry
): Array<{ id: string; label: string }> {
  const entries = useSlotEntries(name, registry)
  return useMemo(
    () => pickSlotAnchors(entries).map(({ id, label }) => ({ id, label })),
    [entries]
  )
}

/** 座位组件的标准 props（dsh `standardProps` 里我们已实现的那几项）。 */

/**
 * T-403：设置页条目的卡片壳。
 *
 * **必须与 `components/settings/settings-primitives.tsx` 里 `SettingsSection` 的外层类名一致**
 * （`rounded-xl border border-border/60 bg-card/40 p-4`）—— 插件画的内容与内置段落坐在同一列里，
 * 两边不一样就是「一半卡片一半裸控件」。
 *
 * 为什么不从那边 import：`lib/slots` 被 `tests/slot-registry` 用 esbuild 单独打包，
 * import `components/settings/*` 会把 lucide / Radix 一起拖进测试包。改一处请改两处。
 */
const SETTINGS_CARD_CLASS = 'rounded-xl border border-border/60 bg-card/40 p-4'

/**
 * T-626-70：hoc 转发内容锚点（同上游 `data-slot-children` + `display:contents`）——
 * 占位者把宿主 children 放回原位时仍可被定位，且锚点本身不参与布局。
 */
const HOC_CHILDREN_STYLE = { display: 'contents' } as const

export interface SlotOutletProps {
  props?: Record<string, unknown>
  registry?: SlotRegistry
  /**
   * T-401：给「目录型」座位（设置页）开锚点容器。
   *
   * 默认关：`composer.input.right` 这类是一排按钮，外面套一层 div 就变成
   * 「一个 1px 宽的 flex 子项」（真机实测），按钮整排跟着塌。
   */
  anchorEntries?: boolean
  /**
   * T-403：给条目包一层与内置 `SettingsSection` 同款的卡片壳（设置页专用）。
   *
   * 默认关，只给 `settings.general.item` 开：那里内置段落全是卡片，插件条目裸插进来
   * 就显得像「没写完的一页」（用户 11-19 截图）。宽度仍由宿主的内容列决定（`max-w-4xl`），
   * 壳里画什么完全交给插件，宿主不抢标题层。
   *
   * T-418：卡片单位是**插件**，不是条目 —— 开启后会先按 `pluginId` 分组，一组一张卡，
   * 组内多条用分隔线切开。T-403 原本一条一卡，550C 插了 6 行就被拆成 6 张卡。
   *
   * 与 `anchorEntries` 同时开时**合并成同一层 div**：T-401 已经因为多包一层
   * div 把 `composer.input.right` 塌成 1px 出过事故。
   */
  cardEntries?: boolean
  /**
   * T-429：只要这一条（`SlotEntry.id`）。
   *
   * 设置页的「插件页签」每一条 section 一个页签，切到哪个就只渲染哪一条；
   * 不传则渲染整个座位（与以前一致）。
   */
  only?: string
  /**
   * T-696：按 dsh 注册签名里的 `id`（本仓存于 `SlotEntry.panelId`）精确取**一条**。
   *
   * 上游 `renderSlot('settings.section.icon', …, { only: row.id, fallback })` 里的 `row.id`
   * 是插件注册时写的语义 id，不是我们的内部条目 id；同 id 多条目（如热刷新残留）按既定胜者规则
   * 只渲染一条。无匹配时渲染 `fallback`。
   */
  onlyId?: string
  /**
   * T-434：只要**这个插件**的条目（按 `pluginId` 过滤）。
   *
   * 市场页用它：`settings.section` 里混着所有插件的设置段落（550C 也注册了），
   * 而市场页只该画市场插件那一组 —— 不然已装插件的配置会把市场本体挤掉大半高度。
   * 这是座位出口的能力，不是为某个插件写特例：谁在 `onlyPlugin` 里谁生效。
   */
  onlyPlugin?: string
  /**
   * T-626-18/42：`chain` 座全 `null`（或无人注册）时的回落内容。
   * 仅 `chain` 座读取；`single` / `list` 的空座行为不变（返回 `null`）。
   */
  fallback?: ReactNode
  /**
   * T-626-70：`hoc` 座占位者包住的宿主内容（上游 `children`）。
   * 无条目时原样返回；有层时每层组件拿到 `children`，转发内容带 `data-slot-children` 锚点。
   */
  children?: ReactNode
  /**
   * T-626-71：`keyed` 座派发键（上游 `RenderOpts.entryKey`）—— 精确匹配条目的 `key`。
   * 无匹配或无条目不渲染（返回 `null`）。
   */
  entryKey?: string
}

/** 真正的实现：名字是 `string`（子座位名只能在运行期知道）。 */
function SlotOutletImpl({
  name,
  props,
  registry,
  anchorEntries = false,
  cardEntries = false,
  only,
  onlyId,
  onlyPlugin,
  fallback,
  children,
  entryKey
}: SlotOutletProps & { name: string }): React.JSX.Element | null {
  const all = useSlotEntries(name, registry)
  const entries = useMemo(() => {
    const filtered = all.filter(
      (entry) =>
        (only === undefined || entry.id === only) &&
        (onlyPlugin === undefined || entry.pluginId === onlyPlugin)
    )
    if (onlyId === undefined) return filtered
    // 同语义 id 可能有多条（热刷新残留）：取唯一胜者，不能把重复图标全画出来。
    const winner = resolveSingle(filtered.filter((entry) => entry.panelId === onlyId))
    return winner === null ? [] : [winner]
  }, [all, only, onlyId, onlyPlugin])
  const spec = resolveOutletSpec(name, registry)
  const anchorIds = useMemo(
    () => (anchorEntries ? anchorEntryIds(entries) : new Set<string>()),
    [anchorEntries, entries]
  )

  /**
   * 渲染一条座位条目。
   *
   * 内置项（`builtin`）不包边界：它们崩了就是我们的 bug，应该冒到上面那层
   * 显眼的错误页去修；插件项包着，隔离在它自己那一块。
   *
   * `withAnchor`：锚点容器是否由这里负责。按插件合卡时外面已经有一层卡片
   * 拿锚点 id 了，再套一层就是“卡片里又一张卡”。
   */
  const renderEntry = (
    entry: SlotEntry,
    key: string,
    withAnchor = true,
    entryProps?: Record<string, unknown>
  ): React.JSX.Element => {
    const Item = entry.component
    /**
     * T-456：同一个插件在同一个座位里，坏一个就不再挨个试。
     *
     * 现场：`dsh-composer-plus` 在 composer 工具栏注册了 8 个部件，全都依赖本壳没提供的
     * dsh 会话服务 —— 于是 8 条「插件崩了」并排铺在输入框上面。原因只有一个，
     * 界面不该显示 8 次。
     *
     * 收敛规则：该插件在该座位已有崩溃记录时 —— 记录里那一条继续画（它自己由 ErrorBoundary
     * 兜着，重渲染不会再崩第二次），**其余条目不再挂载**，一条红条带「共 N 个部件未加载」。
     */
    if (entry.pluginId !== 'builtin') {
      const crashed = crashedSeats.first(name, entry.pluginId)
      if (crashed !== undefined && crashed.entryId !== entry.id) {
        return <Fragment key={key} />
      }
    }
    // 顺序：宿主 props（座位上下文）→ 插件自己的 `inject()` / `t`。
    // 后者放后面，是因为它们才是插件组件签名里点名要的；同名冲突时插件自己的优先。
    const resolvedProps = entryProps ?? props
    const element = (
      <Item {...seatStandardProps(entry, name, registry)} {...(resolvedProps ?? {})} {...(entry.composeProps?.() ?? {})} />
    )
    if (entry.pluginId === 'builtin') return <Fragment key={key}>{element}</Fragment>
    const bounded = (
      <ErrorBoundary
        key={key}
        // 座位版本或条目变了就复位 —— 插件重装/重新启用后应该给它一次干净的机会。
        resetKey={`${entry.pluginId}:${entry.id}:${entries.length}:${crashedSeats.countFor(name, entry.pluginId)}`}
        // T-456：日志也收敛 —— 同一插件同一座位只说一次，否则每次启动刷几十条同一堆栈。
        onError={(error) => {
          const first = crashedSeats.note({
            slot: name,
            pluginId: entry.pluginId,
            entryId: entry.id,
            reason: error?.message ?? '未知错误'
          })
          if (first) {
            console.warn(
              `[dsh-slots] ${entry.pluginId} 在座位 ${name} 崩溃，该座位的其余部件不再挂载：${error?.message ?? '未知错误'}`
            )
          }
        }}
        fallback={() => null}
      >
        {element}
      </ErrorBoundary>
    )
    // T-401：每个插件的第一条包一层锚点容器（导航要能滚到它）。
    // 其余条目不包 —— 多一层 div 就可能改掉插件自己的 flex/grid 排版。
    //
    // T-418：卡片壳不在这一层套了。一条一卡会把「一个插件提供多块」拆成一堆卡片，
    // 与内置段落的「一段一卡」也对不上。卡片改到下面按 pluginId 合并后统一给。
    const isAnchor = withAnchor && anchorIds.has(entry.id)
    if (!isAnchor) return bounded
    return (
      <div key={key} id={slotAnchorId(entry)} className="scroll-mt-6">
        {bounded}
      </div>
    )
  }

  if (spec.kind === 'chain') {
    const elected = resolveChain(entries, props ?? {})
    if (elected === null) return <>{fallback ?? null}</>
    return renderEntry(elected.entry, `${elected.entry.pluginId}:${elected.entry.id}`, true, {
      ...(props ?? {}),
      matched: elected.matched
    })
  }

  if (spec.kind === 'keyed') {
    const winner = resolveKeyed(entries, entryKey)
    return winner ? renderEntry(winner, `${winner.pluginId}:${winner.id}`) : null
  }

  if (spec.kind === 'hoc') {
    const layers = resolveHoc(entries)
    if (layers.length === 0) return <>{children ?? null}</>
    let inner: ReactNode = (
      <div data-slot-children={name} style={HOC_CHILDREN_STYLE}>
        {children ?? null}
      </div>
    )
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const entry = layers[index]
      const layer = renderEntry(entry, `${entry.pluginId}:${entry.id}`, true, {
        ...(props ?? {}),
        children: inner
      })
      inner =
        index === 0 ? (
          layer
        ) : (
          <div data-slot-children={name} style={HOC_CHILDREN_STYLE}>
            {layer}
          </div>
        )
    }
    return <>{inner}</>
  }

  if (spec.kind === 'single') {
    const winner = resolveSingle(entries)
    if (!winner) return onlyId === undefined ? null : <>{fallback ?? null}</>
    return renderEntry(winner, `${winner.pluginId}:${winner.id}`)
  }

  const list = resolveList(entries)
  if (list.length === 0) return onlyId === undefined ? null : <>{fallback ?? null}</>

  if (!cardEntries) {
    return <>{list.map((entry) => renderEntry(entry, `${entry.pluginId}:${entry.id}`))}</>
  }

  /**
   * T-418：设置页的卡片单位是**插件**，不是条目。
   *
   * 用户 11-19：「550C 不是一个插件么，怎么外观那里给了那么多卡片给它，理论上是一个卡片」
   * —— 一个插件往座位里插十行，就该是一张卡里十行，中间用分隔线，
   * 而不是十张卡。这里是**全局规则**，不看插件是谁、不为任何插件特判；
   * 同名单中相邻的同一 `pluginId` 归一组，不同插件各一张卡。
   *
   * 锚点仍在“每个插件第一条”那个位置（`anchorEntryIds`），合卡后正好一插件一锚点。
   */
  const groups: Array<{ pluginId: string; entries: SlotEntry[] }> = []
  for (const entry of list) {
    const last = groups[groups.length - 1]
    if (last && last.pluginId === entry.pluginId) last.entries.push(entry)
    else groups.push({ pluginId: entry.pluginId, entries: [entry] })
  }

  return (
    <>
      {groups.map((group) => {
        const anchorEntry = group.entries.find((entry) => anchorIds.has(entry.id))
        const multi = group.entries.length > 1
        return (
          <div
            key={group.pluginId}
            id={anchorEntry ? slotAnchorId(anchorEntry) : undefined}
            className={
              `scroll-mt-6 min-w-0 ${SETTINGS_CARD_CLASS}` +
              // 多块才画分隔线；单块保持与内置段落完全一致的观感。
              // 块自己的上下 padding 用 `py-3` 撑开分隔线，首尾两块的贴边 padding 归零，
              // 这样“单块”与“多块”在卡片边缘的留白都是 p-4，不多不少。
              (multi
                ? ' divide-y divide-border/60 [&>*]:py-3 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0'
                : '')
            }
          >
            {group.entries.map((entry) =>
              renderEntry(entry, `${entry.pluginId}:${entry.id}`, false)
            )}
          </div>
        )
      })}
    </>
  )
}

/**
 * 静态座位的出口 —— 布局里写 `<SlotOutlet name="sidebar" />`，名字写错编译期就报。
 *
 * 子座位（运行期才知道名字的）用 `DynamicSlotOutlet`；两者实现是同一个。
 */
export function SlotOutlet(props: SlotOutletProps & { name: SlotName }): React.JSX.Element | null {
  return <SlotOutletImpl {...props} />
}

/** T-429：运行期才知道名字的座位（插件声明的子座位、`renderSlot` 拿到的名字）。 */
export function DynamicSlotOutlet(
  props: SlotOutletProps & { name: string }
): React.JSX.Element | null {
  return <SlotOutletImpl {...props} />
}
