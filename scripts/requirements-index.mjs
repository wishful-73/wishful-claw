/*
 * 需求总览生成器 —— 把散在各迭代目录与独立登记区的需求单汇成一张表。
 *
 * 为什么要有它：需求单已经 400+ 份，状态行是人手写的自由文本
 * （`> 状态：**✅ 已交付**` / `- **状态**：✅ 完成` / `> 状态：**🔧 已实施，待真机验收**`）。
 * 靠人维护一张「还有哪些没推进」的总表，三天就会跟事实对不上 ——
 * 而开发工作流 §五 写得很清楚：「状态行欠账是这套流程最大的敌人」。
 * 所以总览必须是**算出来的**，不是记出来的。
 *
 * 用法：
 *   node scripts/requirements-index.mjs            # 重新生成 docs/REQUIREMENTS.md
 *   node scripts/requirements-index.mjs --check    # 只比对不写盘（给 ci:checks 用）
 *
 * 判据保守：认不出来的**不猜**，一律进「需人工确认」，宁可让人看一眼，
 * 也不能把一条没做的事写成「已完成」。
 */

import { readdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const PLANS_DIR = join(ROOT, 'docs', 'plans')
const STANDALONE_DIR = join(ROOT, 'docs', 'requirements')
const OUT_FILE = join(ROOT, 'docs', 'REQUIREMENTS.md')

// ─────────────────────────── 读取与解析 ───────────────────────────

/** 读文件头若干行：状态行几乎都在标题之后，读多了只是白花时间。 */
function readHead(path, lines = 12) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return ''
  }
  return raw.split('\n').slice(0, lines).join('\n')
}

/** 去掉 markdown 粗体/链接语法，只留下给人看的字。 */
function plain(text) {
  return text
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
}

/** H1 标题。没有就用文件名。 */
function pickTitle(head, fallback) {
  const line = head.split('\n').find((l) => l.startsWith('# '))
  if (!line) return fallback
  return plain(line.slice(2))
}

/**
 * 状态行 + 一句摘要。
 *
 * 两种写法都要认：
 *   `> 状态：**✅ 已交付（2026-11-05）**。`
 *   `- **状态**：✅ 完成`
 * 找不到就返回空串 —— 「没有状态」本身就是要报出来的事实。
 */
function pickStatus(head) {
  for (const line of head.split('\n')) {
    const m = line.match(/^\s*(?:>\s*)?(?:[-*]\s*)?\**状态\**\s*[：:]\s*(.+)$/)
    if (m) return plain(m[1]).replace(/[。.]$/, '')
  }
  // 大量早期单子写成「> 登记：2026-11-09。**✅ 已交付（15:50），真机验证通过**。」
  // 状态挤在「登记」那一段里，且常带粗体 —— 只把「✅/📋/🔧 之后到句号」这一段认作状态。
  for (const line of head.split('\n')) {
    if (!/登记[：:]/.test(line)) continue
    const m = line.match(/(✅|📋|🔧|⏸|❌|🥩|🔍)\s*([^。]*)/)
    if (m) return plain(`${m[1]} ${m[2]}`).replace(/[。.]$/, '').trim()
  }
  // 标题里直接标的：「# T-150 渠道 sidecar 实施方案（已落地）」
  const title = head.split('\n').find((l) => l.startsWith('# '))
  const inTitle = title?.match(/（(已[^）]*)）/)
  if (inTitle) return plain(inTitle[1])
  // 兜底：整头里第一次出现「状态：」
  const inline = head.match(/状态[：:]\s*(.+)/)
  return inline ? plain(inline[1]).replace(/[。.]$/, '') : ''
}

/**
 * 归类。
 *
 * 顺序是有讲��的：**先判「还欠人一句」再判「做完了」**。
 * 一份写着「✅ 已实施…待真机验收」的单子，事实上还挂着一件事，
 * 归成 done 就等于把这份欠账从总览里抹掉了。
 */
const WAITING =
  /待真机验收|待验收|待老大|待确认|待复现|待签字|待报|待拍板|待定案|待真人|待机|待实测|部分落地|部分兑现/
const OPEN = /已登记|📋|⏸|规划中|未动手|未开工|未做|未实施|未排期|研究中/
/** 终态：明说「不做 / 搁置 / 关了」的，不是欠账。注意要排在 WAITING 之后 ——
 *  `🟡 部分落地（…按「不做」关闭…剩刀 1 卡住）` 这种仍挂着活，不能归完成。 */
const DROPPED = /不做|搁置|已撤销|已作废|已并入|不接管|已结案|已关闭/
const DONE =
  /✅|已交付|已完成|已修|已实施|已验收|已收口|已结清|已定案|已撤销|已作废|不做|已结案|已并入|不接管|已关闭/

export function classify(status) {
  if (!status) return 'unknown'
  if (WAITING.test(status)) return 'waiting'
  if (DROPPED.test(status)) return 'done'
  if (OPEN.test(status)) return 'open'
  if (DONE.test(status)) return 'done'
  return 'unknown'
}

/** 一条需求单的索引项。 */
function parseDoc(path, iteration, iterationClosed) {
  const head = readHead(path)
  const name = path.replace(/\\/g, '/').split('/').pop().replace(/\.md$/, '')
  const idMatch = name.match(/^(T-\d+)/)
  const status = pickStatus(head)
  return {
    name,
    id: idMatch ? idMatch[1] : name,
    /** 文件名带后缀的（`T-150-sidecar-plan`）单独标出来，别让人以为是两份单 */
    suffix: idMatch && idMatch[1] !== name ? name.slice(idMatch[1].length + 1) : '',
    iteration,
    title: pickTitle(head, name),
    status,
    kind: classify(status),
    /** 所属迭代已收口 —— 状态不明的单子不该再占用「未结」的视线 */
    archived: iterationClosed,
    closed: iterationClosed || classify(status) === 'done',
    rel: relative(join(ROOT, 'docs'), path).replace(/\\/g, '/')
  }
}

/**
 * 该迭代是否已收口 —— 读它 plan.md 头几行的状态。
 *
 * 为什么不在单据里判断：历史单据多数只记了「做了什么」而没写状态行，
 * 一份 500 份的索引不可能逐份回查；而**迭代收没收口**是那轮 plan.md 一句话的事，
 * 比单据里的自由文本可靠得多。
 */
function isIterationClosed(iter) {
  const plan = join(PLANS_DIR, iter, 'plan.md')
  if (!existsSync(plan)) return false
  const head = readHead(plan, 8)
  if (/收尾中|推进中|进行中|规划中|开轮/.test(head) && !/已收尾|已收口/.test(head)) return false
  return /已收尾|已收口/.test(head)
}

function listIterations() {
  if (!existsSync(PLANS_DIR)) return []
  return readdirSync(PLANS_DIR)
    .filter((d) => statSync(join(PLANS_DIR, d)).isDirectory())
    .sort((a, b) => {
      const na = Number(a.match(/iter-(\d+)/)?.[1] ?? 0)
      const nb = Number(b.match(/iter-(\d+)/)?.[1] ?? 0)
      return na - nb
    })
}

function collect() {
  const docs = []
  for (const iter of listIterations()) {
    const reqDir = join(PLANS_DIR, iter, 'requirements')
    if (!existsSync(reqDir)) continue
    const closed = isIterationClosed(iter)
    for (const f of readdirSync(reqDir)) {
      if (!f.startsWith('T-') || !f.endsWith('.md')) continue
      docs.push(parseDoc(join(reqDir, f), iter, closed))
    }
  }
  if (existsSync(STANDALONE_DIR)) {
    for (const f of readdirSync(STANDALONE_DIR)) {
      if (!f.startsWith('T-') || !f.endsWith('.md')) continue
      docs.push(parseDoc(join(STANDALONE_DIR, f), '（独立登记）', false))
    }
  }
  return docs
}

// ─────────────────────────── 渲染 ───────────────────────────

const KIND_LABEL = {
  waiting: '待验收 / 待拍板',
  open: '未开工',
  unknown: '需人工确认'
}

/** 表格单元格里不能有竖线，也不能太长 —— 长标题会把整张表挤成一团。 */
function cell(text, max = 60) {
  const flat = text.replace(/\|/g, '｜').replace(/\n/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function render(docs) {
  const byIter = new Map()
  for (const d of docs) {
    if (!byIter.has(d.iteration)) byIter.set(d.iteration, [])
    byIter.get(d.iteration).push(d)
  }

  // 「未结」只看**未收口迭代 + 独立登记区**：历史迭代里状态写不清的单子不能再占视线，
  // 否则 400+ 份历史单的噪声会把当前真正欠的事滝掉。
  const live = docs.filter((d) => !d.archived)
  const archive = docs.filter((d) => d.archived && d.kind !== 'done')

  const count = (list, kind) => list.filter((d) => d.kind === kind).length
  const waiting = live.filter((d) => d.kind === 'waiting')
  const open = live.filter((d) => d.kind === 'open')
  const unknown = live.filter((d) => d.kind === 'unknown')

  const out = []
  out.push('# 需求总览')
  out.push('')
  out.push('> **本文件由脚本生成，不要手改** —— 改了下一次运行就被覆盖。')
  out.push('> 重新生成：`npm run docs:index`（或 `node scripts/requirements-index.mjs`）。')
  out.push('>')
  out.push('> 真相来源永远是需求单本身，这里只是把它们的状态行**算**成一张表。')
  out.push('> 归类靠关键词匹配，认不出来的**不猜** —— 宁可让它进「需人工确认」。')
  out.push('')
  out.push(`共 **${docs.length}** 份需求单；其中**未收口迭代**里 **${live.length}** 份：`)
  out.push(`✅ 已完成 ${count(live, 'done')} ·`)
  out.push(`⏳ 待验收/待拍板 ${waiting.length} ·`)
  out.push(`📋 未开工 ${open.length} ·`)
  out.push(`❓ 需人工确认 ${unknown.length}`)
  out.push('')

  // ── 一、未结清单 ──
  out.push('## 一、未结清单（只看未收口迭代）')
  out.push('')
  out.push('> 「还有哪些没推进」看这一节就够了。已收口迭代的单据在第三节，不混在这里。')
  out.push('')
  const sections = [
    ['waiting', '⏳ 待验收 / 待拍板', waiting],
    ['open', '📋 未开工', open],
    ['unknown', '❓ 需人工确认（状态行认不出来）', unknown]
  ]
  sections.forEach(([, label, list], i) => {
    out.push(`### 1.${i + 1} ${label}（${list.length}）`)
    out.push('')
    if (list.length === 0) {
      out.push('_无_')
      out.push('')
      return
    }
    out.push('| 单号 | 迭代 | 标题 | 状态 |')
    out.push('|---|---|---|---|')
    for (const d of list) {
      out.push(
        `| [${d.id}](${d.rel}) | ${d.iteration} | ${cell(d.title)} | ${cell(d.status || '（没写状态行）', 70)} |`
      )
    }
    out.push('')
  })

  // ── 二、按迭代 ──
  out.push('## 二、按迭代')
  out.push('')
  out.push('| 迭代 | 状态 | 需求数 | 已完成 | 待验收 | 未开工 | 需确认 |')
  out.push('|---|---|---|---|---|---|---|')
  for (const iter of byIter.keys()) {
    const list = byIter.get(iter)
    const closed = list.every((d) => d.archived)
    out.push(
      `| ${iter} | ${closed ? '已收口' : '**进行中**'} | ${list.length} | ${count(list, 'done')} | ${count(list, 'waiting')} | ${count(list, 'open')} | ${count(list, 'unknown')} |`
    )
  }
  out.push('')

  // ── 三、历史残留 ──
  out.push('## 三、已收口迭代里的状态不明单')
  out.push('')
  out.push(
    `> ${archive.length} 份。这些迭代已经出包收尾，但单据里要么没写状态行、要么写得不带🔍关键词。`
  )
  out.push('> **大部分应当已完成**（随迭代一起交付） —— 列在这里是为了不让它们静默消失；')
  out.push('> 真要追某一条时再点开看正文，不要把这张表当成欠账清单。')
  out.push('')
  if (archive.length === 0) {
    out.push('_无_')
  } else {
    // 按迭代折叠：119 条平铺会把文件撑成一张谁也不想看的表。
    const byArch = new Map()
    for (const d of archive) {
      if (!byArch.has(d.iteration)) byArch.set(d.iteration, [])
      byArch.get(d.iteration).push(d)
    }
    for (const [iter, list] of byArch) {
      out.push(`<details><summary>${iter}（${list.length}）</summary>`)
      out.push('')
      out.push('| 单号 | 标题 |')
      out.push('|---|---|')
      for (const d of list) out.push(`| [${d.id}](${d.rel}) | ${cell(d.title)} |`)
      out.push('')
      out.push('</details>')
      out.push('')
    }
  }
  out.push('')

  out.push('## 四、字段口径')
  out.push('')
  out.push('| 字段 | 从哪来 |')
  out.push('|---|---|')
  out.push('| 单号 | 需求单文件名（`T-NNN`）。带后缀的（如 `T-150-sidecar-plan`）算同一号的分册 |')
  out.push('| 标题 | 单据第一行 `# ` 之后 |')
  out.push('| 状态 | 单据前 12 行里第一条 `状态：`；没找到则看「登记：」同行有没有状态标；再看标题括号 |')
  out.push('| 迭代是否收口 | 该轮 `plan.md` 前 8 行状态行 |')
  out.push('| 归类 | 先看有没有「待…」⇒ 待验收；再看 `已登记/📋/未开工` ⇒ 未开工；最后才看 `✅/已实施/已完成` ⇒ 已完成；都没命中 ⇒ 需人工确认 |')
  out.push('')
  out.push('> 归类顺序为什么这样：「✅ 已实施…待真机验收」事实上还挂着一件事，')
  out.push('> 归成「已完成」等于把这份欠账从总览里抹掉了。')
  out.push('')
  return out.join('\n')
}

// ─────────────────────────── 入口 ───────────────────────────

const docs = collect()
const content = render(docs)

if (process.argv.includes('--check')) {
  const current = existsSync(OUT_FILE) ? readFileSync(OUT_FILE, 'utf8') : ''
  if (current !== content) {
    console.error('docs/REQUIREMENTS.md 已过期：请运行 npm run docs:index')
    process.exit(1)
  }
  console.log(`需求总览已是最新（${docs.length} 份需求单）`)
  process.exit(0)
}

writeFileSync(OUT_FILE, content, 'utf8')
console.log(`已生成 docs/REQUIREMENTS.md —— ${docs.length} 份需求单`)
const k = (kind) => docs.filter((d) => d.kind === kind).length
console.log(`  已完成 ${k('done')} · 待验收/待拍板 ${k('waiting')} · 未开工 ${k('open')} · 需人工确认 ${k('unknown')}`)
