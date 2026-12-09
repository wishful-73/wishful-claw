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
import {
  CHAT_RENDER_DENSITIES,
  DEFAULT_CHAT_RENDER_DENSITY,
  deriveFileChangeCollapsed,
  deriveSubAgentExpanded,
  deriveThinkingCollapsed,
  deriveToolOutputOpen,
  deriveToolRunCollapsed,
  deriveProcessRenderForm,
  deriveProcessBlockExpanded,
  deriveProcessBlockShowsChrome,
  deriveProcessBlockCap,
  deriveMessageCap,
  deriveCapMaxHeight,
  deriveToolRunCap,
  getDensityPolicy,
  isChatRenderDensity,
  normalizeChatRenderDensity,
  shouldPinOutsideCollapsedRun,
  shouldRenderToolAsLine
} from '../../src/renderer/src/components/chat/render-density'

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

test('执行态只封纯文字回复；有过程块则不封（三档一致），transcript 从不封', () => {
  // 12-07 09:19 老大「高度感觉还是太高了」：60 → 40（这个字面量没变）。
  //
  // T-605：极简档执行中闸门揣到过程块内容盒里了，外层就不能再封 ——
  // 盒里套盒是双滚动条。
  // T-622（2026-12-09 14:12）：紧凑 / 详情执行中也不封 —— 过程直接摊在聊天窗里，
  // 聊天窗本身就是定高滚动容器。之前那层 40vh 是 T-605 搬闸门时没拆干净的遗留。
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.deepEqual(
      deriveMessageCap({ isStreaming: true, hasProcessContent: true }),
      { maxVh: 40, capped: false },
      `${density}：有过程块就不封（极简在内容盒滚，紧凑/详情在聊天窗滚）`
    )
  }
  // 纯文字回复没有折叠块可装，闸门无处可搬 —— 三档都得封，否则长回答一屏拉到天亮。
  for (const density of CHAT_RENDER_DENSITIES) {
    assert.deepEqual(
      deriveMessageCap({ isStreaming: true, hasProcessContent: false }),
      { maxVh: 40, capped: true },
      `${density}：纯文字回复仍封`
    )
  }
  assert.deepEqual(deriveMessageCap({ isStreaming: true }), { maxVh: 40, capped: true })
  assert.deepEqual(deriveMessageCap({ isStreaming: false, hasProcessContent: true }), {
    maxVh: 40,
    capped: false
  })
  assert.deepEqual(deriveMessageCap({ isStreaming: true, hasProcessContent: true, transcript: true }), {
    maxVh: 40,
    capped: false
  })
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

// ── S-248：形态轴（card / line） ──

test('只有 text 档换形态，compact / detail 一个像素不动', () => {
  assert.equal(deriveProcessRenderForm('text'), 'line')
  assert.equal(deriveProcessRenderForm('compact'), 'card')
  assert.equal(deriveProcessRenderForm('detail'), 'card')
})

test('text 档：普通工具降级成行', () => {
  for (const name of ['Read', 'Edit', 'Write', 'Bash', 'PowerShell', 'Grep', 'Glob', 'mcp__x__y']) {
    assert.equal(
      shouldRenderToolAsLine({
        density: 'text',
        toolName: name,
        status: 'completed',
        requiresApproval: false,
        hasVisualResult: false,
        keepAsCardToolNames: new Set<string>()
      }),
      true,
      name
    )
  }
})

test('compact / detail 档一律不降级', () => {
  for (const density of ['compact', 'detail'] as const) {
    assert.equal(
      shouldRenderToolAsLine({
        density,
        toolName: 'Read',
        status: 'completed',
        requiresApproval: false,
        hasVisualResult: false,
        keepAsCardToolNames: new Set<string>()
      }),
      false,
      density
    )
  }
})

test('text 档也不降级：交互类 / 输出即结果 / 待审批', () => {
  const keep = new Set(['AskUserQuestion', 'SubmitPlanReview', 'create_goal'])
  // 交互类 —— 一行字点不了
  for (const name of keep) {
    assert.equal(
      shouldRenderToolAsLine({
        density: 'text',
        toolName: name,
        status: 'completed',
        requiresApproval: false,
        hasVisualResult: false,
        keepAsCardToolNames: keep
      }),
      false,
      name
    )
  }
  // 输出即结果 —— 藏起来等于没做
  assert.equal(
    shouldRenderToolAsLine({
      density: 'text',
      toolName: 'Read',
      status: 'completed',
      requiresApproval: false,
      hasVisualResult: true,
      keepAsCardToolNames: keep
    }),
    false
  )
  // 待审批 —— 安全底线，不能只剩一行字
  assert.equal(
    shouldRenderToolAsLine({
      density: 'text',
      toolName: 'Bash',
      status: 'pending_approval',
      requiresApproval: true,
      hasVisualResult: false,
      keepAsCardToolNames: keep
    }),
    false
  )
  assert.equal(
    shouldRenderToolAsLine({
      density: 'text',
      toolName: 'Bash',
      status: 'running',
      requiresApproval: true,
      hasVisualResult: false,
      keepAsCardToolNames: keep
    }),
    false
  )
})

test('text 档错误照样降级（错误靠红字表达，不靠浮出卡片）', () => {
  assert.equal(
    shouldRenderToolAsLine({
      density: 'text',
      toolName: 'Edit',
      status: 'error',
      requiresApproval: false,
      hasVisualResult: false,
      keepAsCardToolNames: new Set<string>()
    }),
    true
  )
})

function main(): void {  for (const [name, run] of tests) {
    run()
    console.log(`PASS: ${name}`)
  }
  console.log(`Render density tests passed: ${tests.length}`)
}

main()
