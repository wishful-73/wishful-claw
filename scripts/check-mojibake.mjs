/*
 * 编码乱码扫描（提交门禁，无副作用）。
 *
 * ## 为什么要有这个
 *
 * 2026-11-09 晚实测：`components/layout/MainLayout.tsx` 里 18 处中文注释和两处
 * `iterLabel` 变成 GBK 乱码 —— 乱码后的 `iterLabel` 会原样显示在 Git / Draw
 * 占位页上。成因是某次编辑把 UTF-8 文件按 ANSI/GBK 读进来又写回去。
 *
 * 这个缺陷不会让任何测试变红：TS 编译通过（乱码是合法字符）、类型检查通过、
 * 探针不点那个页面就看不见。只能靠扫。
 *
 * ## 判据
 *
 * UTF-8 三字节中文被按 GBK 双字节解码时，产物集中在少数几个「残渣前导字」上。
 * 选字的标准是「正常中文技术文档里几乎不可能出现」，字表见下面 `MARK` 的说明。
 *
 * 刻意**不收**「涓」（涓涓细流）、「瑙」（玛瑙）、「晶」「朵」这类可能在正常文本里
 * 出现的字，也不收繁体「紙」「細」—— 宁可漏一点，也不要让门禁天天误报，
 * 误报的门禁等于没有门禁。
 *
 * ## 豁免
 *
 * `docs/archive/` 与 `docs/plans/` 下是历史文档，里面**就是**在描述这些乱码（举例子），
 * 扫它们必然命中，属于自指噪声。两者都不随公开仓发布。
 *
 * ## BOM 与混合换行（T-220，2026-11-10 加）
 *
 * 同一个脚本顺带查两件「所有门禁都绿灯、只有人眼能发现」的事：
 *
 *   BOM      文件首 3 字节是 `EF BB BF`。`tsc` / `eslint` / `cargo` 一律吃下去，
 *            `git diff` 默认看不见 —— 但首行会变成 `+﻿import ...`，review 时是噪声。
 *            成因是 Windows PowerShell 5.1 的 `Set-Content -Encoding UTF8` 默认带 BOM
 *            （`README` 里那段「无 BOM 写法」就是为此写的）。
 *   MIXED    同一文件里同时有 LF 和 CRLF。单文件纯 LF 或纯 CRLF 都能接受，
 *            混着才是问题：diff 噪声、`git blame` 错行、看不出真实改动。
 *
 * 分级：`src` / `scripts` / `tests` 下 BOM 或混合换行 → exit 1；
 *       `docs` 下只警告（历史文档一堆 BOM，一次全修会让 diff 淹没真改动）。
 *
 * ## 用法
 *
 *   node scripts/check-mojibake.mjs          扫全仓（src / scripts / tests / 根配置）
 *   node scripts/check-mojibake.mjs --list   只列文件不判失败
 *
 * 退出码：0 干净 / 1 有命中（`docs` 下的字节卫生问题只警告，不计入）
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, relative, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LIST_ONLY = process.argv.includes('--list')

/**
 * GBK 乱码残渣前导字，单字即报。
 *
 * 表是**反推**出来的，不是凭手感列的（2026-11-09 实测方法）：
 *   候选 = 那次坏掉的 `MainLayout.tsx` 里的 CJK 字符
 *   减去 = 旧实现全量源码里出现过的 1986 个正常汉字
 *   剩下的按出现频次取高置信前 40 余个
 * 这样「泅」「瑙」「晶」「涓」「纸」这类可能在正常文本里出现的字被自然排除掉。
 *
 * **故意用码点写**，不在源码里出现乱码字面量 —— 否则这个扫描器自己就会扫到自己。
 */
const MARK = new RegExp(
  '[' +
    [
      '\\u9225', '\\u922B', '\\u9239', '\\u9286', '\\u950B', // 全角标点残渣（最高频）
      '\\u5F5B', '\\u5C7D', '\\u5C7E', '\\u5C83', '\\u5D85', '\\u5D86',
      '\\u5ACB', '\\u5BB8', '\\u65BA', '\\u6769', '\\u6827', '\\u6940',
      '\\u69F8', '\\u6B91', '\\u6D5C', '\\u6D63', '\\u6F70', '\\u6FB6',
      '\\u7039', '\\u704F', '\\u70B4', '\\u7365', '\\u74BA', '\\u57BD',
      '\\u591B', '\\u55D7', '\\u7B09', '\\u7D1D', '\\u7ED0',
      '\\u93B4', '\\u93B5', '\\u93B6', '\\u93B7', '\\u93B8', '\\u93BA',
      '\\u93C0', '\\u93C2', '\\u93C3', '\\u93C4', '\\u93C8', '\\u93C9',
      '\\u9352', '\\u9354', '\\u9359', '\\u935A', '\\u9365', '\\u9428'
    ].join('') +
    ']'
)

/** 只扫这些顶层目录 / 文件名 */
const SCAN_ROOTS = ['src', 'scripts', 'tests', 'docs']
const ROOT_FILES = ['package.json', 'tauri.conf.json', 'README.md']

/** 不进的目录 */
// `plans` 是公开仓唯一一类「老实引用乱码样本」的目录：`docs/plans/*` 里的
// changelog 用具体的 GBK 残渣字符做取证例子，扫它们必然命中。这类目录本身也不入库。
const SKIP_DIR = /(^|[\\/])(node_modules|dist-renderer|dist|target|release|\.git|\.wishful-claw|archive|plans)([\\/]|$)/

/** 当文本看的扩展名 */
const TEXT_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|json|md|rs|cs|csproj|sln|html|toml|ya?ml)$/

function* walk(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (SKIP_DIR.test(p)) continue
    if (e.isDirectory()) yield* walk(p)
    else if (TEXT_EXT.test(e.name)) yield p
  }
}

const hits = []
const bomHits = []
const mixedHits = []
let scanned = 0

/** 字节级卫生：BOM 与同文件混合换行。乱码判定走同一个文本副本，不多读一遍盘。 */
function inspect(file, rel) {
  // 不能用 readFileSync(file, 'utf8') 判 BOM —— 它会把 `EF BB BF` 解成 U+FEFF 混进正文。
  const buf = readFileSync(file)
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const text = buf.toString('utf8')

  const crlf = (text.match(/\r\n/g) || []).length
  const lfOnly = (text.match(/(?<!\r)\n/g) || []).length
  const crOnly = (text.match(/\r(?!\n)/g) || []).length
  const kinds = (crlf > 0 ? 1 : 0) + (lfOnly > 0 ? 1 : 0) + (crOnly > 0 ? 1 : 0)
  const mixedEol = kinds > 1

  if (hasBom) bomHits.push(rel)
  if (mixedEol) mixedHits.push({ rel, crlf, lfOnly, crOnly })
  if (hasBom) return // 带 BOM 的文件正文第一行会被污染，乱码判定跳过，避免噪声叠加

  const lines = []
  text.split('\n').forEach((l, i) => {
    if (MARK.test(l)) lines.push({ n: i + 1, text: l.trim().slice(0, 140) })
  })
  if (lines.length) hits.push({ file: rel, lines })
}

for (const r of SCAN_ROOTS) {
  for (const file of walk(join(ROOT, r))) {
    scanned++
    inspect(file, relative(ROOT, file).replaceAll('\\', '/'))
  }
}

for (const f of ROOT_FILES) {
  const p = join(ROOT, f)
  if (!existsSync(p)) continue
  scanned++
  inspect(p, f)
}

/**
 * 分级：源码区（src / scripts / tests）的字节卫生问题算不通过；
 * docs 只警告 —— 历史文档里 BOM 一大片，一次全修会把真改动淹掉（T-220 §六）。
 */
const blockingBom = bomHits.filter((f) => !f.startsWith('docs/'))
const blockingMixed = mixedHits.filter((h) => !h.rel.startsWith('docs/'))

const clean = !hits.length && !blockingBom.length && !blockingMixed.length
if (clean) {
  const warnBom = bomHits.length
  const warnMixed = mixedHits.length
  const warn = warnBom + warnMixed > 0 ? `（docs 下另有 ${warnBom} 个 BOM / ${warnMixed} 个混合换行，不判失败）` : ''
  console.log(`[mojibake] 扫了 ${scanned} 个文件，没发现编码乱码、BOM 或混合换行${warn}`)
  process.exit(0)
}

if (hits.length) {
  const totalLines = hits.reduce((n, h) => n + h.lines.length, 0)
  console.error(`[mojibake] ${hits.length} 个文件 / ${totalLines} 行疑似 GBK 乱码：\n`)
  for (const h of hits) {
    console.error(`  ${h.file}`)
    for (const l of h.lines.slice(0, 5)) console.error(`    ${l.n}: ${l.text}`)
    if (h.lines.length > 5) console.error(`    …另有 ${h.lines.length - 5} 行`)
    console.error('')
  }
  console.error('修法：用 UTF-8 重读该文件，把乱码换回原意中文。')
  console.error('成因通常是编辑时按 ANSI/GBK 读写 —— PowerShell 的 `Set-Content` 默认就是 ANSI。')
  console.error('')
}

if (blockingBom.length) {
  console.error(`[bom] ${blockingBom.length} 个源码文件带 UTF-8 BOM（首 3 字节 EF BB BF）：\n`)
  for (const f of blockingBom.slice(0, 20)) console.error(`  ${f}`)
  if (blockingBom.length > 20) console.error(`  …另有 ${blockingBom.length - 20} 个`)
  console.error('')
  console.error('修法（只剥前 3 字节，内容不动）：')
  console.error("  const b = fs.readFileSync(p); if (b[0] === 0xef) fs.writeFileSync(p, b.subarray(3))")
  console.error('成因：Windows PowerShell 5.1 的 `Set-Content -Encoding UTF8` 默认写 BOM。')
  console.error('')
}

if (blockingMixed.length) {
  console.error(`[eol] ${blockingMixed.length} 个源码文件同文件混用换行：\n`)
  for (const h of blockingMixed.slice(0, 20)) {
    console.error(`  ${h.rel}  CRLF=${h.crlf} LF=${h.lfOnly} CR=${h.crOnly}`)
  }
  if (blockingMixed.length > 20) console.error(`  …另有 ${blockingMixed.length - 20} 个`)
  console.error('')
  console.error('修法：整份统一成一种（建议与同目录多数文件一致），不要逐行改。')
  console.error('')
}

const docsOnly = []
if (bomHits.length !== blockingBom.length) docsOnly.push(`${bomHits.length - blockingBom.length} 个 BOM`)
if (mixedHits.length !== blockingMixed.length) docsOnly.push(`${mixedHits.length - blockingMixed.length} 个混合换行`)
if (docsOnly.length) console.error(`ℹ️ docs 下另有 ${docsOnly.join(' / ')}，只警告不判失败。`)

process.exit(LIST_ONLY ? 0 : 1)
