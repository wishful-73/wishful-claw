/**
 * 后台子 agent 唤醒消息的格式契约。
 *
 * 这些断言不是「代码现在输出什么」，而是**生产端与消费端之间的约定**：唤醒 hook 用
 * buildBackgroundWakeMessage 构造，MessageItem 的 AgentWakeNotification 用正则解析前缀。
 * 任何一侧改了形状，这里必须先炸 —— 否则表现是消息又变回用户气泡，很难往这里查。
 */

import type { UnifiedMessage } from '@renderer/lib/api/types'

let passed = 0
let failed = 0

function assert(condition: boolean, label: string): void {
  if (condition) {
    passed += 1
  } else {
    failed += 1
    console.error(`  FAIL: ${label}`)
  }
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual === expected) {
    passed += 1
  } else {
    failed += 1
    console.error(
      `  FAIL: ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`
    )
  }
}

function userMessage(content: unknown): UnifiedMessage {
  return { id: 'm1', role: 'user', content, createdAt: 0 } as UnifiedMessage
}

async function main(): Promise<void> {
  // 静态依赖链会经 context-compression 拉进 Electron IPC client，node 下没有 window。
  // 照 tests/renderable-chat-items 的做法垫一个空壳，只为让模块图能加载。
  ;(globalThis as unknown as { window: unknown }).window = {
    electron: {
      ipcRenderer: {
        invoke: async () => undefined,
        send: () => undefined,
        on: () => undefined,
        removeListener: () => undefined
      }
    }
  }

  const {
    buildBackgroundWakeMessage,
    formatWorkerEnvelopeForDisplay,
    isBackgroundWakeMessage,
    resolveBackgroundWakeTitle,
    resolveWorkerEnvelopeStatus,
    stripBackgroundWakeTrailer,
    extractWorkerReportAgentName
  } = await import('@renderer/lib/agent/sub-agents/background-wake-message')

  // ── 构造 ──
  const built = buildBackgroundWakeMessage('code-reviewer', '## Findings\nall good')
  assert(
    built.startsWith('[Background sub-agent code-reviewer]:\n'),
    '前缀在行首且以换行结束'
  )
  assert(built.includes('## Findings'), '报告正文保留')
  assert(
    built.trimEnd().endsWith('如有需要可向用户总结结果。'),
    '尾部指令仍在（模型靠它知道该继续干活）'
  )

  // 名字异常时兜底，保证前缀永远可解析 —— 解析不出名字卡片就退化成通用标题。
  assert(
    buildBackgroundWakeMessage('   ', 'x').startsWith('[Background sub-agent sub-agent]:'),
    '空白名字用兜底名'
  )
  assert(
    buildBackgroundWakeMessage('  reviewer  ', 'x').startsWith('[Background sub-agent reviewer]:'),
    '名字两端去空格'
  )

  // ── 跨模块契约：渲染端的解析正则 ──
  // 与 MessageItem.tsx 的 AgentWakeNotification 保持一致。
  const rendererPattern = /^\[Background sub-agent (.+?)\]:\n?/
  assertEqual(rendererPattern.exec(built)?.[1], 'code-reviewer', '渲染端正则解析出名字')

  // ── 识别 ──
  assert(isBackgroundWakeMessage(userMessage(built)), '构造出来的消息被识别')
  assert(isBackgroundWakeMessage(userMessage(built)), 'content 是块数组时识别')
  assert(isBackgroundWakeMessage(userMessage('[Background sub-agent x]: 无换行')), '前缀无换行也识别')
  assert(!isBackgroundWakeMessage(userMessage('帮我看看这个文件')), '普通用户消息不识别')
  assert(!isBackgroundWakeMessage(userMessage('[系统] 你好')), '其它方括号开头不识别')
  assert(!isBackgroundWakeMessage(userMessage('background sub-agent x')), '缺方括号不识别')
  assert(!isBackgroundWakeMessage(null), 'null 不识别')
  assert(!isBackgroundWakeMessage(undefined), 'undefined 不识别')
  assert(
    !isBackgroundWakeMessage({ ...userMessage(built), role: 'assistant' } as UnifiedMessage),
    'role 不是 user 不识别'
  )

  // content 是纯字符串（非块数组）时也要识别 —— 落库读回的两条路都走得到这里。
  const asString = { id: 'm2', role: 'user', content: built, createdAt: 0 } as UnifiedMessage
  assert(isBackgroundWakeMessage(asString), 'content 为字符串时也识别')

  // ── 显示用剥离 ──
  // 调用方（MessageItem）传进来的是**已去掉前缀**的 body，所以这里也按 body 测。
  const prefixLength = '[Background sub-agent code-reviewer]:\n'.length
  const wakeBody = built.slice(prefixLength)
  assert(wakeBody.startsWith('## Findings\nall good'), '剥离前缀后正文完整')
  assertEqual(stripBackgroundWakeTrailer(wakeBody), '## Findings\nall good', '剥掉尾部指令还原纯正文')
  assertEqual(stripBackgroundWakeTrailer('just text'), 'just text', '没有尾部指令时原样返回')
  assertEqual(stripBackgroundWakeTrailer(''), '', '空串返回空串')

  // 误伤保护：该句出现在中间（报告正文自己提到）时不能剥。
  const midSentence = '正文\n如有需要可向用户总结结果。\n还有后续内容'
  assertEqual(stripBackgroundWakeTrailer(midSentence), midSentence, '该句不在结尾时不剥')

  // ── Worker 信封取名字 ──
  const envelope = [
    '[Background Sub-Agent Completed]',
    '  ID: wc_bg_complete_toolu_1',
    '  Agent: code-reviewer',
    '  Description: review the diff',
    '  Tool calls: 3',
    '  Iterations: 12',
    '',
    'Report:',
    'body'
  ].join('\n')
  assertEqual(extractWorkerReportAgentName(envelope), 'code-reviewer', '从 Worker 信封取名字')
  assertEqual(
    extractWorkerReportAgentName(envelope.replace('code-reviewer', 'code reviewer')),
    'code reviewer',
    '名字含空格也完整取到'
  )
  assertEqual(extractWorkerReportAgentName('没有信封'), '', '取不到时返回空串')
  assertEqual(extractWorkerReportAgentName(''), '', '空输入返回空串')

  // 行首锚定：Description 里提到 "Agent: xxx" 不能抢走匹配。
  const tricky = ['  Description: mentions Agent: decoy', '  Agent: real-name'].join('\n')
  assertEqual(extractWorkerReportAgentName(tricky), 'real-name', '行首锚定，不被 Description 干扰')

  // T-629：取消 / 失败的回执走同一套信封（headline 换成真实结局、多一行 Reason），
  // 渲染端取名字、取描述的通路必须照旧可用 —— 否则「失败会叫醒主会话了，但卡片没标题」。
  const outcomeEnvelope = [
    '[Background Sub-Agent Cancelled]',
    '  ID: wc_bg_outcome_toolu_2',
    '  Agent: code-reviewer',
    '  Description: review the diff',
    '  Reason: user_cancelled（用户取消）',
    '  Tool calls: 3',
    '  Iterations: 12',
    '',
    '子 agent 已取消。'
  ].join('\n')
  assertEqual(
    extractWorkerReportAgentName(outcomeEnvelope),
    'code-reviewer',
    'T-629 结局信封也取得到名字'
  )
  assertEqual(
    resolveBackgroundWakeTitle(outcomeEnvelope, 'custom'),
    'review the diff',
    'T-629 结局信封也取得到描述'
  )

  // ── 卡片标题：口径与右侧面板 SubAgentsPanel 的子 agent tab 一致（任务描述优先）──
  assertEqual(resolveBackgroundWakeTitle(envelope, 'custom'), 'review the diff', '描述优先于名字')
  assertEqual(resolveBackgroundWakeTitle('没有信封', 'custom'), 'custom', '取不到描述时回落名字')
  assertEqual(
    resolveBackgroundWakeTitle(
      ['[Background Sub-Agent Completed]', '  Description:   ', '  Agent: custom'].join('\n'),
      'custom'
    ),
    'custom',
    '描述为空时回落名字'
  )
  // 报告正文里若恰好也有 "Description:"，不能抢走信封里那条。
  const decoy = [
    '[Background Sub-Agent Completed]',
    '  Description: real task',
    '',
    'Report:',
    'Description: decoy in body'
  ].join('\n')
  assertEqual(resolveBackgroundWakeTitle(decoy, 'x'), 'real task', '取信封里那条，不被正文抢')

  // ── T-631：回执卡正文是中文（老大：这种取消路径的需要显示中文）──
  // 翻的只是信封头部；头部之后的内容（取消摘要 / 报告正文）必须原样搬运。
  // 状态不再是正文首行 —— 它属于标题栏（T-631 改版）。
  const cancelledCard = formatWorkerEnvelopeForDisplay(outcomeEnvelope)
  assertEqual(
    resolveWorkerEnvelopeStatus(outcomeEnvelope)?.text,
    '已取消 · 用户取消',
    '取消回执卡的徽标是中文状态 + 人话结局'
  )
  assertEqual(
    resolveWorkerEnvelopeStatus(outcomeEnvelope)?.tone,
    'cancelled',
    '取消徽标用取消色调'
  )
  assertEqual(
    cancelledCard.split('\n')[0],
    '子 agent：code-reviewer ｜ 工具调用 3 次 ｜ 轮次 12',
    '取消回执卡首行换成元信息（状态已进标题栏）'
  )
  assert(
    !cancelledCard.includes('**已取消**'),
    '正文里不再用加粗模拟徽标'
  )
  assert(!cancelledCard.includes('[Background Sub-Agent'), '取消回执卡不再裸露英文 headline')
  assert(!cancelledCard.includes('Iterations:'), '取消回执卡不再裸露英文字段名')
  assert(
    cancelledCard.includes('子 agent 已取消。'),
    '取消摘要正文原样保留（不翻子 agent 的产物）'
  )

  // 成功路径同一套字段，也得是中文 —— 否则下次点开成功那张卡又要问“为什么这个是英文”。
  const completedCard = formatWorkerEnvelopeForDisplay(envelope)
  assertEqual(
    resolveWorkerEnvelopeStatus(envelope)?.text,
    '已完成',
    '成功回执卡的徽标是中文状态'
  )
  assertEqual(
    resolveWorkerEnvelopeStatus(envelope)?.tone,
    'done',
    '成功徽标用完成色调'
  )
  assert(completedCard.includes('Report:'), '成功卡的报告正文原样保留')
  assert(!completedCard.startsWith('**'), '正文里不再用加粗模拟徽标')

  // 剩余两个结局词也钉住，免得只改了平常见到的那两个。
  const stoppedEnvelope = [
    '[Background Sub-Agent Stopped]',
    '  Reason: max_iterations（达到轮次上限）'
  ].join('\n')
  assertEqual(
    resolveWorkerEnvelopeStatus(stoppedEnvelope)?.text,
    '已停止 · 达到轮次上限',
    '轮次上限收口成中文徽标'
  )
  assertEqual(
    resolveWorkerEnvelopeStatus(stoppedEnvelope)?.tone,
    'warn',
    '已停止徽标用告警色调'
  )
  const failedEnvelope = ['[Background Sub-Agent Failed]', '  Reason: error（执行出错）'].join('\n')
  assertEqual(
    resolveWorkerEnvelopeStatus(failedEnvelope)?.text,
    '执行失败 · 执行出错',
    '失败回执卡也是中文'
  )
  assertEqual(
    resolveWorkerEnvelopeStatus(failedEnvelope)?.tone,
    'danger',
    '失败徽标用危险色调'
  )
  // 徽标只用于抬头：正文里不能只剩下那里一个字都不剩。
  assertEqual(
    formatWorkerEnvelopeForDisplay(failedEnvelope),
    '',
    '没有正文也没有元信息时，卡片体为空（不靠状态词占位）'
  )

  // 认不出就一个字不猜：不是信封 / headline 不认识 / 头部中间夹生行。
  assertEqual(formatWorkerEnvelopeForDisplay('普通正文\n第二行'), '普通正文\n第二行', '非信封原样返回')
  assertEqual(resolveWorkerEnvelopeStatus('普通正文\n第二行'), null, '非信封不产生徽标')
  assertEqual(
    formatWorkerEnvelopeForDisplay('[Background Sub-Agent Exploded]\n  Agent: x'),
    '[Background Sub-Agent Exploded]\n  Agent: x',
    '不认识的结局原样返回'
  )
  assertEqual(
    resolveWorkerEnvelopeStatus('[Background Sub-Agent Exploded]\n  Agent: x'),
    null,
    '不认识的结局不猜徽标'
  )
  const halfBaked = ['[Background Sub-Agent Completed]', '  Agent: x', '随便一行不带冒号'].join('\n')
  assertEqual(formatWorkerEnvelopeForDisplay(halfBaked), halfBaked, '头部夹生行时整体不翻')
  assertEqual(resolveWorkerEnvelopeStatus(halfBaked), null, '头部夹生行时不出徽标')

  // 卡片标题仍然拿 Description —— 翻译不能把标题抢跑成状态词。
  assertEqual(
    resolveBackgroundWakeTitle(cancelledCard, 'custom'),
    'custom',
    '翻译后的正文里没有 Description 行，标题改由调用方传的原文解析'
  )

  // 旧系统文案（2026-12-11 之前落库的那批）也要在展示时变中文。
  const legacyCancelled = ['[Background Sub-Agent Cancelled]', '  Agent: old', '', 'Sub-agent was cancelled.'].join('\n')
  assert(
    formatWorkerEnvelopeForDisplay(legacyCancelled).includes('子 agent 已取消。'),
    '旧英文取消文案也变中文'
  )
  const legacyFailed = ['[Background Sub-Agent Failed]', '  Agent: old', '', 'Sub-agent failed: Timeout: 连不上'].join('\n')
  assert(
    formatWorkerEnvelopeForDisplay(legacyFailed).includes('子 agent 执行失败：Timeout: 连不上'),
    '旧英文失败文案也变中文，原因原样接在后面'
  )
  // 只动首行：正文中间那两句是子 agent 自己写的，不能替它改口。
  const insideBody = ['[Background Sub-Agent Completed]', '  Agent: x', '', '正文第一行', '', 'Sub-agent was cancelled.'].join('\n')
  assert(
    formatWorkerEnvelopeForDisplay(insideBody).endsWith('正文第一行\n\nSub-agent was cancelled.'),
    '正文中间的同句不动'
  )

  console.log(`background-wake-message: ${passed} assertions passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

void main()
