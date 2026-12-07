/*
 * T-599 回归：首屏启动桥的重试必须是退避，不是固定 100ms 硬刷。
 *
 * 为什么是源码闸而不是纯函数：这段逻辑活在 `src/renderer/index.html` 的
 * `<head>` 内联 IIFE 里 —— 它要先于一切、且必须零依赖（T-513 的教训：
 * 遮罩赌不起一次网络），所以不可能抽成模块来 import。与 `tests/image-lightbox`、
 * `tests/data-dir` 同属「源码行闸」这一族。
 *
 * 钉四件事（都在单据 T-599 §五 里）：
 *   1. 间隔真的在翻倍，且封顶 `RETRY_MAX_MS` —— 退回固定 `RETRY_MS` 会让
 *      404 密度重回 ~40 条；
 *   2. 4 秒窗口 `GIVE_UP_MS` 一个字节没改 —— 改成别的值就是偷走「路由晚注册」的容错；
 *   3. 首枪仍然同步立刻发 —— 不能为了降噪把冷启动关键路径拖慢；
 *   4. 「拉不到就撤遮罩」的判定顺序不变（先判窗口，再排下一次）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 产物在 tests/startup-bridge-backoff/out/program.cjs —— 回到仓库根需要三级
const ROOT = join(__dirname, '..', '..', '..')
const HTML = join(ROOT, 'src', 'renderer', 'index.html')

const source = readFileSync(HTML, 'utf8')

let checks = 0
function check(condition: boolean, description: string): void {
  assert.ok(condition, description)
  checks++
}

/** 取某个常量声明的数值。找不到就断言失败，而不是静默返回 undefined。 */
function constOf(name: string): number {
  const m = source.match(new RegExp(`var\\s+${name}\\s*=\\s*(\\d+)`))
  check(m !== null, `index.html 里应当有 var ${name} = <数字> 的声明`)
  return Number((m as RegExpMatchArray)[1])
}

// ── 1. 常量本身 ──────────────────────────────────────────────────────────
const RETRY_MS = constOf('RETRY_MS')
const GIVE_UP_MS = constOf('GIVE_UP_MS')
const RETRY_MAX_MS = constOf('RETRY_MAX_MS')

check(RETRY_MS === 100, `首枪间隔必须仍是 100ms（实得 ${RETRY_MS}）—— 冷启动关键路径不许拖慢`)
check(GIVE_UP_MS === 4000, `GIVE_UP_MS 必须仍是 4000（实得 ${GIVE_UP_MS}）—— 4 秒窗口是 T-513 验过的观感基线`)
check(RETRY_MAX_MS >= 800, `RETRY_MAX_MS 至少要 800ms（实得 ${RETRY_MAX_MS}）—— 否则退避不够，噪音降不下来`)
check(RETRY_MAX_MS <= GIVE_UP_MS, `RETRY_MAX_MS 不能超过 GIVE_UP_MS（实得 ${RETRY_MAX_MS} vs ${GIVE_UP_MS}）—— 一次等待就能吃光整个窗口`)

// ── 2. 重试必须走退避变量，不许退回固定 RETRY_MS ─────────────────────────
check(
  /setTimeout\(pull,\s*RETRY_MS\)/.test(source) === false,
  'index.html 里不能再出现 setTimeout(pull, RETRY_MS) —— 那是固定间隔硬刷，就是本单要修的东西'
)
check(
  /setTimeout\(pull,\s*wait\)/.test(source),
  'index.html 里必须用 setTimeout(pull, wait) 排下一次 —— wait 由剩余窗口与退避值共同决定'
)

// ── 3. 退避确实在翻倍，并封顶 ────────────────────────────────────────────
check(
  /retryMs\s*=\s*retryMs\s*\*\s*2\s*>\s*RETRY_MAX_MS\s*\?\s*RETRY_MAX_MS\s*:\s*retryMs\s*\*\s*2/.test(
    source
  ),
  'retryMs 必须每轮翻倍且封顶 RETRY_MAX_MS —— 不翻倍就不是退避，不封顶会跳过整个窗口'
)

// ── 4. 顺序：先判窗口退出，再算剩余时间，最后排下一次 ────────────────────
const giveUpAt = source.indexOf('Date.now() - startedAt > GIVE_UP_MS')
const remainingAt = source.indexOf('var remaining = GIVE_UP_MS - (Date.now() - startedAt)')
const scheduleAt = source.indexOf('setTimeout(pull, wait)')

check(giveUpAt > 0, 'index.html 里应当保留「超时即放弃」的判定（Date.now() - startedAt > GIVE_UP_MS）')
check(remainingAt > giveUpAt, '「算剩余窗口」必须排在「放弃判定」之后 —— 否则已放弃还去算间隔')
check(scheduleAt > remainingAt, '「排下一次」必须排在「算剩余窗口」之后 —— 顺序反了就没有截短保护')

// ── 5. 放弃时的收尾动作不许丢 ────────────────────────────────────────────
const giveUpBlock = source.slice(giveUpAt, remainingAt)
check(/gaveUp\s*=\s*true/.test(giveUpBlock), '放弃时必须置 gaveUp = true —— 否则后续 .then 会接着排重试')
check(/forgetMemo\(\)/.test(giveUpBlock), '放弃时必须 forgetMemo() —— 否则下一轮还会按「插件装着」铺遮罩')
check(/drop\(\)/.test(giveUpBlock), '放弃时必须 drop() —— 遮罩不能靠 9 秒兜底硬撑')

// ── 6. 首枪同步发出 ──────────────────────────────────────────────────────
check(/var startedAt = Date\.now\(\)\s*\n\s*pull\(\)/.test(source), '首枪必须紧跟在 startedAt 之后同步发 —— 启动桥不许延迟到下一个 tick')

// ── 7. 4 秒内实际请求次数落在这个区间 ────────────────────────────────────
// 100 + 200 + 400 + 800 = 1500（4 枪排完），第 5 枪在 3100ms 触发，
// 第 6 枪要等 1600 但剩余仅 900 ⇒ 截短到 900 ⇒ 4000ms 那次会落在窗口边界上。
// 保守断言：既不能是原始 ~40 次，也不该缩到 2~3 次（那样慢启动就拉不到了）。
let elapsed = 0
let next = RETRY_MS
let shots = 1 // 首枪同步
while (true) {
  const remaining = GIVE_UP_MS - elapsed
  if (remaining <= 0) break
  const wait = next < remaining ? next : remaining
  elapsed += wait
  shots++
  next = next * 2 > RETRY_MAX_MS ? RETRY_MAX_MS : next * 2
  if (shots > 100) break
}
check(shots >= 5 && shots <= 10, `4 秒窗口内的请求数应落在 5~10 之间（实算 ${shots}）—— 40 是旧行为，2~3 是退避过猛`)

console.log(`startup-bridge-backoff: ${checks} 断言通过（4 秒窗口约 ${shots} 次请求）`)
