// 提交门禁：类型检查 + TS 侧回归测试。本地 pre-push 钩子与 GitHub Actions 共用。
//
// 为什么要有这个文件：以前每次都是人手动敲 `npm run typecheck` 和
// `npm test -- --ts-only`，靠自觉 —— 自觉就会漏。现在钉到 push 上，
// 钩子和 CI 调的是同一个脚本，两边判据不会跑偏。
//
// 用法：
//   npm run ci:checks                         手动跑（省掉以前那两条命令）
//   node scripts/ci-checks.mjs --from-hook    钩子调用，会读 stdin 判断能否跳过
//   CI_FORCE=1 git push                       强制跑，不跳过
//
// 成本（2026-10-27 本机实测）：typecheck 22.7 s + TS 侧 15.2 s（67 个套件）。
//
// C# 侧（tests/WishfulClaw.Tests.sln）不进这里：要 .NET 11 预览版 SDK，
// GitHub runner 上没有；C# 回归仍在本地 `npm test` 全量跑。
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const fromHook = argv.includes('--from-hook')
const force = process.env.CI_FORCE === '1'

const STEPS = [
  // 合规闸门（S-363）：本仓从此跟着上游同步走，上游每同步一次就可能带回一批内部功能。
  // 靠人 review 一个上千文件的 diff 是不现实的，所以让机器拦。0.2 s，比下面任何一步都便宜。
  // `always: true`：纯文档改动也可能把入口写回来（文案、README 里的截图说明）。
  { name: '合规闸门', cmd: 'node scripts/check-compliance.mjs', always: true },
  // 乱码扫描放第二位：0.9 s，且它能抓到 typecheck 永远抓不到的一类污染
  // （GBK 误写把中文注释和 UI 文案变成乱码，TS 照样编译通过）。
  // `always: true` = 连纯文档改动也不豁免 —— 文档正是乱码最容易藏的地方。
  { name: 'mojibake 扫描', cmd: 'node scripts/check-mojibake.mjs', always: true },
  // 500 行硬线（AGENTS.md §大文件拆分）。0.8 s，纯静态扫描，不需要先能编译。
  // 放这么靠前是因为它抓的是「结构债」：等 typecheck 跑完 22 s 才发现文件该拆，
  // 那 22 s 白花了。`always: true` 同理 —— 改一个 .cs 也要立刻知道它破了线。
  { name: '500 行门禁', cmd: 'node scripts/check-file-size.mjs', always: true },
  // T-243：`tests/` 下两份「照抄生产」的 provider 清单必须与 ToolModule.cs 一致。
  // 0.1 s 静态扫描。抓的是 T-219 那种「删生产类型、测试清单没跟」的静默事故 ——
  // 它会让整个 C# 测试 sln 编译失败，而 typecheck 和 TS 测试全都照样绿。
  { name: 'provider 清单一致性', cmd: 'node scripts/check-provider-parity.mjs', always: true },
  // T-244：`scripts/` 是 .gitignore 白名单制，新脚本忘了加一行就「本机跑得好、仓库里没有」。
  // `check-mojibake.mjs` 就这样整整没进过仓库，而它是本文件的第一步。0.1 s。
  { name: '脚本入库检查', cmd: 'node scripts/check-script-tracking.mjs', always: true },
  // 发布脚本的泄露闸门（2026-12-08）：`deploy.mjs` 历史上正因为「里面写着服务器地址」
  // 而不入库，结果它在白名单外待了几个月，每次发版靠手敲 scp。现在配置外置到
  // `.wishful-claw/deploy.config.json`，脚本本身能入库 —— 但这层保护靠结构维持，
  // 一句 `const FALLBACK_HOST = '1.2.3.4'` 就能把它变回不可公开，而这种改动在 review 里极不起眼。
  // 0.05 s，纯静态扫描。`always: true`：纯文档改动也可能把它写回代码示例里。
  { name: '发布脚本泄露', cmd: 'node scripts/check-deploy-leak.mjs', always: true },
  // T-301：`src/tauri/nsis/installer.nsi` 是从 tauri-cli 生成物收进仓库的副本，
  // 升级 tauri-cli 后官方模板可能增删变量，我们的副本照样编译得过但缺新逻辑。
  // 这里比对「官方模板里有、副本里没有的 !define」以及手工修改白名单，静态扫描 0.1 s。
  { name: 'NSIS 模板一致性', cmd: 'node scripts/check-nsis-template.mjs', always: true },
  // S-374：应用内更新弹窗读的是 `release-notes/<版本>.md`，读者是普通用户，
  // 但发布 SOP 曾要求「一份真源喂两个发布面」，于是编号 / `### 校验` / AOT 结论
  // 会被搬进弹窗。现在两份分开写，这里只守弹窗那份别被写回开发者口径。
  // `always: true` 必须：下面的 EXEMPT 会豁免 `.md`，而本脚本查的正是 .md。
  { name: '更新日志口径', cmd: 'node scripts/check-release-notes.mjs', always: true },
  // S-375：本仓在「与上游共用文件」里加的那几行，`git merge` 会静默吃掉。
  // 那次丢的是卸载删数据，直到写更新日志时读卸载代码才发现。0.02 s。
  // `always: true`：被吃的往往是一两行，改动面看起来很小，不该因此被豁免跳过。
  { name: '改造锚点', cmd: 'node scripts/check-sync-anchors.mjs', always: true },
  // 需求 #14：后台巡检失败必须保持静默。渲染层对 error 相位**不查 silent**，收到就
  // toast + 弹窗；巡检每 6 小时碰上一回网络抖动，就是每 6 小时抢一次焦点。
  // 0.1 s，纯静态扫描 —— 这个决定很容易被「图省事再调一次 emit_error」改回去。
  { name: '巡检静默', cmd: 'node scripts/check-patrol-silent.mjs', always: true },
  // 需求 #15：update:* 事件误入 MessagePack 名单会让渲染层订阅名变成 `:msgpack`，
  // 壳侧发的裸 JSON 永远收不到 —— 表现就是下载进度不刷新。这个脚本一直在仓库里，
  // 但此前没有任何门禁调用它。
  { name: '事件方向守卫', cmd: 'node scripts/check-event-direction.mjs', always: true },
  { name: 'typecheck', cmd: 'npm run typecheck' },
  { name: 'test（TS 侧）', cmd: 'npm test -- --ts-only' }
]

// 纯文档 / 杂项改动的豁免名单。
//
// 判定方向是白名单：**只有全部改动都命中这里才跳过**，认不出来就跑。
// 宁可多花 38 秒，也不能因为规则写漏把坏代码放过去。
const EXEMPT = [
  /^docs\//,
  /\.md$/,
  /^\.wishful-claw\//,
  /^\.gitignore$/,
  /^\.gitattributes$/,
  /^LICENSE/i
]

// pre-push 的 stdin 每行是「本地 ref / 本地 sha / 远程 ref / 远程 sha」，空格分隔。
function readRefLines() {
  if (process.stdin.isTTY) return [] // 手动跑钩子时别把终端卡住
  try {
    return readFileSync(0, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

// 返回本次 push 涉及的文件列表；返回 null 表示情况不明，调用方应当照常跑检查。
function changedFiles(refLines) {
  const files = new Set()
  for (const line of refLines) {
    const [, localSha, , remoteSha] = line.split(' ')
    if (!localSha || /^0+$/.test(localSha)) continue // 删分支，没有新内容要验
    if (!remoteSha || /^0+$/.test(remoteSha)) return null // 新分支，不猜
    const r = spawnSync(`git diff --name-only ${remoteSha}..${localSha}`, {
      cwd: projectRoot,
      encoding: 'utf8',
      shell: true
    })
    if (r.status !== 0) return null
    for (const f of (r.stdout || '').split('\n')) if (f.trim()) files.add(f.trim())
  }
  return [...files]
}

let skipRest = false
if (fromHook && !force) {
  const refLines = readRefLines()
  const files = refLines.length ? changedFiles(refLines) : null
  if (files && files.length && files.every((f) => EXEMPT.some((re) => re.test(f)))) {
    const head = files.slice(0, 5).join(', ')
    console.log(`== 跳过重活：本次 push 只改了 ${files.length} 个文档/杂项文件 ==`)
    console.log(`   ${head}${files.length > 5 ? ' 等' : ''}`)
    console.log('   乱码扫描仍然跑（文档最容易藏乱码）；要全跑：CI_FORCE=1 git push')
    skipRest = true
  }
}

// 失败即停：类型不通时后面那批测试的结论没有参考价值，还会刷一屏红。
const failed = []
for (const { name, cmd, always } of STEPS) {
  if (skipRest && !always) continue
  console.log(`\n== ${name} ==`)
  const t0 = Date.now()
  const r = spawnSync(cmd, { cwd: projectRoot, stdio: 'inherit', shell: true })
  const sec = ((Date.now() - t0) / 1000).toFixed(1)
  if (r.status !== 0) {
    console.log(`\nFAIL ${name}（${sec}s）`)
    failed.push(name)
    break
  }
  console.log(`ok   ${name}（${sec}s）`)
}

if (failed.length) {
  console.log('\n== 门禁未通过 ==')
  console.log(`  失败：${failed.join(', ')}`)
  if (fromHook) {
    console.log('  修好再 push。确需绕过：git push --no-verify（绕过等于没守，别当常规手段）')
  }
  process.exit(1)
}

console.log('\n== 门禁通过 ==')
