// 500 行硬线门禁（AGENTS.md §大文件拆分 第 2 条）。
//
// 为什么要有这个脚本：那条规则从 2026-10-28 就写着「超过 500 行必须拆分 —— 代码审查按此判 ❌」，
// 但判的人是我。我写壳的时候一路加功能，每次都说「下次拆」，于是 tauri/src 下攒了 22 个
// 超行文件一个标记都没有。兄弟 11-05 的原话：「不能老是认错又犯错，我需要是直接通过脚本
// 或者其它去限制，而不是你自主的行为。」这条就是那句话的落地。
//
// 判据（三层，全部来自 AGENTS.md §大文件拆分）：
//   1. 只看 **git 跟踪** 的文件。构建产物（src/tauri/dist-renderer、resources/sidecar）
//      是打包结果，没有头注释也无法拆分，让它们参与判定只会制造假 ❌。
//   2. 语言 JSON（src/renderer/src/locales/{zh,en}/*.json）按第 8 条直接跳过，
//      JSON 不支持注释，超行属正常。
//   3. 超 500 行的文件，头 40 行内必须有下列之一，否则判 ❌：
//      - `500 行豁免（...）`  —— 第 5 条，够豁免
//      - `500-line exemption` —— 第 5 条**明文认可**的英文历史写法
//      - `超标待拆分`         —— 第 7 条，够不上豁免但要登记欠账
//
// 第 5 条原文：「中英两种写法都认……只认中文会把英文标记的文件误判成『没标记』
// —— S-329 就把三个大文件（AgentLoop.cs / ToolDispatchRouter.cs / ContextCompression.cs）
// 报成了欠账，白查一轮。」这条注释就是防我第二次踩它。
//
// **刻意不核对行数是否写在标记里**（AGENTS.md 第 5 条）：豁免依据是「拆不拆得动」，
// 不是数字；写死行数等于给每轮审查派一个「数一遍对不上」的任务。
//
// 用法：
//   npm run check:file-size            人看
//   node scripts/check-file-size.mjs --json    机器读
//   node scripts/check-file-size.mjs --list    只列清单，不判成败（写文档时用）
import { readFileSync, readdirSync } from 'node:fs'
import { join, extname, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LIMIT = 500

// 头几行里找标记。40 行足够覆盖「许可证头 + 模块文档 + 标记」的常见组合。
const HEAD_LINES = 40

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', '.git', '.wishful-claw',
  '.wishful-claw', '.wishful-claw-dev', '.wishful-claw-dev', 'bin', 'obj',
  'coverage', '.vite', 'release', 'artifacts', 'dist-renderer',
])

// 参与判定的源文件类型。刻意不含 .json / .css / .md —— 它们各有自己的规则。
const EXTS = new Set(['.cs', '.ts', '.tsx', '.js', '.jsx', '.rs', '.mjs', '.cjs'])

// AGENTS.md §大文件拆分 第 8 条
const LOCALE_JSON = /^src\/renderer\/src\/locales\/(zh|en)\/.*\.json$/

function gitTracked() {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  })
  return new Set(out.split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/')))
}

// 与 `wc -l` 一致：末尾换行不算多一行。差这一行会让「刚好 500 行」的文件忽真忽假。
function countLines(text) {
  const parts = text.split(/\r?\n/)
  if (parts.length && parts[parts.length - 1] === '') parts.pop()
  return parts.length
}

function classify() {
  const tracked = gitTracked()
  const rows = []

  function walk(dir) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        walk(full)
        continue
      }
      if (!e.isFile()) continue
      if (!EXTS.has(extname(e.name).toLowerCase())) continue

      const rel = relative(ROOT, full).replace(/\\/g, '/')
      if (!tracked.has(rel)) continue // 产物 / 未入库
      if (LOCALE_JSON.test(rel)) continue // 第 8 条

      let text
      try {
        text = readFileSync(full, 'utf8')
      } catch {
        continue
      }
      const lines = countLines(text)
      if (lines <= LIMIT) continue

      const head = text.split(/\r?\n/).slice(0, HEAD_LINES).join('\n')
      // 第 5 条：中英两种写法都认（英文写法是历史遗留，不强制迁移，理由见 S-329 §4.2）。
      const exempt =
        /500\s*行豁免/.test(head) || /500[-\s]line\s+exemption/i.test(head)
      const pending = /超标待拆分/.test(head)

      rows.push({
        file: rel,
        lines,
        status: exempt ? 'exempt' : pending ? 'pending' : 'bare',
      })
    }
  }

  walk(ROOT)
  rows.sort((a, b) => b.lines - a.lines)
  return rows
}

const rows = classify()
const bare = rows.filter((r) => r.status === 'bare')
const pending = rows.filter((r) => r.status === 'pending')
const exempt = rows.filter((r) => r.status === 'exempt')

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ limit: LIMIT, total: rows.length, bare, pending, exempt }, null, 2))
  process.exit(bare.length ? 1 : 0)
}

const listOnly = process.argv.includes('--list')

console.log(`== 500 行门禁（git 跟踪源文件，阈值 ${LIMIT}）==`)
console.log(`  超行合计 ${rows.length}  豁免 ${exempt.length}  待拆分 ${pending.length}  无标记 ${bare.length}`)

if (pending.length && listOnly) {
  console.log('\n-- 已登记待拆分（不判 ❌）--')
  for (const r of pending) console.log(`  ${String(r.lines).padStart(5)}  ${r.file}`)
}

if (!bare.length) {
  console.log('\nok   没有无标记的超行文件')
  process.exit(0)
}

console.log('\n== ❌ 以下文件超 500 行且没有任何标记 ==')
for (const r of bare) console.log(`  ${String(r.lines).padStart(5)}  ${r.file}`)

console.log(`
处置二选一，写在文件头 ${HEAD_LINES} 行内：

  拆得动 —— 直接拆（C# 用 partial class，TS 用 export/import 模块化）

  够豁免 —— 四类之一，且必须写清代价的实质证据：
    // 500 行豁免（${new Date().toISOString().slice(0, 10)}，行数以实际为准）：<哪个状态/回调要跨文件搬、为什么绕不开>

  拆不动但也不是豁免 —— 登记欠账，写清拆分方向：
    // 超标待拆分（${new Date().toISOString().slice(0, 10)}，行数以实际为准）：<按什么边界拆，拆成哪几个文件>

规则原文：AGENTS.md §大文件拆分`)

if (listOnly) process.exit(0)
process.exit(1)
