/**
 * 后台子 agent 完成后的唤醒消息。
 *
 * 它有两个身份：一是发给模型的一轮新输入（主 run 早已 finalize，只能靠新起一轮把
 * 报告交回去），二是聊天窗里的一条记录。它**绝不能**渲染成用户气泡 —— 用户没发过
 * 这条消息。
 *
 * 所以格式在这里只定义一次，生产端（唤醒 hook）和消费端（消息渲染）共用。前缀形状
 * 与 MessageItem 的 AgentWakeNotification 解析规则绑定，改这里是唯一的入口。
 */

import type { UnifiedMessage } from '@renderer/lib/api/types'
import { matchesBackgroundWakePrefix } from '@renderer/lib/agent/context-compression-display'

/**
 * 尾部的指令句：告诉模型这一轮是「子 agent 交回报告」而不是用户新指令。
 * 不点明的话它可能当成一段普通上下文读完就停。
 */
const WAKE_TRAILER = '后台子 agent 已完成，请基于上面的报告继续处理，如有需要可向用户总结结果。'

/** 前缀里解析不出名字时的兜底。 */
const FALLBACK_AGENT_NAME = 'sub-agent'

/** 构造唤醒消息正文。`agentName` 为空时用兜底名，保证前缀始终可解析。 */
export function buildBackgroundWakeMessage(agentName: string, reportText: string): string {
  const name = agentName.trim() || FALLBACK_AGENT_NAME
  return `[Background sub-agent ${name}]:\n${reportText}\n\n${WAKE_TRAILER}`
}

/**
 * 这条消息是不是后台子 agent 唤醒消息。
 *
 * T-708：meta.messageKind 是主判据；正文前缀只作老数据兜底（字段是 T-708 才加的，
 * 之前的唤醒消息只有前缀）。前缀判定能顺带把已经存在的老消息也修对。
 */
export function isBackgroundWakeMessage(message: UnifiedMessage | null | undefined): boolean {
  if (!message) return false
  if (message.meta?.messageKind === 'background-subagent-wake') return true
  return matchesBackgroundWakePrefix(message.role, message.content)
}

/**
 * 剥掉尾部的指令句，只留给人看的部分。
 *
 * 指令是写给模型的，卡片里显示出来纯属噪音。仅当尾部确实是那一句时才剥，避免误伤
 * 报告正文（报告由子 agent 生成，理论上可能以任意文本结尾）。
 */
export function stripBackgroundWakeTrailer(text: string): string {
  const trimmed = text.trimEnd()
  if (!trimmed.endsWith(WAKE_TRAILER)) return text
  return trimmed.slice(0, -WAKE_TRAILER.length).trimEnd()
}

/**
 * 从 Worker 的通知信封里取子 agent 名。
 *
 * 信封由 SubAgentExecutor.Background.cs 的 BuildSubAgentCompletionMessage 生成，带一行
 * `  Agent: <名字>`。取不到就返回空串，由调用方决定兜底 —— Worker 换格式时不该让唤醒
 * 整个失败。
 */
export function extractWorkerReportAgentName(reportText: string): string {
  return /^[ \t]*Agent:[ \t]*(.+?)[ \t]*$/m.exec(reportText)?.[1] ?? ''
}

/**
 * 卡片标题。优先用任务描述，与右侧面板 SubAgentsPanel 的子 agent tab 标题同口径
 * （描述 → 名字）：agent 名常常只是一个没有信息量的类型名，实测出现过 "custom"，
 * 拿它当标题等于什么也没说。
 *
 * 只认第一个匹配 —— 信封排在正文之前，报告正文里若恰好也有 "Description:" 不会抢到。
 * 描述为空时回落到名字。
 */
export function resolveBackgroundWakeTitle(content: string, fallbackName: string): string {
  const description = /^[ \t]*Description:[ \t]*(.+?)[ \t]*$/m.exec(content)?.[1]
  return description?.trim() || fallbackName
}

/**
 * Worker 信封的 headline → 给人看的状态词。
 *
 * 词表与 `SubAgentExecutor.Background.cs:384-397` 的 `DescribeEndReason` 一一对应；
 * 认不出的 headline 不猜 —— 宁可直接露英文，也不编一个像模像样的中文。
 */
const ENVELOPE_OUTCOME: Record<string, { text: string; tone: EnvelopeTone }> = {
  'Background Sub-Agent Completed': { text: '已完成', tone: 'done' },
  'Background Sub-Agent Cancelled': { text: '已取消', tone: 'cancelled' },
  'Background Sub-Agent Stopped': { text: '已停止', tone: 'warn' },
  'Background Sub-Agent Failed': { text: '执行失败', tone: 'danger' }
}

/** 结局的色调，供卡片徽标选色。 */
export type EnvelopeTone = 'done' | 'cancelled' | 'warn' | 'danger'

/** 解析出来的信封：状态进标题栏，meta 与正文进卡片体。 */
interface ParsedEnvelope {
  outcome: string
  tone: EnvelopeTone
  label: string
  meta: string[]
  body: string
}

/**
 * 旧系统文案的展示层本地化。
 *
 * 2026-12-11 之前 worker 写的是 `Sub-agent was cancelled.` / `Sub-agent failed: …`，
 * 这些已经落库的消息不会回写。只认**正文首行**的这两种形状（错一个字就不动），
 * 不去正文中间扫 —— 报告正文里出现同样的句子是子 agent 自己写的。
 */
function localizeLegacyOutcomeLine(line: string): string {
  if (/^Sub-agent was cancelled\.$/.test(line)) return '子 agent 已取消。'
  const failed = /^Sub-agent failed: (.*)$/.exec(line)
  return failed ? `子 agent 执行失败：${failed[1]}` : line
}

/**
 * 把 worker 的英文信封拆成「标题栏状态 + 正文」。认不出返回 null，一个字不猜。
 *
 * ## 为什么在渲染层翻，而不是改 C#
 *
 * 那几行 `  Agent:` / `  Description:` 是解析依据（`extractWorkerReportAgentName` /
 * `resolveBackgroundWakeTitle`），同时又是喂给主模型的协议文本。改中文标签会把两边一起
 * 打断，换来的只是少一层翻译。所以信封照旧，这里只决定「怎么让人看懂」。
 *
 * ## 边界
 *
 * 只敢动信封头部（headline + 紧随的 `  Key: value` 行）。头部之后的取消摘要、工具调用
 * 清单、报告正文一律原样搬运 —— 那是子 agent 的产物，翻它等于伪造。
 */
function parseWorkerEnvelope(text: string): ParsedEnvelope | null {
  const lines = text.split('\n')
  const headline = /^\[(Background Sub-Agent [^\]\n]+)\]$/.exec(lines[0]?.trim() ?? '')
  if (!headline) return null

  const known = ENVELOPE_OUTCOME[headline[1]]
  if (!known) return null

  const fields = new Map<string, string>()
  let cursor = 1
  for (; cursor < lines.length; cursor += 1) {
    const line = lines[cursor]
    if (line.trim() === '') break
    const field = /^[ \t]*([A-Za-z][A-Za-z ]*?):[ \t]*(.*)$/.exec(line)
    // 头部一旦出现认不出的行就整体放弃：半翻半留比全英文更让人糊涂。
    if (!field) return null
    fields.set(field[1].trim().toLowerCase(), field[2].trim())
  }

  const reason = fields.get('reason') ?? ''
  // `user_cancelled（用户取消）` → 取括号里的人话；没有括号就退回原始 reason 值。
  const label = /[（(]([^）)]+)[）)]/.exec(reason)?.[1]?.trim() || reason

  const meta: string[] = []
  const agent = fields.get('agent')
  if (agent) meta.push(`子 agent：${agent}`)
  const toolCalls = fields.get('tool calls')
  if (toolCalls) meta.push(`工具调用 ${toolCalls} 次`)
  const iterations = fields.get('iterations')
  if (iterations) meta.push(`轮次 ${iterations}`)

  const bodyLines = lines.slice(cursor)
  const firstContent = bodyLines.findIndex((line) => line.trim() !== '')
  if (firstContent >= 0) {
    bodyLines[firstContent] = localizeLegacyOutcomeLine(bodyLines[firstContent].trim())
  }

  return {
    outcome: known.text,
    tone: known.tone,
    label,
    meta,
    body: bodyLines.join('\n').replace(/^\n+/, '')
  }
}

/**
 * 卡片标题栏里那个小徽标：`已取消 · 用户取消`。
 *
 * 状态属于抬头，不属于正文 —— 写进正文第一行会让人以为“这是一段结论”，
 * 而它其实只是“这一轮怎么结束的”。认不出信封返回 null（不显示徽标）。
 */
export function resolveWorkerEnvelopeStatus(
  text: string
): { text: string; tone: EnvelopeTone } | null {
  const parsed = parseWorkerEnvelope(text)
  if (!parsed) return null
  const statusText =
    parsed.label && parsed.label !== parsed.outcome
      ? `${parsed.outcome} · ${parsed.label}`
      : parsed.outcome
  return { text: statusText, tone: parsed.tone }
}

/**
 * 卡片体：元信息一行 + 原样搬运的正文（状态已移到标题栏，这里不再重复）。
 */
export function formatWorkerEnvelopeForDisplay(text: string): string {
  const parsed = parseWorkerEnvelope(text)
  if (!parsed) return text
  const meta = parsed.meta.join(' ｜ ')
  if (!meta) return parsed.body
  return parsed.body ? `${meta}\n\n${parsed.body}` : meta
}
