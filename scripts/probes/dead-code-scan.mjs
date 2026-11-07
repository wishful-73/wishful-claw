// 死代码扫描 v2：从入口做**可达性分析**，不是「有没有人 import 我」的单跳判断。
//
// 用法：
//   node scripts/probes/dead-code-scan.mjs              # 全量可达性分析
//   node scripts/probes/dead-code-scan.mjs --dir src/renderer
//   node scripts/probes/dead-code-scan.mjs --verbose    # 列出每个死文件的引用者（反向）
//
// ## 为什么从 v1 重写成 v2（T-122，量具错了四次）
//
// v1 判据是「没有任何文件 import 我」。四个漏洞：
//   ① 把 `.md` 当引用来源 —— 文档里提到组件名是叙事，不是 import
//      ⇒ 29 个候选全被判活，复核器完全失效
//   ② 子串匹配 —— `ChatPage` 命中 `FreeChatPage` 41 次
//      ⇒ `ChatPage.tsx` 被误保
//   ③ 把注释当引用 —— `SessionTodoPanel.tsx:8` 注释写着
//      「ChangeReviewSheet / RunChangeReviewCard 零 importer」，
//      复核器反而因此判它们「有引用」。这是最荒谬的一次：
//      **注释在陈述它们是死代码，却被当成它们活着的证据**
//   ④ 单跳 —— A import B，A 自己是死的，B 仍算活
//      ⇒ 死代码链整条漏掉（`dynamic-context.ts` 转出口就是这种）
//
// v2 的做法：建完整 import 图 → 从真正的入口 BFS → 到不了的就是死代码。
// 注释一律剥离；模块说明符必须真的解析到该文件；跨语言引用（Rust `include_str!`、
// HTML `<script src>`）单独一遍扫，命中即算入口。
//
// 退出码：有死文件 exit 1。

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative, dirname, resolve, extname, basename } from 'node:path'

const argv = process.argv.slice(2)
const verbose = argv.includes('--verbose')
const dirFlag = argv.indexOf('--dir')
const limitDir = dirFlag >= 0 ? argv[dirFlag + 1] : null

const ROOT = process.cwd()

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'dist-renderer', 'build', 'target', 'obj', 'bin',
  '.git', '.wishful-claw', 'coverage', 'out'
])

const JS_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'])
// 非 JS 语料：只用来找「跨语言引用」，不参与 import 图
const OTHER_EXT = new Set(['.rs', '.cs', '.html', '.json', '.toml', '.yml', '.yaml'])

function walk(dir, out = []) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

/** 剥离注释。**必须用状态机**，不能用正则掩码字符串。
 *
 * 正则版（`text.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, ...)`）在 TSX 里会灾难性出错：
 * JSX 正文里的撇号（`don't`、中文引号混排）会被当成字符串起点，一路匹配到很远的
 * 下一个同类引号，**把中间的 import 语句整段吃掉**。
 * 实测后果：v2 首版报 166 个死文件 / 32428 行，连 `MainLayout` 都在里面 ——
 * `TaskBoardPage` 明明被 `MainLayout.tsx:15` import。
 */
function stripComments(text) {
  let out = ''
  let i = 0
  const n = text.length
  let state = 'code' // code | line | block | squote | dquote | template
  while (i < n) {
    const c = text[i]
    const c2 = text[i + 1]
    if (state === 'code') {
      if (c === '/' && c2 === '/') { state = 'line'; i += 2; continue }
      if (c === '/' && c2 === '*') { state = 'block'; i += 2; continue }
      if (c === "'") { state = 'squote'; out += c; i++; continue }
      if (c === '"') { state = 'dquote'; out += c; i++; continue }
      if (c === '`') { state = 'template'; out += c; i++; continue }
      out += c; i++; continue
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c }
      i++; continue
    }
    if (state === 'block') {
      if (c === '*' && c2 === '/') { state = 'code'; i += 2; continue }
      if (c === '\n') out += c
      i++; continue
    }
    if (c === '\\') { out += c + (c2 ?? ''); i += 2; continue }
    if (state === 'squote' && c === "'") { state = 'code'; out += c; i++; continue }
    if (state === 'dquote' && c === '"') { state = 'code'; out += c; i++; continue }
    if (state === 'template' && c === '`') { state = 'code'; out += c; i++; continue }
    out += c; i++; continue
  }
  return out
}

// ── 收集文件 ──
const allPaths = walk(limitDir ? join(ROOT, limitDir) : ROOT)
const jsFiles = allPaths.filter((f) => JS_EXT.has(extname(f)))
const otherFiles = allPaths.filter((f) => OTHER_EXT.has(extname(f)))

const texts = new Map()
for (const f of jsFiles) texts.set(f, readFileSync(f, 'utf8'))
const stripped = new Map()
for (const [f, t] of texts) stripped.set(f, stripComments(t))

/** 非 JS 语料只需要「去掉注释后还剩下的字符串」，HTML/JSON 各自简单处理 */
function stripOther(text, ext) {
  if (ext === '.html') return text.replace(/<!--[\s\S]*?-->/g, '')
  if (ext === '.json') return text
  if (ext === '.rs' || ext === '.cs') return stripComments(text)
  return text
}

// ── 模块解析 ──
const ALIASES = [
  ['@renderer/', join(ROOT, 'src/renderer/src')],
  ['@shared/', join(ROOT, 'src/shared')],
  ['@main/', join(ROOT, 'src/main')]
]

function resolveSpec(fromFile, spec) {
  let base
  if (spec.startsWith('.')) base = resolve(dirname(fromFile), spec)
  else {
    const hit = ALIASES.find(([prefix]) => spec.startsWith(prefix))
    if (!hit) return null // 裸包名
    base = join(hit[1], spec.slice(hit[0].length))
  }
  const tries = [
    base,
    ...[...JS_EXT].map((e) => base + e),
    ...[...JS_EXT].map((e) => join(base, 'index' + e))
  ]
  for (const t of tries) {
    if (existsSync(t) && statSync(t).isFile()) return t
  }
  return null
}

/** 只认模块说明符，不认裸标识符 —— 这样 ChatPage 撞不上 FreeChatPage */
function importsOf(file) {
  const text = stripped.get(file) || ''
  const out = new Set()
  const patterns = [
    // 中间只许出现「导入子句」的合法字符（标识符 / 空白 / 逗号 / 花括号 / 星号 / 换行），
  // 不许跨过 `;`、`{`、`(` 之类的语句边界 —— 这样既不会被超长多行 import 截断，
  // 也不会从一个 import 一路吃到几百行外的另一个 from。
  //
  // 曾用 `[\s\S]{0,400}?`：`MessageList/utils.ts:740-746` 那条多行 import 是 411 字符，
  // 超了 1% 就被整条漏掉，导致它 import 的 `locator-utils.ts` 被判成死代码。
  // 全仓同类超 400 字符的 import 有 37 处。
  /(?:^|[^.\w$])(?:import|export)\s+(?:type\s+)?[\w$*{},\s]*?\bfrom\s*['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g
  ]
  for (const re of patterns) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) {
      const r = resolveSpec(file, m[1])
      if (r && r !== file) out.add(r)
    }
  }
  return out
}

const graph = new Map()
for (const f of jsFiles) graph.set(f, importsOf(f))

// 反向图，供 verbose 用
const reverse = new Map()
for (const f of jsFiles) reverse.set(f, new Set())
for (const [f, targets] of graph) for (const t of targets) reverse.get(t)?.add(f)

// ── 入口集合 ──
//
// 这里踩过一个坑：一开始把 `index.ts` 加进按**文件名**匹配的入口表，结果
// `src/main/index.ts`（Electron 主进程真入口）和 `src/preload/index.ts` 之外的
// 一堆 barrel 文件（`components/animate-ui/index.ts` 等）全被封成根，
// 整条链上的死代码都被掩盖。
//
// 正确做法：入口按**路径**声明，不按文件名。来源只有三处真凭据 ——
//   ① `src/renderer/*.html` 里的 `<script src>`（vite 真正的入口）
//   ② electron-vite 约定的主进程 / preload 入口
//   ③ 配置、测试、脚本目录
const ROOTS_BY_PATH = [
  ['src/main/index.ts', 'Electron 主进程入口'],
  ['src/preload/index.ts', 'Electron preload 入口']
]

const roots = new Set()
const rootReasons = new Map()
const markRoot = (file, why) => {
  if (!roots.has(file)) {
    roots.add(file)
    rootReasons.set(file, why)
  }
}

// ① 从 HTML 的 <script src> 取渲染层入口
const rendererRoots = new Set()
for (const f of allPaths) {
  if (extname(f) !== '.html') continue
  const html = readFileSync(f, 'utf8')
  const re = /<script[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi
  let m
  while ((m = re.exec(html)) !== null) {
    const src = m[1]
    const candidates = [
      join(dirname(f), src),
      join(dirname(f), src.replace(/^\//, '')),
      join(ROOT, 'src/renderer', src.replace(/^\//, ''))
    ]
    for (const cand of candidates) {
      if (existsSync(cand) && statSync(cand).isFile()) {
        rendererRoots.add(cand)
        markRoot(cand, `HTML 入口 ← ${relative(ROOT, f).replace(/\\/g, '/')}`)
        break
      }
    }
  }
}

// ② 按路径声明的入口
for (const [relPath, why] of ROOTS_BY_PATH) {
  const abs = join(ROOT, relPath)
  if (existsSync(abs)) markRoot(abs, why)
}

// ③ 配置 / 测试 / 脚本
for (const f of jsFiles) {
  const rel = relative(ROOT, f).replace(/\\/g, '/')
  const name = basename(f)
  if (/\.(config|d)\.(ts|mts|cts)$/.test(name)) markRoot(f, '配置文件')
  else if (rel.startsWith('tests/')) markRoot(f, '测试入口')
  else if (rel.startsWith('scripts/')) markRoot(f, '构建脚本')
}

// 跨语言引用：Rust `include_str!` / `include_bytes!`、HTML `<script src>`、tauri.conf.json
const otherTexts = new Map()
for (const f of otherFiles) {
  otherTexts.set(f, stripOther(readFileSync(f, 'utf8'), extname(f)))
}

for (const f of jsFiles) {
  const rel = relative(ROOT, f).replace(/\\/g, '/')
  const stem = basename(f)
  for (const [other, text] of otherTexts) {
    const otherExt = extname(other)
    if (otherExt === '.json' && !text.includes(stem)) continue
    if (!text.includes(stem) && !text.includes(rel)) continue
    // 弱判据：非 JS 文件里出现这个文件名（含路径），就算被引用
    markRoot(f, `跨语言引用 ← ${relative(ROOT, other).replace(/\\/g, '/')}`)
    break
  }
}

// ── BFS 可达性 ──
const reached = new Set(roots)
const queue = [...roots]
while (queue.length > 0) {
  const cur = queue.shift()
  for (const next of graph.get(cur) || []) {
    if (!reached.has(next)) {
      reached.add(next)
      queue.push(next)
    }
  }
}

const dead = jsFiles.filter((f) => !reached.has(f))

// ── 输出 ──
const relOf = (f) => relative(ROOT, f).replace(/\\/g, '/')
const lineCount = (f) => (texts.get(f) || '').split(/\r?\n/).length

console.log(`\n死代码可达性分析`)
console.log(`  参与分析 ${jsFiles.length} 个 JS/TS 文件 · 跨语言语料 ${otherFiles.length} 个`)
console.log(`  入口/根 ${roots.size} 个 · 可达 ${reached.size} 个 · 不可达 ${dead.length} 个`)
console.log('='.repeat(96))

if (dead.length === 0) {
  console.log('\n无死代码。')
} else {
  const byDir = new Map()
  for (const f of dead) {
    const dir = dirname(relOf(f)).replace(/\\/g, '/')
    if (!byDir.has(dir)) byDir.set(dir, [])
    byDir.get(dir).push(f)
  }
  let total = 0
  for (const [dir, files] of [...byDir.entries()].sort()) {
    console.log(`\n${dir}/`)
    for (const f of files.sort((a, b) => lineCount(b) - lineCount(a))) {
      const n = lineCount(f)
      total += n
      console.log(`  ${String(n).padStart(5)} 行  ${basename(f)}`)
      if (verbose) {
        const refs = [...(reverse.get(f) || [])].map(relOf)
        console.log(`         引用者：${refs.length === 0 ? '（无）' : refs.join(', ')}`)
      }
    }
  }
  console.log(`\n合计 ${dead.length} 个文件 / ${total} 行`)
}

if (verbose) {
  console.log('\n根集合（前 20）：')
  for (const [f, why] of [...rootReasons].slice(0, 20)) console.log(`  ${relOf(f)}  ← ${why}`)
}

console.log('\n' + '='.repeat(96))
process.exit(dead.length > 0 ? 1 : 0)
