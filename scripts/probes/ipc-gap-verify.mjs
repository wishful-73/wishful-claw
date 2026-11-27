// 反向验证：用已知答案样本检查 ipc-gap-scan 的判定
import { execFileSync } from 'node:child_process'
const out = execFileSync('node', ['scripts/probes/ipc-gap-scan.mjs'], { encoding: 'utf8' })

// 已知答案（靠代码阅读确定的）
const expect = [
  // [channel, 期望是否在缺口里, 理由]
  ['cron:list', false, 'cron.rs 有实现，且是常见通道'],
  ['fs:read-file-binary', false, 'fs.rs 覆盖'],
  // 这两条 11-09 之前是真缺口，后来壳侧补上了：`ssh.rs:34` 按 `ssh:` 前缀族整体接管
  // （`ssh:fs:*` 全在内），`mcp:connect` 在 `mcp.rs:99` 的注册表里。期望随之翻成 false。
  // 留着它们的意义是**反向守卫前缀族**：哪天前缀族判据失灵，这两条会重新变成「缺口」，
  // 量具立刻报错，而不是等人去翻 101 条。
  ['ssh:fs:read-file-binary', false, 'ssh.rs:34 前缀族 ssh: 整族接管'],
  ['mcp:connect', false, 'mcp.rs:99 注册表有'],
  // 真缺口样本（旧实现与本仓两侧都没有实现，渲染层在调）—— 量具必须能报出来。
  ['process:kill', true, '缺口，2 处调用'],
  // `browser:clear-cookies` 原本也是这一栏的样本，T-242 补了 `pane/cdp.rs`
  // 的 `Network.clearBrowserCookies` 之后期望翻成 false。
  // 同它成对的 `browser:import-cookies` 不是缺口 —— T-242 结案时在
  // `bridge/local_channel.rs` 明写了一条「本版本不支持」的人话响应。
  ['browser:clear-cookies', false, 'T-242 已补 CDP Network.clearBrowserCookies'],
  ['browser:import-cookies', false, 'T-242 已给明确不支持响应，不再落兜底猜名'],
  // 泛型漏扫回归：`invoke<LogFileInfo[]>('log:list-files')` 曾让这三条从报告里彻底蒸发
  // （既不进分母、也不进「分母外」段，报告里一个字都没有）。它们壳侧已实现，
  // 正确表现是：**不报成缺口**，且出现在「分母外」总览的计数里。
  ['log:list-files', false, 'invoke<LogFileInfo[]> 泛型写法，壳侧已实现 → 不该报缺口'],
  ['log:read-file', false, '同上'],
  ['log:cleanup', false, '同上'],
]
// 缺口段有两种排版，都要认：
//   `[host] fs:read-file   (3 处)`      ← 本仓宿主侧有痕迹（`hostSideTrace` 非空）
//   `  fs:read-file         3 处  ...`  ← 本仓宿主侧未见痕迹
//   （`host|worker` 两种 tag 都靠下面的 `\[[a-z]+\]` 吃掉；T-236 §八 把 tag 从
//    误导性的 `main` 改成了 `host`）
//
// 旧正则只写了 `\n<channel>\s+(\d+ 处)` 一种，两种实排版都对不上 —— 于是所有
// 「缺口 = true」的期望恒判 false。这种守卫坏掉比没有更糟：它会让真缺口静默通过。
function inGapSection(channel) {
  const esc = channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(
    `\\n\\s*(?:\\[[a-z]+\\]\\s*)?${esc}\\s+(?:\\(\\d+ 处\\)|\\d+ 处)`
  ).test(out)
}

let pass = 0, fail = 0
for (const [ch, want, why] of expect) {
  if (want === 'out') {
    const ok = out.includes('=== 分母外的 invoke 通道') && out.includes(ch)
    console.log((ok ? 'PASS' : 'FAIL') + `  ${ch} 应出现在「分母外」段 — ${why}`)
    ok ? pass++ : fail++
    continue
  }
  const found = inGapSection(ch)
  const ok = found === want
  console.log((ok ? 'PASS' : 'FAIL') + `  ${ch} 缺口=${found} 期望=${want} — ${why}`)
  ok ? pass++ : fail++
}

// 全局断言
const m = out.match(/权威分母 (\d+).*\n壳侧已覆盖 (\d+)\s+\(([\d.]+)%\)\n缺口 (\d+)\s+其中被真实调用 (\d+)、零调用方 (\d+)/)
if (!m) { console.log('FAIL 汇总行格式变了，正则没匹配'); fail++ }
else {
  const [, total, covered, , missing, live, dead] = m
  const okNums = +covered + +missing === +total && +live + +dead === +missing
  console.log(`${okNums ? 'PASS' : 'FAIL'}  算术自洽: ${covered}+${missing}=${total}, ${live}+${dead}=${missing}`)
  okNums ? pass++ : fail++
  const okSane = +missing > 0 && +live > 0 && +dead > 0
  console.log(`${okSane ? 'PASS' : 'FAIL'}  三个数都非零（live=0 就是扫漏了）: live=${live} dead=${dead}`)
  okSane ? pass++ : fail++
}

// 泛型漏扫的强断言：这三条必须被「分母外」段看见。
// 只断言「不报缺口」是无效的 —— 漏扫时它们同样不报缺口，会假通过。
//
// ⚠️ 2026-11-09 修正：这里原来是 `未处理 >= 36`，**是个会漂的魔法数**。
// 它的本意是「日志面板那三条已实现通道确实进了 outOfList」，但用的是
// 「未处理总数」当代理指标 —— 而每实现一个新通道（T-174 补了 8 条
// `clipboard:*`），该数字就往下掉，断言随即假失败。守卫报红的原因是
// 「干得不错」而不是「量具坏了」，这种红比不报还糟：会教人忽略它。
//
// 现在直接断言真意图：走 `--json`，那三条必须出现在 outOfList（被扫到），
// 且**不**出现在 outUnhandled（壳侧已实现，不算缺口）。
// 总数只保留「非零」这个下限，防止扫码整体崩掉时假通过。
let json = null
try {
  const raw = execFileSync('node', ['scripts/probes/ipc-gap-scan.mjs', '--json'], { encoding: 'utf8' })
  // Windows 下 execFileSync 可能带 BOM，JSON.parse 不认
  json = JSON.parse(raw.replace(/^\uFEFF/, ''))
} catch (err) {
  console.log('FAIL  --json 分支跑不起来或不是合法 JSON: ' + err.message)
  fail++
}

if (json) {
  const outNames = new Set(json.outOfList.map((x) => x.channel))
  const unhandledNames = new Set(json.outUnhandled.map((x) => x.channel))
  // `log:*` 三条验「泛型写法没被漏扫」；
  // `file-search:*` 与 `launcher:open-hit` 验「**壳侧已实现**的通道留在分母外清单里，
  // 但不算缺口」—— T-176 step2 把它们接通后，文本段不再列出它们（那段只打未处理项），
  // 所以断言必须走 `--json`，否则守卫会因为「变好了」而误报红。
  for (const ch of [
    'log:list-files',
    'log:read-file',
    'log:cleanup',
    'file-search:query',
    'file-search:count',
    'file-search:icons',
    'file-search:close',
    'file-search:redetect',
    'file-search:take-initial-keyword',
    'launcher:open-hit',
    'launcher:open-file-search'
  ]) {
    const scanned = outNames.has(ch)
    const notGap = !unhandledNames.has(ch)
    const ok = scanned && notGap
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${ch} 在分母外清单=${scanned}、不算缺口=${notGap} — 壳侧已实现`
    )
    ok ? pass++ : fail++
  }
  // 扫码整体没崩的下限：分母外通道不可能为 0（launcher / file-search 十几条常驻）。
  const okFloor = json.outOfList.length > 0 && json.outUnhandled.length < json.outOfList.length
  console.log(
    `${okFloor ? 'PASS' : 'FAIL'}  分母外 ${json.outOfList.length} 条 / 未处理 ${json.outUnhandled.length} 条（非零且未处理 < 总数）`
  )
  okFloor ? pass++ : fail++
}
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
