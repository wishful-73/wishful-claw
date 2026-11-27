// 公开仓合规闸门：源码里出现「不该随公开发行」的接入定义，即失败。
//
// 为什么要有这个文件：本仓从此跟着上游走，上游每同步一次就可能带回一批内部功能。
// 没有人会逐条 review 一个上千文件的同步 diff —— 合规必须由机器拦，不能靠人记得删。
// 位置：接在 `scripts/ci-checks.mjs` 的第一步（纯静态扫描，0.2 s）。
//
// 判据口径：命中「名字本身」，不区分注释 / 字符串 / 标识符。
//   - 允许把名字写在「下架名单」与「防回流回归」里（那是守卫本身，见 ALLOW）。
//   - 不允许它出现在任何其他源码位置 —— 包括注释：注释里留着名字，
//     下一个人就会顺着注释把功能加回来。
//
// 失败文案要求：指名文件与行号、命中的词、以及「为什么不许出现」。
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// 扫这些根。docs/ 与 site/ 不参与：前者是内部记录（不入库），后者是官网文案。
const SCAN_ROOTS = ['src', 'scripts', 'tests', 'resources', 'package.json']
const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.cs', '.rs', '.nsi', '.nsh', '.yml', '.yaml'
])

// 单个规则：命中任一 pattern 即报告，除非文件在 allow 里。
const RULES = [
  {
    id: 'third-party-quota',
    patterns: [/workbuddy/i, /work buddy/i],
    // provider-materialization：下架名单本体，必须写出 id 才能把它们挡在投影之外。
    // provider-oauth-projection：回归测试断言「这两家不得回到列表」，同样要写名字。
    // 本文件自身：规则词表就写在这里。
    allow: [
      'src/renderer/src/stores/provider-materialization.ts',
      'tests/provider-oauth-projection/program.ts',
      'scripts/check-compliance.mjs'
    ],
    why: '这是复用第三方客户端账号额度的接入：占用别人的套餐、有封号风险，公开发行不包含它'
  }
]

// 只该存在于内部构建的配置文件。
const FORBIDDEN_FILES = [
  { path: 'dev-app-update.yml', why: 'electron-updater 的残留配置；本仓的更新链读 latest.yml' }
]

// 只扫 **git 跟踪** 的文件。磁盘上还有构建产物（`dist-renderer/`、`tests/*/out/`）
// 与一次性探针，它们本来就分发不出去，扫它们只会招来一堆假阳性 ——
// 而假阳性一多，人就会把闸门关掉。
function trackedFiles() {
  const res = spawnSync('git', ['ls-files', '-z'], { cwd: projectRoot, encoding: 'utf8' })
  if (res.status !== 0) {
    console.error('[compliance] 失败：取不到 git 跟踪清单（不在仓库里？）')
    process.exit(1)
  }
  return res.stdout
    .split('\0')
    .filter(Boolean)
    .filter((rel) => TEXT_EXT.has(rel.slice(rel.lastIndexOf('.'))))
    .filter((rel) => SCAN_ROOTS.some((root) => rel === root || rel.startsWith(`${root}/`)))
    .map((rel) => join(projectRoot, rel))
}

function toPosix(absPath) {
  return relative(projectRoot, absPath).split(sep).join('/')
}

const failures = []
const files = trackedFiles()

for (const rule of RULES) {
  for (const abs of files) {
    const rel = toPosix(abs)
    if (rule.allow.includes(rel)) continue
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      for (const pattern of rule.patterns) {
        if (!pattern.test(lines[i])) continue
        failures.push({
          where: `${rel}:${i + 1}`,
          text: lines[i].trim().slice(0, 120),
          why: rule.why,
          id: rule.id
        })
        break
      }
    }
  }
}

for (const item of FORBIDDEN_FILES) {
  if (existsSync(join(projectRoot, item.path))) {
    failures.push({ where: item.path, text: '(文件存在)', why: item.why, id: 'forbidden-file' })
  }
}

if (failures.length === 0) {
  console.log(`[compliance] 扫了 ${files.length} 个文件，未发现受限接入（${RULES.length} 条规则）`)
  process.exit(0)
}

console.error(`[compliance] 失败：${failures.length} 处命中受限接入 ——`)
let lastId = null
for (const f of failures) {
  if (f.id !== lastId) {
    console.error(`\n  规则 ${f.id}：${f.why}`)
    lastId = f.id
  }
  console.error(`    ${f.where}  ${f.text}`)
}
console.error(
  '\n修法：删掉这段接入（连同它的入口、状态与文案）；\n' +
    '若它确实是公开面允许的能力，把它写进本脚本 RULES 的 allow 并说明理由 —— 不要靠注释糊过去。'
)
process.exit(1)
