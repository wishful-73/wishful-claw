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
/**
 * 公共池：试跑 / 测试中现现的需求先落这里，不当场塞进当前迭代。
 * 开新迭代时从这里挑，挑中的搬进 `plans/t3-iter-<N>/requirements/`。
 */
const POOL_DIR = join(ROOT, 'docs', 'requirements')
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
/** 「还欠着」的写法很杂：同一件事有人写「待真机验收」，有人写「待真机复验」「待真机两档人眼验收」
 *  「待 dev 真机验收」「等真机看窗口观感」「等一次真 --bundle 对账」。
 *  不能只列举整词 —— 词与词之间的限定语一大堆，漏一个就把一条欠账归进「认不出来」。
 *
 *  **但不能宽到只看一个「待」字**：一条已交付的单子里写「本轮无待办」就会被误归成
 *  「待验收」，而 WAITING 排在 DONE 前面 —— 做完的单就这样被重新挂回待办里。
 *  所以宽松式也要求「待/等」后面十来个字**必须落到一个交验对象**上。 */
const WAITING =
  /待真机验收|待验收|待老大|待确认|待复现|待签字|待报|待拍板|待定案|待真人|待实测|部分落地|部分兑现|待下次|待现场|待[^。；，]{0,10}?(真机|老大|现场|复验|验证|确认|对账|拍板|定案|签字|实测|验收)|等[^。；，]{0,10}?(真机|老大|现场|复验|验证|确认|对账|拍板|定案|签字|实测)/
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

/** T-582：状态行里显式写「验：agent」或「验：老大」，用来分派。
 *
 * 为什么不猜：一条「待验收」到底该谁去点，只有写单的人知道。
 * 猜错一次的代价是「我能跑的命令探针挂在老大桌上一天」（T-561 现场）。
 * 所以没写就进 `unknown`，**不静默当成人眼验收**。 */
const VERIFY_AGENT = /验\s*[：:]\s*(agent|机器|探针|自动|自己跑)/i
const VERIFY_BOSS = /验\s*[：:]\s*(老大|人眼|用户|人工)/

export function pickVerifyBy(status) {
  if (!status) return 'unknown'
  if (VERIFY_AGENT.test(status)) return 'agent'
  if (VERIFY_BOSS.test(status)) return 'boss'
  return 'unknown'
}

/** 一条需求单的索引项。 */
function parseDoc(path, iteration, iterationClosed, inPool = false) {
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
    /** T-582：这一条该谁验（agent / boss / unknown），只认状态行里显式写的。 */
    verifyBy: pickVerifyBy(status),
    /** 未排进任何迭代（公共池 / 独立登记） */
    inPool,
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
  if (existsSync(POOL_DIR)) {
    for (const f of readdirSync(POOL_DIR)) {
      if (!f.startsWith('T-') || !f.endsWith('.md')) continue
      // 池子里的单**永远不算归档**：池子就是「还没排进迭代」的意思。
      docs.push(parseDoc(join(POOL_DIR, f), '（公共池）', false, true))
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

/** 展示用的单号：带后缀的连后缀一起出（`T-626-1`），否则会出现两行同名不同单的 `T-626`。 */
const label = (d) => (d.suffix ? `${d.id}-${d.suffix}` : d.id)

function render(docs) {
  const byIter = new Map()
  for (const d of docs) {
    if (!byIter.has(d.iteration)) byIter.set(d.iteration, [])
    byIter.get(d.iteration).push(d)
  }

  // 「待办」看的是**单据自己是否还欠着**，不是它所在迭代收没收口。
  // 早期版本按「未收口迭代」筛，结果 t3-iter-11 一收口，它里没做完的 T-496、T-510
  // 就整批被归进「历史」藏了起来 —— 那正是最不能淡出视线的移交欠账。
  // 迭代收口只用来决定「状态写不清的单子该不该占视线」（见 isIterationClosed）。
  const live = docs.filter((d) => d.kind !== 'done')
  const archive = docs.filter((d) => d.kind === 'done')
  /** 公共池 = 还没排进任何迭代的单。它们不进「按迭代」表，单独一节。 */
  const pool = docs.filter((d) => d.inPool)
  const poolLive = pool.filter((d) => d.kind !== 'done')

  const count = (list, kind) => list.filter((d) => d.kind === kind).length
  /** 待办三栏**不含公共池**：池子是单独一类，否则同一条单会被数两次。 */
  const liveInIter = live.filter((d) => !d.inPool)
  /** 2026-12-04 10:02 老大定口径：**已收口迭代里的「待验收」= 已过账**，不再列清单。
   *
   * 理由（老大原话）：「这些东西已经进行迭代收尾的东西，拿出来再讲个啥」。
   * 一轮迭代收口时，它里面「已实施、待真机验收」的单是**当场就已经点过头的**，
   * 收口后又按今天的眼光逐条重验一遍，等于把去年的活拾回来重做，而且验的人也记不得当时细节。
   *
   * **但只对「待验收」例外，不对「未开工」例外**：未开工是「真没做」，无论那轮收没收口
   * 都是欠账（t3-iter-11 收口把 T-496/T-510 藏进历史的教训）。两类欠账性质不同：
   *   待验收 = 做完了、只差一句点头 → 收口即点头；
   *   未开工 = 压根没动 → 收口也得接着挂着。
   */
  const waiting = liveInIter.filter((d) => d.kind === 'waiting' && !d.archived)
  const waitingArchived = liveInIter.filter((d) => d.kind === 'waiting' && d.archived)
  /** T-582：待验收再按「谁验得了」分三档 —— agent 能跑的不上老大桌子。 */
  const verifyAgent = waiting.filter((d) => d.verifyBy === 'agent')
  const verifyBoss = waiting.filter((d) => d.verifyBy === 'boss')
  const verifyUnmarked = waiting.filter((d) => d.verifyBy === 'unknown')
  const open = liveInIter.filter((d) => d.kind === 'open')
  /** 需确认只列未收口迭代的：已收口迭代里写不清的旧单按「大体已完成」对待，
   *  否则 100+ 条历史噪声会把真正需要补状态的那几条淹了。 */
  const unknown = liveInIter.filter((d) => d.kind === 'unknown' && !d.archived)
  const unknownArchived = liveInIter.length - count(liveInIter, 'waiting') - count(liveInIter, 'open') - unknown.length
  const iterNames = [...byIter.keys()].filter((it) => it !== '（公共池）')
  const iterCount = (closed) => iterNames.filter((it) => byIter.get(it).every((d) => d.archived) === closed).length

  const out = []
  out.push('# 需求总览')
  out.push('')
  out.push('> **本文件由脚本生成，不要手改** —— 改了下一次运行就被覆盖。')
  out.push('> 重新生成：`npm run docs:index`（或 `node scripts/requirements-index.mjs`）。')
  out.push('> 真相来源永远是需求单本身，这里只把它们的状态行**算**成数字与待办。')
  out.push('')

  // ── 一、总体 ──
  out.push('## 一、总体')
  out.push('')
  out.push('| | 份数 |')
  out.push('|---|---|')
  out.push(`| **需求总数** | **${docs.length}** |`)
  out.push(`| ✅ 已结（含不做） | ${archive.length} |`)
  out.push(`| **⏳ 待验收 / 待拍板** | **${waiting.length}** |`)
  out.push(`| — 其中 🧪 agent 自己能跑 | ${verifyAgent.length} |`)
  out.push(`| — 其中 👤 要老大看 / 拍板 | ${verifyBoss.length} |`)
  out.push(`| — 其中 ❓ 没标「谁验」 | ${verifyUnmarked.length} |`)
  out.push(`| **📋 未开工（已排进迭代）** | **${open.length}** |`)
  out.push(`| **🗂 公共池（还没排进迭代）** | **${poolLive.length}** |`)
  out.push(`| ❓ 状态行写不清（仅未收口迭代） | ${unknown.length} |`)
  out.push(`| — 另有已收口迭代里的旧单 | ${unknownArchived} |`)
  out.push(`| — 另有已收口迭代里写着待验收（**收口即过账**，不列清单） | ${waitingArchived.length} |`)
  out.push('')
  const residual = unknown.length + unknownArchived
  const sum = archive.length + poolLive.length + waiting.length + open.length + residual + waitingArchived.length
  if (sum !== docs.length) {
    // 账算不平就不要静静输出一个假总数 —— 直接让生成失败，人来修。
    throw new Error(`需求计数不自洽：已结 ${archive.length} + 公共池 ${poolLive.length} + 待验收 ${waiting.length} + 未开工 ${open.length} + 待确认 ${residual} + 已收口迭代里待验收 ${waitingArchived.length} = ${sum} ≠ 总数 ${docs.length}`)
  }
  out.push(
    `迭代：共 ${iterNames.length} 个，**进行中 ${iterCount(false)}** / 已收口 ${iterCount(true)}。`
  )
  out.push('')
  out.push('> 下面只看**还没结束的那部分**。历史单不展开 —— 它们躺在各自迭代目录里。')
  out.push('')

  // ── 二、待办清单 ──
  out.push('## 二、待办清单')
  out.push('')
  out.push('> 全仓范围：不管单在哪个迭代，只要状态行还写着「未完成」就列在这里。')
  out.push('> 两个例外：① 还没排进任何迭代的**不在本节**，它们在第三节的公共池里；')
  out.push('> ② **已收口迭代里写着「待验收」的不列** —— 收口即过账（老大 12-04 10:02 定）。')
  out.push('> 「未开工」不受例外 ② 影响：真没做的就是欠账，收不收口都得接着挂。')
  out.push('')
  /** 单号 | 迭代 | 标题 | 状态 那四列，待验收与未开工共用。 */
  const pushRows = (list) => {
    out.push('| 单号 | 迭代 | 标题 | 状态 |')
    out.push('|---|---|---|---|')
    for (const d of list) {
      out.push(
        `| [${label(d)}](${d.rel}) | ${d.iteration} | ${cell(d.title)} | ${cell(d.status || '（没写状态行）', 70)} |`
      )
    }
    out.push('')
  }

  // 2.1 待验收 —— **先按「谁验得了」分开**（T-582）
  out.push(`### 2.1 ⏳ 待验收 / 待拍板（${waiting.length}）`)
  out.push('')
  out.push('> 这一栏按「谁验得了」分开：`🧪 agent` 是**我自己能跑的命令**，不该挂在老大桌上；')
  out.push('> 状态行里没写「验：agent」或「验：老大」的进「未标明」，**不静默当成人眼验收**。')
  out.push('')
  for (const [label, list] of [
    ['🧪 agent 自己跑', verifyAgent],
    ['👤 老大要看 / 拍板', verifyBoss],
    ['❓ 未标明（在状态行补一句「验：agent」或「验：老大」）', verifyUnmarked]
  ]) {
    out.push(`#### ${label}（${list.length}）`)
    out.push('')
    if (list.length === 0) {
      out.push('_无_')
      out.push('')
      continue
    }
    pushRows(list)
  }

  const sections = [
    ['📋 未开工', open],
    ['❓ 需人工确认（状态行认不出来，仅限未收口迭代）', unknown]
  ]
  sections.forEach(([label, list], i) => {
    out.push(`### 2.${i + 2} ${label}（${list.length}）`)
    out.push('')
    if (list.length === 0) {
      out.push('_无_')
      out.push('')
      return
    }
    pushRows(list)
  })

  // ── 三、公共池 ──
  out.push('## 三、公共池（还没排进迭代）')
  out.push('')
  out.push('> 试跑、测试中发现的需求先落这里，不当场塞进当前迭代。')
  out.push('> 开新迭代时从这里挑，挑中的搬进去、把「迭代」一栏写上。')
  out.push('')
  if (poolLive.length === 0) {
    out.push('_空_')
    out.push('')
  } else {
    out.push('| 单号 | 标题 | 状态 |')
    out.push('|---|---|---|')
    for (const d of poolLive) {
      out.push(`| [${label(d)}](${d.rel}) | ${cell(d.title)} | ${cell(d.status || '（没写状态行）', 70)} |`)
    }
    out.push('')
  }

  // ── 四、按迭代 ──
  out.push('## 四、按迭代')
  out.push('')
  out.push('| 迭代 | 状态 | 需求数 | 已完成 | 待验收 | 未开工 | 需确认 |')
  out.push('|---|---|---|---|---|---|---|')
  for (const iter of byIter.keys()) {
    if (iter === '（公共池）') continue
    const list = byIter.get(iter)
    const closed = list.every((d) => d.archived)
    out.push(
      `| ${iter} | ${closed ? '已收口' : '**进行中**'} | ${list.length} | ${count(list, 'done')} | ${count(list, 'waiting')} | ${count(list, 'open')} | ${count(list, 'unknown')} |`
    )
  }
  out.push('')

  // ── 五、历史（只给数，不列单） ──
  out.push('## 五、历史')
  out.push('')
  out.push(
    `已结 **${archive.length}** 份（含「不做 / 搁置」），分布在 ${iterCount(true)} 个已收口迭代里。`
  )
  out.push(
    `另有 **${unknownArchived}** 份在已收口迭代里状态行写得不带关键词 —— 它们不计入上方任何一类，` +
      `也**不当欠账看**（迭代收口时已一并结账）。`
  )
  out.push('')
  out.push('> 本文件不列历史单。追某一条时：看它的迭代目录，')
  out.push('> 或者用单号直接找 `docs/plans/*/requirements/T-<NNN>.md`。')
  out.push('')

  out.push('## 六、字段口径')
  out.push('')
  out.push('| 字段 | 从哪来 |')
  out.push('|---|---|')
  out.push('| 单号 | 需求单文件名（`T-NNN`）。带后缀的（如 `T-150-sidecar-plan`）算同一号的分册 |')
  out.push('| 标题 | 单据第一行 `# ` 之后 |')
  out.push('| 状态 | 单据前 12 行里第一条 `状态：`；没找到则看「登记：」同行有没有状态标；再看标题括号 |')
  out.push('| 迭代是否收口 | 该轮 `plan.md` 前 8 行状态行 |')
  out.push('| 归类 | 先看有没有「待…」⇒ 待验收；再看 `不做/已并入/已结案` ⇒ 终态；再看 `已登记/📋/未开工` ⇒ 未开工；最后才看 `✅/已实施/已完成` ⇒ 已完成；都没命中 ⇒ 需人工确认 |')
  out.push('| 谁验 | 状态行里的 `验：agent` / `验：老大`（T-582）。都没写 ⇒ 未标明。不讲证据只写「待真机验收」的，一律算未标明 |')
  out.push('')
  out.push('> 归类顺序为什么这样：「✅ 已实施…待真机验收」事实上还挂着一件事，')
  out.push('> 归成「已完成」等于把这份欠账从总览里抹掉了。')
  out.push('')
  return { content: out.join('\n'), stats: { total: docs.length, archive: archive.length, waiting: waiting.length, waitingArchived: waitingArchived.length, open: open.length, pool: poolLive.length, unknown: unknown.length, unknownArchived, verifyAgent: verifyAgent.length, verifyBoss: verifyBoss.length, verifyUnmarked: verifyUnmarked.length } }
}

// ─────────────────────────── 行尾归一（T-589） ───────────────────────────
/**
 * 把文本的行尾统一压成 LF，**只用于比较**。
 *
 * 现场：本仓 `core.autocrlf=true`（Windows 工作区），入库转 LF、检出转 CRLF，
 * 而生成脚本 `writeFileSync` 写出去的一直是 LF。`--check` 原先是逐字节比，
 * 于是**干净检出上必然报「已过期」**，跟单据写没写对毫无关系 ——
 * 实测 `git hash-object` 与索引 blob 同一个 SHA、字节数都是 10035，`git status` 却报 `M`。
 *
 * 修法选的是「归一只归一比较，不归一写盘」：磁盘上仍是 LF，比较时不看行尾。
 * 不选「改 core.autocrlf」是因为老大机器上别的仓库也受影响。
 */
export function normalizeEol(text) {
  return text.replace(/\r\n/g, '\n')
}

// ─────────────────────────── 入口 ───────────────────────────
//
// 用 `import.meta.main` 守住：T-582 的回归测试要 import 上面的纯函数
// （`classify` / `pickVerifyBy`），不能被「导入即重写 REQUIREMENTS.md」坑到。
if (import.meta.main) {
  const docs = collect()
  const { content, stats } = render(docs)
  if (process.argv.includes('--check')) {
    const current = existsSync(OUT_FILE) ? readFileSync(OUT_FILE, 'utf8') : ''
    // 行尾不算内容（T-589）：CRLF/LF 的差异只说明检出方式不同，不说明总览过期。
    if (normalizeEol(current) !== normalizeEol(content)) {
      console.error('docs/REQUIREMENTS.md 已过期：请运行 npm run docs:index')
      process.exit(1)
    }
    console.log(`需求总览已是最新（${docs.length} 份需求单）`)
    process.exit(0)
  }

  writeFileSync(OUT_FILE, content, 'utf8')
  console.log(`已生成 docs/REQUIREMENTS.md —— ${docs.length} 份需求单`)
  // 这五行要与总览第一节**逐字对得上**，否则日志就会骗人（待验收曾报 76、实际只列 15）。
  console.log(`  已结 ${stats.archive} · 待验收 ${stats.waiting}（🧪 agent ${stats.verifyAgent} / 👤 老大 ${stats.verifyBoss} / ❓ 未标 ${stats.verifyUnmarked}） · 未开工 ${stats.open} · 公共池 ${stats.pool} · 需确认 ${stats.unknown}`)
  console.log(`  （另有已收口迭代里待验收 ${stats.waitingArchived} + 状态写不清 ${stats.unknownArchived}，不列清单）`)
}
