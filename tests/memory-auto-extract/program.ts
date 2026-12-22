/**
 * T-706 刀 3：会话结束自动抽取的纯函数（`memory-auto-extract-prompt.ts`）与
 * 抽取结果解析（`parseMemoryExtractionJson`）。
 *
 * 钉住四件事：
 *   1. 摘录只取 user/assistant 的 text 块 —— 工具调用、思考、回执（meta.messageKind）、
 *      压缩摘要都不进摘录；
 *   2. 摘录取最近 16 条、单条截 3000 字、总量截尾；
 *   3. 提示词带 strict JSON 约定；有已有标题才放 `<existing_memory_titles>`；
 *   4. 去重：规范化后相等或（≥12 字时）互相包含算已有；过短直接丢弃；
 *      解析器容忍代码围栏与脏条目。
 */
import type { ChatMessage } from '../../src/renderer/src/stores/chat-store/types'
import {
  buildConversationExcerpt,
  buildMemoryExtractionPrompt,
  isDuplicateMemory,
  MAX_MESSAGE_CHARS,
  MAX_RECENT_MESSAGES
} from '../../src/renderer/src/lib/agent/memory-auto-extract-prompt'
import { parseMemoryExtractionJson } from '../../src/renderer/src/lib/agent/memory-json-parsers'

let passed = 0
const failures: string[] = []

function check(condition: boolean, message: string): void {
  if (condition) passed += 1
  else failures.push(message)
}

function message(partial: Partial<ChatMessage> & { role: ChatMessage['role'] }): ChatMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2, 8)}`,
    text: '',
    createdAt: Date.now(),
    ...partial
  } as ChatMessage
}

// ── 1. 摘录过滤：只留正文 ──
{
  const messages: ChatMessage[] = [
    message({ role: 'user', text: '我喜欢用 TypeScript' }),
    message({
      role: 'assistant',
      text: '好的',
      segments: [
        { type: 'thinking', iteration: 1, thinking: '内心独白不该出现' },
        { type: 'text', iteration: 1, text: '好的，记下了' },
        { type: 'tool_use', iteration: 1, toolCallId: 't1', toolName: 'Read', input: { path: 'x' } }
      ]
    }),
    message({ role: 'user', text: '后台回执', meta: { messageKind: 'background-subagent-wake' } }),
    message({
      role: 'user',
      text: '压缩摘要',
      meta: { compactSummary: { messagesSummarized: 1, recentMessagesPreserved: false } }
    }),
    message({ role: 'system', text: '系统提示不进摘录' })
  ]
  const excerpt = buildConversationExcerpt(messages)
  check(excerpt.includes('User: 我喜欢用 TypeScript'), 'keeps user text')
  check(excerpt.includes('Assistant: 好的，记下了'), 'keeps assistant text block')
  check(!excerpt.includes('内心独白不该出现'), 'drops thinking blocks')
  check(!excerpt.includes('tool_use') && !excerpt.includes('Read'), 'drops tool calls')
  check(!excerpt.includes('后台回执'), 'skips wake receipts by meta.messageKind')
  check(!excerpt.includes('压缩摘要'), 'skips compact summaries')
  check(!excerpt.includes('系统提示'), 'skips system role')
  check(excerpt.indexOf('我喜欢用 TypeScript') < excerpt.indexOf('好的，记下了'), 'keeps chronological order')
}

// ── 2. 摘录上限 ──
{
  const many: ChatMessage[] = []
  for (let i = 0; i < MAX_RECENT_MESSAGES + 5; i += 1) {
    many.push(message({ role: i % 2 === 0 ? 'user' : 'assistant', text: `消息-${i}` }))
  }
  const excerpt = buildConversationExcerpt(many)
  check(!excerpt.includes(`消息-${many.length - MAX_RECENT_MESSAGES - 1}`), 'keeps only the last N messages')
  check(excerpt.includes(`消息-${many.length - 1}`), 'keeps the newest message')
  check(excerpt.split('\n\n').length === MAX_RECENT_MESSAGES, 'excerpt has exactly N lines')

  const long = message({ role: 'user', text: 'a'.repeat(MAX_MESSAGE_CHARS + 500) })
  const clipped = buildConversationExcerpt([long])
  check(clipped.length <= MAX_MESSAGE_CHARS + 40, 'clips over-long single message')

  check(buildConversationExcerpt([]) === '', 'empty messages give empty excerpt')
}

// ── 3. 提示词 ──
{
  const prompt = buildMemoryExtractionPrompt({ excerpt: 'User: hi' })
  check(prompt.includes('"memories"'), 'prompt states the JSON shape')
  check(prompt.includes('<conversation>') && prompt.includes('User: hi'), 'prompt embeds excerpt')
  check(!prompt.includes('<existing_memory_titles>'), 'no titles section when none provided')

  const withTitles = buildMemoryExtractionPrompt({
    excerpt: 'User: hi',
    existingTitles: [' 偏好 ', '', '项目约定']
  })
  check(withTitles.includes('<existing_memory_titles>'), 'titles section appears when provided')
  check(withTitles.includes('偏好') && withTitles.includes('项目约定'), 'titles listed')
}

// ── 4. 去重 ──
{
  const existing = ['用户喜欢用typescript写项目']
  check(isDuplicateMemory('用户喜欢用typescript写项目', existing), 'exact duplicate')
  check(isDuplicateMemory('用户喜欢用typescript写项目里的工具', existing), 'containment duplicate')
  check(isDuplicateMemory('用户喜欢用typescript写项目', ['用户喜欢用typescript写项目里的工具']), 'reverse containment')
  check(!isDuplicateMemory('用户习惯用vim编辑器', existing), 'distinct fact passes')
  check(isDuplicateMemory('短', existing), 'too-short memory dropped')
  check(!isDuplicateMemory('用户习惯用vim编辑器', []), 'no existing passes normal length')
}

// ── 5. 解析 ──
{
  const parsed = parseMemoryExtractionJson(
    '```json\n{"memories":[{"title":"偏好","content":"用户喜欢 TypeScript"}]}\n```'
  )
  check(parsed.length === 1 && parsed[0].content === '用户喜欢 TypeScript', 'parses fenced JSON')
  check(parsed[0].title === '偏好', 'keeps provided title')

  const dirty = parseMemoryExtractionJson(
    JSON.stringify({ memories: [{ content: '没有标题也行' }, { title: '空内容被丢' }, null, 'x'] })
  )
  check(dirty.length === 1 && dirty[0].title === '没有标题也行', 'drops dirty entries and fills missing title')

  const empty = parseMemoryExtractionJson('{"memories":[]}')
  check(empty.length === 0, 'empty memories list')
}

if (failures.length > 0) {
  console.error('FAILED:')
  for (const failure of failures) console.error('  -', failure)
  process.exit(1)
}
console.log(`memory-auto-extract checks passed: ${passed}`)
