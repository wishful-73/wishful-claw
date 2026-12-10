/*
 * S-225 回归：聊天窗渲染详细度三档的派生矩阵。
 *
 * 这里只测纯函数。组件侧的「切档立即生效」靠 `use-density-override` 的条件表达式
 * （override.density !== 当前档位 ⇒ 回落到 derive()），那部分没法在 node 里跑，
 * 但矩阵本身必须钉死 —— 改一个 true 会直接改变线上观感，没有回归网太危险。
 *
 * 其中「compact 必须与 1.0.1 旧行为等价」那一组是硬约束：老用户升级后不该察觉
 * 任何变化，所以把旧公式逐条抄进来对拍。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CHAT_RENDER_DENSITIES,
  DEFAULT_CHAT_RENDER_DENSITY,
  deriveFileChangeCollapsed,
  deriveSubAgentExpanded,
  deriveThinkingCollapsed,
  deriveToolOutputOpen,
  deriveToolRunCollapsed,
  deriveProcessBlockExpanded,
  deriveProcessBlockShowsChrome,
  deriveProcessBlockCap,
  deriveCapMaxHeight,
  deriveToolRunCap,
  getDensityPolicy,
  isChatRenderDensity,
  normalizeChatRenderDensity,
  shouldPinOutsideCollapsedRun
} from '../../src/renderer/src/components/chat/render-density'
import { registerShapeAxisTests } from './shape-axis'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

test('三档顺序与默认档固定', () => {
  assert.deepEqual([...CHAT_RENDER_DENSITIES], ['text', 'compact', 'detail'])
  assert.equal(DEFAULT_CHAT_RENDER_DENSITY, 'compact')
})

test('normalizeChatRenderDensity 把来路不明的值压回 compact', () => {
  assert.equal(normalizeChatRenderDensity('text'), 'text')
  assert.equal(normalizeChatRenderDensity('compact'), 'compact')
  assert.equal(normalizeChatRenderDensity('detail'), 'detail')
  for (const bad of [undefined, null, '', 'quiet', 'verbose', 0, 3, {}, []]) {
    assert.equal(normalizeChatRenderDensity(bad), 'compact')
  }
  assert.equal(isChatRenderDensity('detail'), true)
  assert.equal(isChatRenderDensity('everything'), false)
})

test('三档矩阵逐字段快照', () => {
  assert.deepEqual(getDensityPolicy('text'), {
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
  })
  assert.deepEqual(getDensityPolicy('compact'), {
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
  })
  assert.deepEqual(getDensityPolicy('detail'), {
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
  })
})

test('工具 run：没有可折叠的 ordinary 项时恒不折叠', () => {
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(deriveToolRunCollapsed(density, 0, false), false, density)
    assert.equal(deriveToolRunCollapsed(density, 0, true), false, density)
  }
})

test('工具 run：三档 × 未封口/已封口', () => {
  // 纯文本：封不封口都收
  assert.equal(deriveToolRunCollapsed('text', 2, false), true)
  assert.equal(deriveToolRunCollapsed('text', 2, true), true)
  // 紧凑：未封口摊开、封口收起
  assert.equal(deriveToolRunCollapsed('compact', 2, false), false)
  assert.equal(deriveToolRunCollapsed('compact', 2, true), true)
  // 详情：全程摊开
  assert.equal(deriveToolRunCollapsed('detail', 2, false), false)
  assert.equal(deriveToolRunCollapsed('detail', 2, true), false)
})

test('T-065：判据必须是 sealed，不是「当前有无执行中工具」', () => {
  // 连调三个工具时，工具之间必然有一瞬 activeCount === 0，但这一段并未封口。
  // 旧判据（activeCount > 0）会在这瞬间把 compact 档折叠上，于是 1→0→1 来回跳。
  // 新判据下：只要没封口，紧凑档就保持展开 —— 全程只有一次开合。
  assert.equal(deriveToolRunCollapsed('compact', 3, false), false)
  // 封口后才收
  assert.equal(deriveToolRunCollapsed('compact', 3, true), true)
})

test('思考块：三档 × 进行中/已结束/无内容', () => {
  // 纯文本：执行中也收
  assert.equal(deriveThinkingCollapsed('text', true, true), true)
  assert.equal(deriveThinkingCollapsed('text', false, true), true)
  // 紧凑：执行中展开、结束收起
  assert.equal(deriveThinkingCollapsed('compact', true, true), false)
  assert.equal(deriveThinkingCollapsed('compact', false, true), true)
  // 详情：全程展开
  assert.equal(deriveThinkingCollapsed('detail', true, true), false)
  assert.equal(deriveThinkingCollapsed('detail', false, true), false)
  // 没有思考内容时恒不折叠（组件此时本就返回 null）
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(deriveThinkingCollapsed(density, true, false), false, density)
    assert.equal(deriveThinkingCollapsed(density, false, false), false, density)
  }
})

test('子 Agent：后台项三档一律收起', () => {
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(deriveSubAgentExpanded(density, true, true), false, density)
    assert.equal(deriveSubAgentExpanded(density, false, true), false, density)
  }
})

test('子 Agent：前台项三档 × 进行中/已结束', () => {
  assert.equal(deriveSubAgentExpanded('text', true, false), false)
  assert.equal(deriveSubAgentExpanded('text', false, false), false)
  assert.equal(deriveSubAgentExpanded('compact', true, false), true)
  assert.equal(deriveSubAgentExpanded('compact', false, false), false)
  assert.equal(deriveSubAgentExpanded('detail', true, false), true)
  assert.equal(deriveSubAgentExpanded('detail', false, false), true)
})

test('工具卡输出：错误 / 待审批三档强制展开（安全底线）', () => {
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(
      deriveToolOutputOpen(density, {
        forceOpen: true,
        hasVisualOutput: false,
        isLiveCommand: false
      }),
      true,
      density
    )
  }
})

test('工具卡输出：可视输出与流式命令三档保持展开', () => {
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(
      deriveToolOutputOpen(density, {
        forceOpen: false,
        hasVisualOutput: true,
        isLiveCommand: false
      }),
      true,
      density
    )
    assert.equal(
      deriveToolOutputOpen(density, {
        forceOpen: false,
        hasVisualOutput: false,
        isLiveCommand: true
      }),
      true,
      density
    )
  }
})

test('工具卡输出：普通输出按档位', () => {
  const plain = { forceOpen: false, hasVisualOutput: false, isLiveCommand: false }
  assert.equal(deriveToolOutputOpen('text', plain), false)
  assert.equal(deriveToolOutputOpen('compact', plain), false)
  assert.equal(deriveToolOutputOpen('detail', plain), true)
})

test('文件变更卡：错误 / 待审批恒展开，其余按档位', () => {
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(deriveFileChangeCollapsed(density, true), false, density)
  }
  assert.equal(deriveFileChangeCollapsed('text', false), true)
  assert.equal(deriveFileChangeCollapsed('compact', false), true)
  assert.equal(deriveFileChangeCollapsed('detail', false), false)
})

test('折叠态下 force 项提到面板外，ordinary 项不外提', () => {
  assert.equal(shouldPinOutsideCollapsedRun(true, 'force'), true)
  assert.equal(shouldPinOutsideCollapsedRun(true, 'ordinary'), false)
  assert.equal(shouldPinOutsideCollapsedRun(false, 'force'), false)
  assert.equal(shouldPinOutsideCollapsedRun(false, 'ordinary'), false)
})

test('compact 档：thinking / subAgent 仍与 1.0.1 旧行为等价', () => {
  // 注意：工具 run 的折叠判据已在 T-065 换掉（activeCount → sealed），
  // 不再是 1.0.1 的等价关系 —— 旧行为本身就是抖动 bug，见上方 T-065 用例。
  // thinking 与 subAgent 两条判据未动，这里继续守住。
  // 旧：thinking defaultCollapsed = !isThinking && hasContent
  for (const isThinking of [true, false]) {
    for (const hasContent of [true, false]) {
      const legacy = !isThinking && hasContent
      assert.equal(deriveThinkingCollapsed('compact', isThinking, hasContent), legacy)
    }
  }
  // 旧：子 Agent 初始展开 !isBackground，跑完自动折叠
  assert.equal(deriveSubAgentExpanded('compact', true, false), true)
  assert.equal(deriveSubAgentExpanded('compact', false, false), false)
  assert.equal(deriveSubAgentExpanded('compact', true, true), false)
  assert.equal(deriveSubAgentExpanded('compact', false, true), false)
  // 旧：文件变更卡 collapsed = !forceOpen
  assert.equal(deriveFileChangeCollapsed('compact', true), false)
  assert.equal(deriveFileChangeCollapsed('compact', false), true)
  // 旧：工具卡 open = forceOpen || isLiveCommand || hasVisualOutput
  for (const forceOpen of [true, false]) {
    for (const hasVisualOutput of [true, false]) {
      for (const isLiveCommand of [true, false]) {
        const legacy = forceOpen || isLiveCommand || hasVisualOutput
        assert.equal(
          deriveToolOutputOpen('compact', { forceOpen, hasVisualOutput, isLiveCommand }),
          legacy,
          `${forceOpen}/${hasVisualOutput}/${isLiveCommand}`
        )
      }
    }
  }
})

// ── T-579 ②：过程折叠块的默认开合与内容区限高 ──
//
// 老大 2026-12-05 12:31：「极简模式下 1.应该默认是展开 2.执行中也应该超过 50vh 就出滚动条」
// 老大 2026-12-05 20:36：「所有的档位都是结束后 出现折叠块 收起」
// ⇒ 执行中：三档过程都是展开的（极简档多一个可收起的折叠块壳）；
//   结束后：三档一律收起成折叠块（极简档不例外）。

test('过程折叠块：三档执行中都展开（极简档也不例外）', () => {
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(deriveProcessBlockExpanded(density, true), true, density)
  }
})

test('过程折叠块：结束后三档一律收起（极简档也不例外）', () => {
  // 老大 2026-12-05 20:36：「所有的档位都是结束后 出现折叠块 收起」
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(deriveProcessBlockExpanded(density, false), false, density)
  }
})

// ── T-623：一轮被压缩卡片切成多段 ──
//
// 一轮（2026-12-09 16:06 老大）：「极简模式下 我们本身会被压缩上下文渲染的组件分隔 折叠块，
//   导致会有多个折叠块，这个本身没有问题，只是分隔前的折叠块这时候能收起来最好」
// 二轮（2026-12-10 08:39 老大）：「任何档位在压缩组件上方的 都应该按已结束形态渲染」
//
// ⇒ 判据不是「第几段」，而是「这一块是否还在跑」（`isActive`）：
//   前序段在三档里都等于「已结束」——收起、出 header、不转圈、不显示「执行中」。
test('过程折叠块 T-623：前序段三档都按结束形态收起，末段展开', () => {
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(deriveProcessBlockExpanded(density, false), false, `${density} 前序段`)
    assert.equal(deriveProcessBlockExpanded(density, true), true, `${density} 末段`)
  }
})

test('过程折叠块 T-623 二轮：前序段三档都要出 header（否则收起的盒子点不开，过程直接消失）', () => {
  // 一轮就漏在这里：紧凑 / 详情执行中本来不出 header，前序段一旦收起，
  // 既没有折叠块、也没有摊开的过程 —— 老大原话「既没有折叠块，也没有还没折叠的过程」。
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(
      deriveProcessBlockShowsChrome(density, false),
      true,
      `${density} 前序段必须有 header`
    )
  }
})

test('过程折叠块 T-623 二轮：调用点用「这一块是否活跃」判开合与外观', () => {
  // 片段信息是渲染层挂在 item.fragment 上的（renderable-chat-items.ts）：
  // `before` = 压缩卡片前面那几段，`after` / 无片段 = 末段。
  // 锁住调用点：判据必须是 `isBlockActive`，不许退回「第几段 / 下标」，
  // 也不许只改开合而漏掉块级执行中状态（那正是二轮返工的两个病根）。
  const source = readFileSync(
    join(
      __dirname,
      '../../../src/renderer/src/components/chat/AssistantMessage/content-renderer.tsx'
    ),
    'utf8'
  )
  assert.match(
    source,
    /const isBlockActive = blockActive \?\? \(!!isStreaming && fragmentPosition !== 'before'\)/,
    '必须把「这一块是否活跃」单独算出来'
  )
  assert.match(
    source,
    /defaultExpanded=\{deriveProcessBlockExpanded\(renderDensity, isBlockActive\)\}/,
    'defaultExpanded 必须按块级活跃判'
  )
  assert.match(source, /isActive=\{isBlockActive\}/, '块级执行中状态必须传给 ExecutionProcessBlock')
})

test('过程折叠块 T-623 二轮：块组件的外观判据是 isActive，不是 isStreaming', () => {
  const source = readFileSync(
    join(
      __dirname,
      '../../../src/renderer/src/components/chat/AssistantMessage/execution-process-block.tsx'
    ),
    'utf8'
  )
  assert.match(source, /const active = isActive \?\? isStreaming/, '必须有块级 active')
  assert.match(source, /\{active && \(\s*<Loader2/, '转圈只认 active')
  assert.match(
    source,
    /const showHeader = !active \|\| showChromeWhileStreaming/,
    'header 判据认 active'
  )
})

// ── T-623 三轮：前序段的尾部统计 ──
//
// 三轮（2026-12-10 09:05 老大）：「缺少的是下方的 上下文已压缩，耗时 这些统计」
// ⇒ 「这一块跑完了」不只管 header 外观，还管块下面那几行：
//   ① 折叠块外面的「上下文已压缩，执行继续」提示（content-renderer）；
//   ② 时刻 + 耗时行（action-bar）。
//   两者以前认 `!isStreaming`（整轮），执行中永远不亮 —— 前序段就只剩一个空标题。
//   五轮（12-10 09:25「跟正常结束一个样」）把 token 用量条也并进块级，
//   前序段与结束态字面同一套结构。悬停动作按钮仍认整轮：执行中不出复制 / fork。
test('过程折叠块 T-623 三轮：尾部统计（提示 / 耗时）认「这一块」而不是整轮', () => {
  const renderer = readFileSync(
    join(
      __dirname,
      '../../../src/renderer/src/components/chat/AssistantMessage/content-renderer.tsx'
    ),
    'utf8'
  )
  assert.match(
    renderer,
    /hasProcessContent && !isBlockActive && renderMode !== 'transcript' && !runEndText/,
    '「上下文已压缩」提示必须按块级活跃判'
  )

  const bar = readFileSync(
    join(__dirname, '../../../src/renderer/src/components/chat/AssistantMessage/action-bar.tsx'),
    'utf8'
  )
  assert.match(bar, /const blockDone = !\(blockActive \?\? isStreaming\)/, '耗时行需要块级判据')
  assert.match(bar, /\{blockDone && timeLine && \(/, '时刻 / 耗时行必须按 blockDone 判')
  assert.match(
    bar,
    /\{blockDone && renderMode !== 'transcript' && completionSummary && \(/,
    'token 用量条也认 blockDone —— 与结束态同一套结构，否则前序段上方差一截空白'
  )
  assert.doesNotMatch(
    bar,
    /\{!isStreaming && renderMode !== 'transcript'/,
    '用量条不许退回整轮判据（那样执行中前序段不上用量条，与结束态不一致）'
  )
  assert.doesNotMatch(
    bar,
    /\{!isStreaming && timeLine/,
    '不许退回整轮判据（那样执行中前序段永远不亮耗时）'
  )
  // 悬停动作按钮仍认整轮：这一轮还在跑就不出复制 / fork。
  assert.match(bar, /\{!isStreaming &&\s*\n\s*\(plainText/, '动作按钮仍认整轮 isStreaming')
})

test('过程折叠块 T-623 三轮：调用点只有一处「这一块是否活跃」，且两处都传下去', () => {
  const source = readFileSync(
    join(__dirname, '../../../src/renderer/src/components/chat/AssistantMessage/index.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /const blockActive = !!isStreaming && fragmentPosition !== 'before'/,
    '块级活跃必须在 AssistantMessage 算一次'
  )
  assert.match(source, /blockActive=\{blockActive\}/, 'ContentRenderer 与 ActionBar 都要收到这一份')
  assert.equal(
    (source.match(/blockActive=\{blockActive\}/g) ?? []).length,
    2,
    '两处调用点（ContentRenderer / AssistantActionBar）都要传'
  )
})

test('过程折叠块外观：只有极简档执行中就出现折叠块，其余两档执行中不出现', () => {
  // 老大 2026-12-05 17:35：「只有极简模式才会出现执行中折叠块，然后可以收起，
  // 其它档只有执行结束后才有折叠块」
  assert.equal(deriveProcessBlockShowsChrome('text', true), true)
  assert.equal(deriveProcessBlockShowsChrome('compact', true), false)
  assert.equal(deriveProcessBlockShowsChrome('detail', true), false)
  // 结束后三档都得有折叠块 —— 收起的盒子没 header 就点不开
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.equal(deriveProcessBlockShowsChrome(density, false), true, density)
  }
})

test('过程折叠块限高：极简档执行中 28vh/封/150 底线，其余档只结束后封 60vh', () => {
  // T-605（2026-12-08）：极简档执行中的所有输出（过程 + 正文）都进这个盒子，
  // 所以闸门就在盒子上，且带最低高度 —— 窗体缩小时跟着缩，但不被压成一条。
  //
  // 11:2x 老大「高度太高了，砍半都行，因为我们输入框上方还有空白区域加上
  // 我们输入框本身也有高度，所以现在直接被顶上去了」：55 → 28（≈190），
  // 底线 240 → 150（否则窗体一小，盒子卡在 240 下不去，“砍半”就失效）。
  assert.deepEqual(deriveProcessBlockCap('text', true), {
    maxVh: 28,
    capWhileStreaming: true,
    minPx: 150
  })
  // 执行结束后点开折叠块是要读全文的 —— 三档一律 60vh，不能被 28vh 的
  // 「执行中窥视窗」误伤（T-605 §六：不改极简档结束后的渲染方式）。
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.deepEqual(
      deriveProcessBlockCap(density, false),
      { maxVh: 60, capWhileStreaming: false, minPx: 0 },
      `${density} 结束后`
    )
  }
  for (const density of ['compact', 'detail'] as const) {
    assert.deepEqual(deriveProcessBlockCap(density, true), { maxVh: 60, capWhileStreaming: false, minPx: 0 }, density)
  }
})

test('执行中消息层不允许再有任何盒子（T-622，老大 12-09 14:40）', () => {
  // 老大：「这个封它做什么？？？ 说白了 我们一直只是想处理极简模式 独特处理一下」。
  // 执行中的滚动只有两处：极简档的内容盒、聊天窗自己。消息这一层不允许再加网罩。
  //
  // 这条是源码级断言：那块壳（`CappedMessageShell`）与派生函数（`deriveMessageCap`）
  // 已整份删除，谁再加回来就必须同时改掉这个测试 —— 逼他先想清楚为什么。
  // 不能用 `import.meta.url`：esbuild 打成 CJS 后它是空的（T-587 踩过）。
  // 产物落在 tests/render-density/out/program.cjs，从 out 往上三层是仓库根。
  const repoRoot = join(__dirname, '..', '..', '..')
  const read = (rel: string): string => readFileSync(join(repoRoot, rel), 'utf8')

  const renderer = read('src/renderer/src/components/chat/AssistantMessage/content-renderer.tsx')
  assert.equal(
    /CappedMessageShell|deriveMessageCap/.test(renderer),
    false,
    'content-renderer 不得再引用消息层封顶壳 / 派生函数'
  )

  const density = read('src/renderer/src/components/chat/render-density.ts')
  assert.equal(
    /export function deriveMessageCap/.test(density),
    false,
    'render-density 不得再导出 deriveMessageCap'
  )
})

test('封顶高度同时受聊天区实测高度约束（窗体非最大化）', () => {
  // 老大 2026-12-06 17:54：「我们是窗体 窗体并没有放到最大，这种情况下60vh是不是不行」
  // vh 只认窗口，聊天区还要被输入框、固定层吃掉一截：非最大化时 60vh 会越过可视区。
  // 取两者小的那个；--chat-viewport-h 没挂上时退化成纯 vh。
  assert.equal(
    deriveCapMaxHeight(60),
    'min(60vh, calc(var(--chat-viewport-h, 100vh) * 0.6))'
  )
  // T-605：极简档执行中的盒子带底线 —— 窗体再小也不被压成一条。
  assert.equal(
    deriveCapMaxHeight(55, 240),
    'max(240px, min(55vh, calc(var(--chat-viewport-h, 100vh) * 0.55)))'
  )
  assert.equal(
    deriveCapMaxHeight(28, 150),
    'max(150px, min(28vh, calc(var(--chat-viewport-h, 100vh) * 0.28)))'
  )
  // 不传底线时表达式与旧版一字不差 —— 紧凑 / 详情 / 结束后的三档不受影响。
  assert.equal(deriveCapMaxHeight(60, 0), 'min(60vh, calc(var(--chat-viewport-h, 100vh) * 0.6))')
})

// ── 工具 run 内容区：谁负责封顶 ──
// 老大 2026-12-06 17:35：「紧凑模式行为不对」—— 第一版给紧凑档封了 70vh；
// 老大 2026-12-06 17:46：「极简才是最低档 执行中需要封高度 其它不封 70vh 改成 60vh」
//
// 所以责任这么分：
// - 过程外壳（ExecutionProcessBlock）：三档执行中 + 结束后都封 60vh（见 deriveProcessBlockCap）——
//   一个外壳一个滚动条，紧凑 / 详情内层就不再封，避免嵌套双滚动条。
// - 这里的内层 run 内容区：执行中只有极简档封（它那档 run 本身是折叠的，不构成嵌套）；
// 结束后三档都封 60vh。

test('工具 run 内容区：执行中一律不封（外层已封），结束后三档都封 60vh', () => {
  // 执行中再封就是盒里套盒：内层 60vh 比外层 40vh 还高，滚轮先被内层吃掉，
  // 外层永远不动 —— 2026-12-07 09:19「内容不会往下出新内容」的成因之一。
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.deepEqual(deriveToolRunCap(density, true), { maxVh: 60, capped: false }, density)
  }
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.deepEqual(deriveToolRunCap(density, false), { maxVh: 60, capped: true }, density)
  }
})

// ── S-248 形态轴（card / line）拆在 `shape-axis.ts` ──
// 本文件 2026-12-09 撞过 500 行门禁：判据表一路加，加到读不动。
// 拆的口子是「形态轴」——它只碰 deriveProcessRenderForm / shouldRenderToolAsLine 两个函数，
// 与前面那些「开合 / 限高」的判据没有共享状态。
registerShapeAxisTests(test)

function main(): void {
  for (const [name, run] of tests) {
    run()
    console.log(`PASS: ${name}`)
  }
  console.log(`Render density tests passed: ${tests.length}`)
}

main()
