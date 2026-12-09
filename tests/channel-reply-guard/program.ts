// 渠道回复守卫（T-608）。
//
// 这条链要真渠道账号才能端到端跑，而守卫要钉的是「以后谁改坏了立刻红」——
// 所以三条都是静态断言：读源码 / 读常量，不起渠道、不发网络请求。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CHANNEL_REPLY_EVENT_TYPES } from '../../src/renderer/src/lib/channel/channel-reply-event-policy'

// esbuild 打成 cjs 后 `import.meta.url` 为空（其它套件同理），
// `scripts/run-tests.mjs` 一律在仓库根跑，所以用 cwd 找根。
const projectRoot = resolve(process.cwd())
const read = (...segments: string[]): string =>
  readFileSync(join(projectRoot, ...segments), 'utf8')

let assertions = 0
const check = (label: string, fn: () => void): void => {
  fn()
  assertions += 1
  console.log(`  ✓ ${label}`)
}

// ── 1. 白名单不许出现执行细节 ──
check('渠道回复事件白名单只含正文与终态', () => {
  const allowed = [...CHANNEL_REPLY_EVENT_TYPES].sort()
  assert.deepEqual(
    allowed,
    ['error', 'loop_end', 'message_end', 'text_delta'],
    `白名单被改动了：${allowed.join(', ')}`
  )
  for (const forbidden of [
    'thinking_delta',
    'tool_call_start',
    'tool_call_result',
    'text_phase',
    'request_retry',
    'context_compression_start'
  ]) {
    assert.equal(
      CHANNEL_REPLY_EVENT_TYPES.has(forbidden as never),
      false,
      `${forbidden} 不该推到渠道`
    )
  }
})

// ── 2. 出站通道不许碰派活回执 ──
check('渠道出站文件不引用 globalDispatchReply', () => {
  const source = read('src/renderer/src/hooks/use-channel-auto-reply.ts')
  assert.ok(
    source.includes('enqueueChannelReply'),
    '找不到 enqueueChannelReply —— 渠道出站链是不是改路径了？守卫断言需要跟着搬家'
  )
  assert.equal(
    /globalDispatchReply/.test(source),
    false,
    '渠道出站文件里出现了 globalDispatchReply：派活回执只能留在桌面聊天窗'
  )
})

// ── 3. 提示词里必须有精炼约束 ──
check('PromptBuilder 的 <channel_session> 块含精炼约束', () => {
  const source = read('src/runtime/WishfulClaw.Persona/PromptBuilder.cs')
  const start = source.indexOf('<channel_session>')
  const end = source.indexOf('</channel_session>')
  assert.ok(start >= 0 && end > start, '找不到 <channel_session> 提示词块')
  const block = source.slice(start, end)
  assert.ok(
    /Keep replies short by default/i.test(block),
    '<channel_session> 里少了「默认精炼」这一条 —— 渠道回复会退回小作文'
  )
  assert.ok(
    /asks for detail/i.test(block),
    '精炼约束必须保留「用户要求详细时展开」这半句，不能变成一刀切截断'
  )
})

assert.ok(assertions >= 3, `守卫断言数应 ≥ 3，实际 ${assertions}`)
console.log(`channel reply guard passed (${assertions} checks)`)
