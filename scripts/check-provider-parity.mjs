/*
 * provider 清单一致性门禁（T-243 的根因治理，纯静态扫描，无副作用）。
 *
 * ## 为什么要有这个
 *
 * `tests/` 下两个套件各有一份「照抄生产」的 IToolProvider 清单 —— 它们要先建一个和
 * 生产同形的 `ToolRegistry`，才能断言「渠道会话拿不到哪些工具」。生产增删 provider 时，
 * 这两份清单必须同步。
 *
 * 2026-11-10 T-219 删掉 `TeamToolProvider` 时没人同步，两份清单还 `new` 它 ⇒
 * `tests/WishfulClaw.Tests.sln` 编译失败 ⇒ **18 个 C# 套件从 08:36 到 19:05 一次没跑过**。
 * 而且没被任何人发现：那次验收跑的是 `dotnet build src\runtime\WishfulClaw.sln`
 * （这个 sln 不含 `tests/`），`npm test` 也只跑了 `--ts-only`。
 *
 * 靠人抄清单一定会漂移。这个脚本把「三份清单的类型名集合相等」变成机器判据，0.1 秒跑完。
 *
 * ## 判据（双向比对，任何一边的差异都报错）
 *
 * * **测试缺** —— 那部分工具从来没被可见性 / header 断言扫过，测试是假绿。
 * * **测试多** —— 生产已经没有这个类型，`npm test` 下一次编译就炸（就是 T-243）。
 *
 * ## 跑法
 *
 *   node scripts/check-provider-parity.mjs
 *   node scripts/check-provider-parity.mjs --verbose   列出三份清单
 */
import { readFileSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const verbose = process.argv.includes('--verbose')

/** 生产侧：`IToolProvider[] providers = [ new Providers.XxxToolProvider(), ... ];` */
const PROD_FILE = 'src/runtime/WishfulClaw.Agent/Tools/ToolModule.cs'

/** 测试侧：两份镜像清单。加新套件引用 provider 清单时，往这里加。 */
const TEST_FILES = [
  'tests/WishfulClaw.ChannelToolVisibilityRegressionTests/Program.cs',
  'tests/WishfulClaw.ProviderHeaderRegressionTests/VisibilitySnapshotDump.cs'
]

/**
 * 豁免：测试侧**故意**不包含的 provider，必须写在这里并说明原因 —— 空清单是正常的，
 * 但每一条都要有理由，否则这个门禁会被人用「反正加进去就绿了」绕过。
 *
 * 目前为空：三个曾缺的 provider（`SandboxElevation` / `SessionHistory` / `Terminal`）
 * 都是零参数、纯 `ToolDefinitionPlaceholder` 注册，没有 IO，已在 T-243 补齐。
 */
const TEST_EXEMPT = []

// 注意结尾是 `Provider` 而不是 `ToolProvider` —— GlobalTaskToolsProvider /
// ProjectToolsProvider 这类名字里带 "Tools" 的会把 `ToolProvider` 漏掉（实测踩过）。
const NAME_RE = /new\s+(?:Providers\.)?(\w+Provider)\s*\(\s*\)/g

function scanProviderNames(relPath) {
  const text = readFileSync(join(projectRoot, relPath), 'utf8')
  // 只取 providers 数组那一段，避免扫到文件里别处的 new（比如 RegisterDirectExecutors）
  const start = text.indexOf('IToolProvider[] providers =')
  if (start < 0) throw new Error(`${relPath}: 找不到 "IToolProvider[] providers =" 数组`)
  const end = text.indexOf('];', start)
  if (end < 0) throw new Error(`${relPath}: providers 数组没有闭合的 "];"`)
  const body = text.slice(start, end)
  return new Set([...body.matchAll(NAME_RE)].map((m) => m[1]))
}

function diff(a, b) {
  return [...a].filter((x) => !b.has(x)).sort()
}

let failed = false
const shown = (set) => [...set].sort().join(', ')

let prod
try {
  prod = scanProviderNames(PROD_FILE)
} catch (e) {
  console.error(`[provider-parity] FAIL ${e.message}`)
  process.exit(1)
}

if (verbose) {
  console.log(`[provider-parity] 生产 ${prod.size} 个：${shown(prod)}`)
}

for (const file of TEST_FILES) {
  let test
  try {
    test = scanProviderNames(file)
  } catch (e) {
    console.error(`[provider-parity] FAIL ${e.message}`)
    failed = true
    continue
  }
  const exempt = new Set(TEST_EXEMPT)
  const missing = diff(prod, new Set([...test, ...exempt]))
  const extra = diff(test, prod)

  if (!missing.length && !extra.length) {
    if (verbose) console.log(`[provider-parity]   ok  ${file}（${test.size} 个）`)
    continue
  }

  failed = true
  console.error(`[provider-parity] FAIL ${file}`)
  if (missing.length) {
    console.error(`  测试缺 ${missing.length} 个（生产有、这份清单没有 ⇒ 那几个工具从没被断言扫过）`)
    for (const n of missing) console.error(`    - ${n}`)
  }
  if (extra.length) {
    console.error(`  测试多 ${extra.length} 个（生产已无此类型 ⇒ npm test 编译会 CS0246）`)
    for (const n of extra) console.error(`    + ${n}`)
  }
}

if (failed) {
  console.error('\n[provider-parity] 三份清单必须一致。改生产 ToolModule.cs 时同步这两份测试清单。')
  process.exit(1)
}

console.log(`[provider-parity] 生产与 ${TEST_FILES.length} 份测试清单一致（${prod.size} 个 provider）`)
