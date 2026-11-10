/*
 * 脚本入库门禁：`package.json` 里 `node scripts/...` 引用到的文件，必须都被 git 跟踪。
 *
 * ## 为什么要有这个
 *
 * `.gitignore` 对 `scripts/` 是**白名单制**（`scripts/*` 先全忽略，再逐条 `!scripts/xxx`
 * 放行）。好处是临时脚本不会误入库；代价是**新建脚本必须手动加一行**，忘了就「本机全绿、
 * clone 下来找不到文件」—— 而且本机永远发现不了。
 *
 * 2026-11-10 实测踩中两次：
 *
 * * `check-mojibake.mjs` —— **从未进过仓库**（`git log` 为空）。它是 `ci-checks.mjs` 的
 *   第一步，也就是每次 push 都在本机跑、但没有第二个人能跑。clone 下来 `npm run
 *   ci:checks` 直接「找不到文件」，pre-push 钩子连推都推不上去。
 * * `check-provider-parity.mjs` —— 本轮新建，接进 `ci-checks.mjs` 后同样被静默忽略。
 *
 * 靠人记白名单一定会漏。这个脚本把「引用了就必须在仓库里」变成机器判据。
 *
 * ## 判据
 *
 * 从 `package.json` 的每个 script 文本里抠出 `node scripts/<path>`，与实际被 git 跟踪的
 * 文件集合比对。任何一条没被跟踪就报错，并直接给出该往 `.gitignore` 补的那一行。
 *
 * ## 无 git 时
 *
 * 打包 / 解压出来的环境没有 `.git`，`git ls-files` 会失败。那种情况**跳过并提示**，
 * 不判失败 —— 这个门禁只在开发者仓库里有意义。
 */
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function trackedScripts() {
  try {
    return new Set(
      execSync('git ls-files scripts', { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  } catch {
    return null
  }
}

const tracked = trackedScripts()
if (!tracked) {
  console.log('[script-tracking] 没有 git 仓库（或 git 不可用），跳过。')
  process.exit(0)
}

const pkg = JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf8'))
const refs = new Map() // 文件 → 引用它的 npm script 名（报错时好定位）
for (const [name, cmd] of Object.entries(pkg.scripts || {})) {
  for (const m of String(cmd).matchAll(/node\s+(scripts[/\\][^\s"']+)/g)) {
    const rel = m[1].replace(/\\/g, '/')
    if (!refs.has(rel)) refs.set(rel, name)
  }
}

const missing = [...refs.keys()].filter((f) => !tracked.has(f)).sort()

if (missing.length) {
  console.error(`[script-tracking] FAIL ${missing.length} 个被 package.json 引用的脚本没进仓库：`)
  for (const f of missing) {
    console.error(`    ${f}   （npm script: ${refs.get(f)}）`)
  }
  console.error('\n  修：往 .gitignore 补一行放行，然后 git add 它')
  for (const f of missing) console.error(`    !${f}`)
  process.exit(1)
}

console.log(`[script-tracking] package.json 引用的 ${refs.size} 个脚本全部在仓库里`)
