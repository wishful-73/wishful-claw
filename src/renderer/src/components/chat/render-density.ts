/*
 * S-225：聊天窗时间轴渲染详细度（3 档）。
 *
 * 这个文件只放**纯函数**，不 import React、不读 store —— 目的只有一个：能直接在 node 里跑单测。
 * 组件侧通过 `use-density-override.ts` 的 `useDensityPolicy()` 拿 policy，再交给这里的
 * `derive*` 函数算默认折叠态。
 *
 * 为什么要有这一层：档位矩阵原本散在 7 个组件里各写一套 if，改一处漏三处。
 * 收敛成「policy 对象 + 7 个派生函数」之后，矩阵只有本文件这一份真源。
 */

import type { ChatRenderDensity } from '@renderer/stores/settings-store-types'

/** 三档的固定顺序，滑块刻度与循环切换都依赖它。 */
export const CHAT_RENDER_DENSITIES = ['text', 'compact', 'detail'] as const

export const DEFAULT_CHAT_RENDER_DENSITY: ChatRenderDensity = 'compact'

/** 任何来路不明的值（旧配置、手改 JSON、未来新增的档位）一律回落 compact。 */
export function normalizeChatRenderDensity(value: unknown): ChatRenderDensity {
  return value === 'text' || value === 'compact' || value === 'detail'
    ? value
    : DEFAULT_CHAT_RENDER_DENSITY
}

export function isChatRenderDensity(value: unknown): value is ChatRenderDensity {
  return value === 'text' || value === 'compact' || value === 'detail'
}

/**
 * 某一档下各渲染单元的默认开合策略。
 *
 * 命名统一用「折叠 / 展开」而不是「true / false」—— 布尔值本身说明不了方向，
 * 五个 true 排在一起没人看得出这档到底藏了多少东西。
 */
export interface ChatRenderDensityPolicy {
  /**
   * 过程层折叠块（`ExecutionProcessBlock`）：**执行结束后**是否保持展开。
   *
   * 老大 2026-12-05 20:36：「所有的档位都是结束后 出现折叠块 收起」
   * ⇒ 三档一律 false。极简档执行中有折叠块（可收起），但收尾后同样合上；
   * 它跟另外两档的差别只在「执行中就有那个壳」，不在收尾后。
   */
  processBlockOpenWhenDone: boolean
  /**
   * 过程层折叠块：**执行中**是否就出现折叠块外观（header / 可收起）。
   *
   * 老大 2026-12-05 17:35：「只有极简模式才会出现执行中折叠块 然后可以收起
   * 其它档只有执行结束后才有折叠块」。
   *
   * 所以执行中只有极简档有 header；紧凑 / 详情执行中不出现 header（过程直接摊开，
   * 旧观感），结束后才有折叠块。
   */
  processBlockChromeWhileActive: boolean
  /** 工具 run 分组：有工具正在跑时是否折叠。 */
  runCollapseWhileActive: boolean
  /** 工具 run 分组：全部跑完之后是否折叠。 */
  runCollapseWhenDone: boolean
  /** 单个工具卡的输出区：默认是否展开。 */
  toolOutputOpen: boolean
  /** 思考块：正在思考时是否展开。 */
  thinkingOpenWhileActive: boolean
  /** 思考块：思考结束之后是否折叠。 */
  thinkingCollapseWhenDone: boolean
  /** 子 Agent 卡：正在跑时是否展开。 */
  subAgentOpenWhileActive: boolean
  /** 子 Agent 卡：跑完之后是否折叠。 */
  subAgentCollapseWhenDone: boolean
  /** 文件变更卡：默认是否展开。 */
  fileChangeOpen: boolean
}

const POLICIES: Record<ChatRenderDensity, ChatRenderDensityPolicy> = {
  // 纯文本：只看消息。过程层一律收起，执行中也不展开。
  text: {
    processBlockOpenWhenDone: false,
    processBlockChromeWhileActive: true,
    runCollapseWhileActive: true,
    runCollapseWhenDone: true,
    toolOutputOpen: false,
    thinkingOpenWhileActive: false,
    thinkingCollapseWhenDone: true,
    subAgentOpenWhileActive: false,
    subAgentCollapseWhenDone: true,
    fileChangeOpen: false
  },
  // 紧凑（默认）：与 1.0.1 线上行为等价 —— 升级后观感零变化。
  compact: {
    processBlockOpenWhenDone: false,
    processBlockChromeWhileActive: false,
    runCollapseWhileActive: false,
    runCollapseWhenDone: true,
    toolOutputOpen: false,
    thinkingOpenWhileActive: true,
    thinkingCollapseWhenDone: true,
    subAgentOpenWhileActive: true,
    subAgentCollapseWhenDone: true,
    fileChangeOpen: false
  },
  // 详情：过程层全摊开，跑完也不收。
  detail: {
    processBlockOpenWhenDone: false,
    processBlockChromeWhileActive: false,
    runCollapseWhileActive: false,
    runCollapseWhenDone: false,
    toolOutputOpen: true,
    thinkingOpenWhileActive: true,
    thinkingCollapseWhenDone: false,
    subAgentOpenWhileActive: true,
    subAgentCollapseWhenDone: false,
    fileChangeOpen: true
  }
}

export function getDensityPolicy(density: ChatRenderDensity): ChatRenderDensityPolicy {
  return POLICIES[density] ?? POLICIES[DEFAULT_CHAT_RENDER_DENSITY]
}

/**
 * 工具 run 分组是否折叠。
 *
 * `ordinaryCount === 0` 的 run 没有可折叠内容（只有 force / attention 项），
 * 本来就不出折叠条，恒返回 false —— 这个判断必须在这里，不然 text 档会把
 * 单独的报错卡也包进一个没有标题的空壳里。
 *
 * 第三参 `sealed`（T-065 / 主仓 S-315）：这一段是否已封口 —— 后面不会再有工具
 * 进来了。**不能用「当前有没有执行中的工具」判断**：连续调用时工具之间必然有
 * 一个 `activeCount === 0` 的瞬间，用它当判据会导致 `1 → 0 → 1` 跳，
 * 三个工具就开合三次。
 */
export function deriveToolRunCollapsed(
  density: ChatRenderDensity,
  ordinaryCount: number,
  sealed: boolean
): boolean {
  if (ordinaryCount <= 0) return false
  const policy = getDensityPolicy(density)
  return sealed ? policy.runCollapseWhenDone : policy.runCollapseWhileActive
}

/**
 * 过程层折叠块的**默认**开合。
 *
 * 只管默认值 —— 用户手动点过之后由组件自己的 `userToggled / userExpanded` 接管，
 * 这条纯函数不参与判定。
 *
 * - 执行中：三档都展开（过程就在眼前）。
 * - 结束后：三档一律收起成折叠块 —— 老大 2026-12-05 20:36「所有的档位都是结束后
 *   出现折叠块 收起」。极简档也不例外，它只是执行中多一个可收起的壳。
 */
export function deriveProcessBlockExpanded(
  density: ChatRenderDensity,
  isStreaming: boolean
): boolean {
  return isStreaming ? true : getDensityPolicy(density).processBlockOpenWhenDone
}

/**
 * 过程层折叠块**是否出现**（header 是否渲染、能不能收起）。
 *
 * - 执行中：只有极简档出现（折叠块可收起）；紧凑 / 详情不出现 —— 过程直接摊开，
 *   那是它们从 T-376 以来的旧观感（老大 2026-12-05 17:35 定口径）。
 * - 结束后：三档都出现 —— 收起的盒子没 header 就点不开。
 */
export function deriveProcessBlockShowsChrome(
  density: ChatRenderDensity,
  isStreaming: boolean
): boolean {
  return isStreaming ? getDensityPolicy(density).processBlockChromeWhileActive : true
}

/**
 * 过程层折叠块内容区的限高。
 *
 * `maxVh` 是封顶高度，`capWhileStreaming` 决定**执行中是否也封**。
 *
 * T-605（老大 2026-12-08 10:39）重新划分责任：
 *
 * - **极简档（text）执行中**：输出（过程 + 正文）全在那个盒子里渲染，
 *   所以闸门就在这个盒子上—— `{ maxVh: 28, capWhileStreaming: true, minPx: 150 }`。
 *   整条消息不再重复封（见 `deriveMessageCap`），否则标题会被圈进滚动容器。
 * - **紧凑 / 详情**：执行中不出 header、过程直接摊开，闸门仍在外层整条消息上；
 *   这个壳只在**结束后展开**时封 60vh。
 * - **三档执行结束后展开**：一律 60vh。这条必须按 `isStreaming` 分开判 ——
 *   28vh 是「执行流水的窥视窗」，而结束后点开是要读全文的，两者语义不同。
 *   （T-605 §六「不改极简档结束后的渲染方式」：漏掉这个分支会让极简档结束后
 *   点开折叠块只有 28vh，比改动前矮一半。）
 *
 * 为什么是 28：老大 2026-12-08 11:2x「极简的内容盒高度太高了，砍半都行…
 * 因为我们输入框上方还有空白区域加上我们输入框本身也有高度，所以现在直接被顶上去了」。
 * 原来 55%（默认窗口 ≈380），砍半 → 28%（≈190）。这一档的盒子是「执行流水的窥视窗」，
 * 不是主力阅读区 —— 要看全文就点开折叠块或切到紧凑档。
 * 最低高度同步从 240 收到 150：否则窗体一小，盒子卡在 240 下不去，
 * “砍半”在那种窗口下会失效。
 */
export function deriveProcessBlockCap(
  density: ChatRenderDensity,
  isStreaming = false
): {
  maxVh: number
  capWhileStreaming: boolean
  /** 内容盒的最低高度（px）；0 = 不设底线。 */
  minPx: number
} {
  // 比例而不是固定 px：任何 dpr 下占聊天区的份额一致；窗体缩小它跟着缩。
  //
  // 只在**执行中 + 极简档**用 28vh 这套数；执行结束后点开折叠块是要读全文的，
  // 三档一律 60vh（T-605 §六 明确「不改极简档结束后的渲染方式」）。
  if (density === 'text' && isStreaming) {
    return { maxVh: 28, capWhileStreaming: true, minPx: 150 }
  }
  return { maxVh: 60, capWhileStreaming: false, minPx: 0 }
}

/**
 * 执行态整条消息的限高（T-579 ③）。
 *
 * 老大 2026-12-06 18:16：「内部还有一行思考 多行文本 多行调用折叠 这个实际上也会超出高度的」——
 * 撑高度的不只是过程壳，还有壳外的正文。真正需要压住的是**整条 assistant 消息**：
 * 执行中把过程 + 正文 + 结束语一起塞进一个盒子，盒子内单一滚动条
 * （老大 2026-12-05 明确不要嵌套双滚动条）。
 *
 * 老大 2026-12-07 09:19（T-579 返工三条）：「高度感觉还是太高了」「内容不会往下出新内容，
 * 显示的是历史内容」「滚动滚动条能出新内容，然后折叠块的标题不见了」。
 * 这三条全落在这一个盒子上，因为执行中的唯一滚动条就在这儿（内层过程壳执行中不封）：
 *
 * 1. 60vh 收到 **40vh** —— 过程流水没必要占掉六成屏幕，执行结束就解除；
 * 2. 盒内**跟底**（`CappedMessageShell`）：不跟底就一直停在开头，看着像「卡死 / 不出新内容」；
 * 3. 折叠块 header **常驻**（`stickyHeader`）：header 原来在这个滚动容器内部，
 *    滚一下就跟着滚走，用户就「找不到标题」了。
 *
 * 40 是执行中这一档的数，只在这一个函数里；嫌高/嫌矮改这一个字面量即可。
 *
 * 执行结束就解除：结束后的正文该完整摊开，收起与否交给各档的折叠块。
 * transcript（历史无壳视图）从不封。
 */
export function deriveMessageCap(params: {
  isStreaming: boolean
  transcript?: boolean
  /**
   * 闸门已经搬到过程块内容盒里去了（T-605：极简档执行中）。
   *
   * 这时**不能**再封整条消息：一层封在盒内、一层封在盒外，就是嵌套双滚动条，
   * 而且外层会把折叠块标题一起圈进滚动容器 —— 那正是 T-604 四轮补丁的死结。
   *
   * 只在「极简档 + 执行中 + 真的有过程块」时传 true：
   * 纯文字回复没有折叠块可装，闸门无处可搬，就仍由这里封。
   */
  gateInsideProcessBlock?: boolean
}): { maxVh: number; capped: boolean } {
  if (params.transcript || !params.isStreaming) return { maxVh: 40, capped: false }
  if (params.gateInsideProcessBlock) return { maxVh: 40, capped: false }
  return { maxVh: 40, capped: true }
}

/**
 * 封顶高度的 CSS 表达式。
 *
 * 老大 2026-12-06 17:54：「我们是窗体 窗体并没有放到最大，这种情况下60vh是不是不行」。
 * `vh` 只看视口 —— 聊天区的真实可用高度还要被输入框、固定层吃掉一截，
 * 非最大化窗口下 60vh 会越过可视区，看起来就像没封住。
 *
 * 所以取两者小的那个：`--chat-viewport-h` 是聊天滚动容器的实测高度（
 * `VirtualListContent` 用 ResizeObserver 直接写在容器 style 上），
 * 变量没挂上时 fallback 回 `100vh`，表达式退化成旧行为。
 */
export function deriveCapMaxHeight(maxVh: number, minPx = 0): string {
  const base = `min(${maxVh}vh, calc(var(--chat-viewport-h, 100vh) * ${maxVh / 100}))`
  // T-605：极简档执行中的盒子要底线 —— 窗体缩小时跟着缩，但不缩到没意义的高度。
  return minPx > 0 ? `max(${minPx}px, ${base})` : base
}

/**
 * 工具 run 内容区（标题条下面那一块）的封顶。
 *
 * 分层责任（2026-12-07 收敛）：
 * - 执行中：**外层整条消息**（`deriveMessageCap`）是唯一闸门 / 唯一滚动条 —— 内层不封；
 * - 结束后：外层解除，三档都封 60vh（那时过程块本身已收成一条 header，点开才看得到）。
 *
 * 60 而不是 70：输入框占掉一块屏幕高度，70vh 把聊天窗主内容挤得太扁（老大 12-06 17:46）。
 */
export function deriveToolRunCap(
  density: ChatRenderDensity,
  isStreaming: boolean
): { maxVh: number; capped: boolean } {
  // 执行中**一律不封**（T-579 返工，2026-12-07）：外层整条消息已经是执行中唯一的滚动条，
  // 而且带跟底；内层再封就是盒里套盒 —— 极简档尤其明显（内层 60vh 比外层 40vh 还高，
  // 滚轮先被内层吃掉，于是外层永远不动，看起来还是「不出新内容」）。
  void density
  if (!isStreaming) return { maxVh: 60, capped: true }
  return { maxVh: 60, capped: false }
}

/**
 * 思考块是否折叠。
 *
 * 没有思考内容时恒 false —— 此时组件本身就 return null，这里的返回值不会被看到，
 * 但保持 false 让调用点的 `expanded` 计算保持单调。
 */
export function deriveThinkingCollapsed(
  density: ChatRenderDensity,
  isThinking: boolean,
  hasContent: boolean
): boolean {
  if (!hasContent) return false
  const policy = getDensityPolicy(density)
  return isThinking ? !policy.thinkingOpenWhileActive : policy.thinkingCollapseWhenDone
}

/**
 * 子 Agent 卡是否展开。
 *
 * 后台子 Agent（background）三档一律收起：它不是「过程层展开深度」的问题，
 * 而是这类子任务本来就不该占用户视线。
 */
export function deriveSubAgentExpanded(
  density: ChatRenderDensity,
  isActive: boolean,
  isBackground: boolean
): boolean {
  if (isBackground) return false
  const policy = getDensityPolicy(density)
  return isActive ? policy.subAgentOpenWhileActive : !policy.subAgentCollapseWhenDone
}

/**
 * 单个工具卡的输出区是否展开。
 *
 * `forceOpen`（错误 / 待审批）三档一律展开 —— 这是安全底线，档位不得藏错误。
 * 图片等可视输出与流式命令的输出也保持展开：它们不是「过程细节」，是结果本身。
 */
export function deriveToolOutputOpen(
  density: ChatRenderDensity,
  options: { forceOpen: boolean; hasVisualOutput: boolean; isLiveCommand: boolean }
): boolean {
  if (options.forceOpen || options.hasVisualOutput || options.isLiveCommand) return true
  return getDensityPolicy(density).toolOutputOpen
}

/** 文件变更卡是否折叠。错误 / 待审批（`forceOpen`）恒展开。 */
export function deriveFileChangeCollapsed(density: ChatRenderDensity, forceOpen: boolean): boolean {
  if (forceOpen) return false
  return !getDensityPolicy(density).fileChangeOpen
}

/**
 * 折叠态下必须提到折叠面板外面单独渲染的项。
 *
 * run 折叠时面板里所有卡片一起下沉，报错/待审批的卡也会跟着消失 —— 用户在
 * 「纯文本」档看不到错误弹窗，只看到一条「运行了 N 个工具」。所以折叠态下
 * `visibility === 'force'` 的项要找出来单独露在外面。
 */
export function shouldPinOutsideCollapsedRun(collapsed: boolean, visibility: string): boolean {
  return collapsed && visibility === 'force'
}

// ── S-248：第二根轴 —— 形态 ──
//
// S-225 只做了「开合深度」，纯文本档照样是一屏带边框的卡片壳，只是全收起了。
// 老大要的是**换形态**：壳整个不存在，过程降级成文本行，且点不动。

/** 过程层的存在形态。`card` = 现有卡片；`line` = 一行一条的纯文本。 */
export type ChatProcessRenderForm = 'card' | 'line'

/**
 * 这一档用哪种形态。
 *
 * **只有 `text` 换形态**：`compact` 是 1.0.1 线上等价形态、`detail` 是全摊开，
 * 两档一个像素都不许动（S-248 §7）。档位切回去形态立刻还原 —— 形态只由档位算出来，
 * 不落任何状态，所以「可逆」是天然成立的。
 */
export function deriveProcessRenderForm(density: ChatRenderDensity): ChatProcessRenderForm {
  return density === 'text' ? 'line' : 'card'
}

/**
 * 这次工具调用能不能降级成一行文本。
 *
 * 判定顺序就是优先级，每一步都对应一条不能让步的理由：
 *
 * 1. 不是 `line` 档 → 一律卡片（保持线上等价形态）；
 * 2. **交互类工具**（答题 / 审批 / 目标确认 / widget）→ 卡片：一行字点不了，功能直接没了；
 * 3. **输出即结果**（生成图 / 截图 / 命令附件）→ 卡片：结果就是那几张图，藏起来等于没做；
 * 4. **待审批** → 卡片：沙箱授权、危险操作授权不能只有一行字，这是安全底线；
 * 5. 其余 → 降级。
 *
 * 注意**错误不拦**：老大 2026-10-28 09:40 定「错误丢了就丢了，文字行显示红色就行」。
 * 所以失败的工具也是一行，只是状态字符是 `✗`、文字是红字（见 `ProcessTextLine`）。
 *
 * `keepAsCardToolNames` 由调用方传（`INTERACTIVE_TOOL_NAMES` 等），本文件不 import
 * 任何工具名常量 —— 那会把组件依赖链拉进来，纯函数就没法在 node 里跑了。
 */
export function shouldRenderToolAsLine(params: {
  density: ChatRenderDensity
  toolName: string
  /** 工具调用状态（`execution-outline` 的 `ToolExecutionItem.status`） */
  status: string
  requiresApproval: boolean
  /** 输出本身就是可视结果（图片 / widget / 截图 / 命令附件） */
  hasVisualResult: boolean
  keepAsCardToolNames: ReadonlySet<string>
}): boolean {
  if (deriveProcessRenderForm(params.density) !== 'line') return false
  if (params.keepAsCardToolNames.has(params.toolName)) return false
  if (params.hasVisualResult) return false
  if (params.requiresApproval || params.status === 'pending_approval') return false
  return true
}

