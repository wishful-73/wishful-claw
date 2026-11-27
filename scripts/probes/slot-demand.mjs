// T-471 刃 2 / M3 口径修正：已装插件**真的要**哪些座位，以及与运行时日志对账。
//
// 为什么重写这一版（旧版在 `.wishful-claw/notes/probe-slot-demand.mjs`，不入 git）：
// 旧版用 `text.includes(slot)` —— `'sidebar'` 会命中 `'sidebar.panellist'`，
// 一口气报出 32 个假缺口，老大原话「瞎猫撞死耗子」。这一版把口径收紧成三条：
//
//   1. **只认带引号的完整字面量**（`'X'` / `"X"` / `` `X` ``）—— 子串匹配不再可能；
//   2. **分两级**：`register` = 字面量出现在 `slots.<method>(…)` 调用里（真的落了座位），
//      `mention` = 只是字符串出现过（可能是注释、也可能是 destructure 出来的别名）；
//   3. **与日志对账**：`--log` 读 `[dsh-slots] 座位未实现：X` 的实测名单，
//      两边不一致就 exit 1 —— 判级只信运行时，不信静态扫描（`ledger.md` §3.2 的假账复盘）。
//
// 「已实现」名单也不许手抄：直接解析 `src/renderer/src/lib/slots/registry.ts` 的 `dsh:` 字段，
// `upstream: false` 的自造名不算已实现（T-471）。
//
// 用法：
//   node scripts/probes/slot-demand.mjs
//   node scripts/probes/slot-demand.mjs --log            # 读今天的 dev 日志
//   node scripts/probes/slot-demand.mjs --log <file>
//   node scripts/probes/slot-demand.mjs --ext-root <dir> --catalog <file>

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  if (i < 0) return fallback
  const next = argv[i + 1]
  return next === undefined || next.startsWith('--') ? true : next
}

const repoRoot = resolve(import.meta.dirname, '../..')
const registryFile = join(repoRoot, 'src/renderer/src/lib/slots/registry.ts')
const extRoot =
  argOf('--ext-root', null) ?? join(homedir(), '.wishful-claw-dev', 'extensions')
const catalog =
  argOf('--catalog', null) ??
  'D:/claw/deepseek-harness/packages/extensions/cordis-client-runner/src/client/slot-catalog.ts'

/** 我们已实现的 dsh 座位名（自造名排除）—— 从源码读，不手抄。 */
function implementedDshSlots() {
  const text = readFileSync(registryFile, 'utf8')
  const out = new Map()
  for (const block of text.matchAll(/'?([\w.]+)'?\s*:\s*\{([^}]*)\}/g)) {
    const [, ourKey, body] = block
    const dsh = body.match(/dsh:\s*'([^']+)'/)
    if (!dsh) continue
    const selfMade = /upstream:\s*false/.test(body)
    if (!selfMade) out.set(dsh[1], ourKey)
  }
  return out
}

/** 上游 slot-catalog 的 131 个 key（没这份源码就返回 null，只报插件侧）。 */
function upstreamSlots() {
  if (!existsSync(catalog)) return null
  const keys = [...readFileSync(catalog, 'utf8').matchAll(/^\s+key:\s*'([^']+)'/gm)].map((m) => m[1])
  return new Set(keys)
}

function walkJs(dir, out = [], depth = 0) {
  if (depth > 8) return out
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name === '.git' || e.name === '.dsh-market') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walkJs(p, out, depth + 1)
    else if (/\.(m?js|cjs)$/.test(e.name)) out.push(p)
  }
  return out
}

/** `slots.<method>(…)` 的调用区间：字面量落在这里面才算真注册。 */
function slotCallSpans(text) {
  const spans = []
  const re = /\bslots?\s*\.\s*(\w+)\s*\(/g
  let m
  while ((m = re.exec(text)) !== null) {
    const start = m.index + m[0].length
    let depth = 1
    let i = start
    while (i < text.length && depth > 0) {
      const ch = text[i]
      if (ch === '"' || ch === "'" || ch === '`') {
        const quote = ch
        i++
        while (i < text.length && text[i] !== quote) i += text[i] === '\\' ? 2 : 1
      } else if (ch === '(' || ch === '{' || ch === '[') depth++
      else if (ch === ')' || ch === '}' || ch === ']') depth--
      i++
    }
    spans.push({ method: m[1], start, end: i })
  }
  return spans
}

const implemented = implementedDshSlots()
const upstream = upstreamSlots()

/**
 * 只算**已启用**的插件。
 *
 * 旧版不看启用状态，把停用的 composer-plus / composer-ease 也算进需求 —— 它们根本不加载，
 * 运行时日志当然不报，于是探针和日志永远对不上账（`ledger.md` §3.2）。判据与宿主一致：
 * `<dataDir>/extensions.json` 里显式 `enabled === true` 才算启用（`extension-enablement.ts`）。
 */
function enabledPluginIds() {
  const stateFile = join(resolve(extRoot, '..'), 'extensions.json')
  if (!existsSync(stateFile)) return null
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    const ids = new Set()
    for (const [id, entry] of Object.entries(raw)) {
      if (entry && typeof entry === 'object' && entry.enabled === true) ids.add(id)
    }
    return ids
  } catch {
    return null
  }
}

const enabledIds = argOf('--all', null) === true ? null : enabledPluginIds()

const pluginDirs = readdirSync(extRoot, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
  .map((e) => e.name)
  .filter((name) => enabledIds === null || enabledIds.has(name))

/** slot -> Map(plugin -> Set(form))，form ∈ {register, mention} */
const demand = new Map()

for (const plugin of pluginDirs) {
  for (const file of walkJs(join(extRoot, plugin))) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const record = (name, form) => {
      if (!/^[a-z][\w.]*$/.test(name)) return
      if (!demand.has(name)) demand.set(name, new Map())
      const perPlugin = demand.get(name)
      if (!perPlugin.has(plugin)) perPlugin.set(plugin, new Set())
      perPlugin.get(plugin).add(form)
    }

    // (1) 精确：`slots.register({ name: 'X' })` —— 对象里的 `name` 才是座位名。
    for (const span of slotCallSpans(text)) {
      const body = text.slice(span.start, span.end)
      for (const m of body.matchAll(/\bname\s*:\s*['"`]([\w.]+)['"`]/g)) record(m[1], 'register')
    }
    // (2) 精确：`slots.inject('X', cb)` / `slots.render('X')` —— 首参即座位名。
    for (const m of text.matchAll(/\bslots?\s*\.\s*(?:inject|render|useSlot)\s*\(\s*['"`]([\w.]+)['"`]/g)) {
      record(m[1], 'register')
    }
    // (3) 提及：只在上游 / 已实现名单里找完整字面量（可能是注释或二次解构的别名）。
    for (const name of new Set([...(upstream ?? []), ...implemented.keys()])) {
      const literal = new RegExp(`['"\`]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`)
      if (literal.test(text)) record(name, 'mention')
    }
  }
}

const rows = [...demand.entries()]
  .map(([slot, perPlugin]) => {
    const registered = [...perPlugin.entries()].filter(([, forms]) => forms.has('register'))
    return {
      slot,
      ours: implemented.get(slot) ?? null,
      upstream: upstream === null ? '?' : upstream.has(slot) ? 'yes' : 'no',
      registered,
      mentionedOnly: [...perPlugin.keys()].filter((p) => !perPlugin.get(p).has('register'))
    }
  })
  .filter((r) => r.ours === null) // 只看没实现的
  .sort(
    (a, b) =>
      b.registered.length - a.registered.length ||
      a.mentionedOnly.length - b.mentionedOnly.length ||
      a.slot.localeCompare(b.slot)
  )

console.log(`已实现 dsh 座位：${implemented.size} 个（源码：${registryFile.slice(repoRoot.length + 1)}）`)
console.log(`上游 slot-catalog：${upstream === null ? '缺失（跳过上游过滤）' : `${upstream.size} 个 key`}`)
console.log(`已装插件（参与统计）：${pluginDirs.length} 个${enabledIds === null ? '（--all，未按启用状态过滤）' : '，只算显式 enabled:true 的'}（${extRoot}）`)
console.log(`\n== 没实现、但已装插件要的座位（register 优先）==`)
for (const r of rows) {
  const reg = r.registered.map(([p]) => p).join(',')
  const men = r.mentionedOnly.join(',')
  const tail = [reg && `register<-${reg}`, men && `mention<-${men}`].filter(Boolean).join('  ')
  console.log(`  ${r.slot.padEnd(32)} upstream=${r.upstream.padEnd(3)} ${tail}`)
}
if (rows.length === 0) console.log('  （没有）')

// ---- 与运行时日志对账 ----
const logArg = argOf('--log', null)
if (logArg !== null) {
  const logFile =
    typeof logArg === 'string'
      ? logArg
      : join(homedir(), '.wishful-claw-dev', 'logs', `${new Date().toISOString().slice(0, 10)}.log`)
  if (!existsSync(logFile)) {
    console.error(`\n[对账] 日志不存在：${logFile}`)
    process.exit(2)
  }
  const raw = readFileSync(logFile, 'utf8')
  // 日志是累积文件：早先那次（修复前）的 WARN 会一直留在里面，对账必须只看**最后一次启动之后**。
  // 启动标记取 `[main] WishfulClaw <版本> 启动｜`（壳侧每次冷启动必写一行）。
  const starts = [...raw.matchAll(/\[main\] WishfulClaw \S+ 启动/g)]
  const text = starts.length > 0 ? raw.slice(starts[starts.length - 1].index) : raw
  const fromLog = new Map()
  for (const m of text.matchAll(/座位未实现：([\w.]+)/g)) {
    fromLog.set(m[1], (fromLog.get(m[1]) ?? 0) + 1)
  }
  const staticRegistered = new Set(rows.filter((r) => r.registered.length > 0).map((r) => r.slot))
  const onlyLog = [...fromLog.keys()].filter((s) => !staticRegistered.has(s)).sort()
  const onlyStatic = [...staticRegistered].filter((s) => !fromLog.has(s)).sort()

  console.log(`\n== 与运行时日志对账 ==`)
  console.log(`日志实测未实现座位（去重）：${fromLog.size} 个 —— ${[...fromLog.entries()].map(([s, n]) => `${s}×${n}`).join(', ') || '（无）'}`)
  console.log(`静态解析（register 级）：${staticRegistered.size} 个`)
  console.log(`只在日志：${onlyLog.length ? onlyLog.join(', ') : '（无）'}`)
  console.log(`只在静态：${onlyStatic.length ? onlyStatic.join(', ') : '（无）'}`)
  // 方向不对称：
  // - 「只在日志」= 静态漏了 —— 解析有假阴性，必须修，否则账又是假的（exit 1）；
  // - 「只在静态」= 注册点写在条件分支里（多半是缺某个服务，回调根本没跑），
  //   那是服务面的账，不是座位的账 —— 只提示，不判失败。
  if (onlyStatic.length) {
    console.log('  ↑ 只在静态的：注册点被条件包着（缺服务 / 版本门），运行时没跑到。服务面的账见 service-demands.mjs')
  }
  if (onlyLog.length) {
    console.error('\n[对账] 静态解析漏了日志里出现的座位 —— 判级只信运行时日志，先修解析。')
    process.exit(1)
  }
  console.log('一致 ✅（日志里出现的座位，静态都解析到了）')
}
