// 应用内更新日志的「读者口径」门禁（S-374）。
//
// 背景：应用内更新弹窗读的是 `release-notes/<版本>.md`（由 `latest.yml` 的
// `releaseNotesFile` 指过去），读者是**已经装了软件的普通用户**，不是开发者。
// 但发布 SOP 曾经规定「一份真源喂两个发布面」，于是 GitHub 存档那份的编号、
// `### 校验`、AOT 编译结论全被原样搬进弹窗里 —— 对用户是噪声。
//
// 现在两份分开写，GitHub 那份保持原样。这个脚本只守**弹窗那份**不要被写回开发口径。
//
// 判据刻意只拦「明显是内部账本的东西」，不做文风警察：
//   · 需求编号 `（S-123）`      —— 内部账本，用户读不懂也不需要
//   · `### 校验` 小节           —— tsc / AOT 的结论对用户不是信息
//   · 提交 hash、源码路径        —— 同上，且泄露实现
//
// 「没有更新说明」是正常状态（`build-tauri.mjs` 就是这么设计的：不存在就不写
// `releaseNotesFile` 字段），所以本脚本**只在文件存在时检查**，不存在直接放行。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NOTES_DIR = join(REPO, 'release-notes')

/** 命中即失败的规则。每条都要能一眼说清「用户为什么不该看到这个」。 */
const FORBIDDEN = [
  {
    re: /（S-\d+）/,
    why: '需求编号是内部账本，用户读到的是无意义噪声'
  },
  {
    re: /^#{2,4}\s*校验\s*$/m,
    why: '「校验」一节写的是 tsc / AOT 结论，对用户不是信息'
  },
  {
    re: /\b[0-9a-f]{7,40}\b/,
    why: '提交 hash 不该出现在用户可见的更新日志里'
  },
  {
    re: /IL2026|IL3050|IL3051|typecheck|tsconfig/i,
    why: '编译器 / 构建链的术语属于开发者视角'
  },
  {
    re: /^(src|scripts|tests|docs)\/[\w./-]+/m,
    why: '源码路径会泄露实现细节，用户也用不上'
  }
]

/**
 * 明令禁止的小节名。
 *
 * 反白名单而不是白名单：2.0.11 那份用的「新增能力 / 改进 / 修复 / 已知限制」
 * 本来就是白话，逼着改写成固定三档只会制造无意义的改写，还会在下次同步时冲突。
 * 这里只拦**一看就是给开发者看的**小节。
 */
const FORBIDDEN_SECTIONS = new Set(['校验', '验证', '测试', '技术细节', '实现说明'])

function checkFile(file) {
  const text = readFileSync(file, 'utf8')
  const problems = []

  for (const rule of FORBIDDEN) {
    const hit = text.match(rule.re)
    if (hit) problems.push(`出现「${hit[0].trim()}」—— ${rule.why}`)
  }

  // 小节名收敛。`## 版本号` 与 `### 小节` 分开看：前者是标题，后者是本脚本管的。
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^###\s+(.+?)\s*$/)
    if (!m) continue
    if (FORBIDDEN_SECTIONS.has(m[1])) {
      problems.push(
        `小节「${m[1]}」是开发者视角 —— 这节的内容留给 GitHub Release 那份，弹窗里删掉或改写成用户能感知的变化`
      )
    }
  }

  return problems
}

function main() {
  if (!existsSync(NOTES_DIR)) {
    console.log('[release-notes] 没有 release-notes/ 目录，跳过')
    return
  }

  const files = readdirSync(NOTES_DIR).filter((n) => n.endsWith('.md') && n !== 'README.md')
  if (files.length === 0) {
    console.log('[release-notes] 目录为空，跳过')
    return
  }

  let failed = 0
  for (const name of files) {
    const file = join(NOTES_DIR, name)
    const problems = checkFile(file)
    if (problems.length === 0) {
      console.log(`[release-notes] ✓ ${name}`)
      continue
    }
    failed++
    console.error(`[release-notes] ✗ ${name}`)
    for (const p of problems) console.error(`    · ${p}`)
  }

  if (failed > 0) {
    console.error(
      `\n[release-notes] ${failed} 份更新日志写成了开发者口径。\n` +
        '这份文案会原样显示在用户的应用内更新弹窗里，编写规范见 release-notes/README.md。\n' +
        'GitHub Release 正文是另一份（.wishful-claw/notes/release-notes-v*.md），那份保留编号与校验。'
    )
    process.exit(1)
  }

  console.log(`[release-notes] ${files.length} 份更新日志口径合规`)
}

main()
