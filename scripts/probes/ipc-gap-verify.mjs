// 反向验证：用已知答案样本检查 ipc-gap-scan 的判定
import { execFileSync } from 'node:child_process'
const out = execFileSync('node', ['scripts/probes/ipc-gap-scan.mjs'], { encoding: 'utf8' })

// 已知答案（靠代码阅读确定的）
const expect = [
  // [channel, 期望是否在缺口里, 理由]
  ['cron:list', false, 'cron.rs 有实现，且是常见通道'],
  ['fs:read-file-binary', false, 'fs.rs 覆盖'],
  ['file-search:query', 'out', '不在分母，属分母外（脚本单独一段报）'],
  ['ssh:fs:read-file-binary', true, '缺口，7 处调用'],
  ['process:kill', true, '缺口'],
  ['mcp:connect', true, '缺口'],
  // 泛型漏扫回归：`invoke<LogFileInfo[]>('log:list-files')` 曾让这三条从报告里彻底蒸发
  // （既不进分母、也不进「分母外」段，报告里一个字都没有）。它们壳侧已实现，
  // 正确表现是：**不报成缺口**，且出现在「分母外」总览的计数里。
  ['log:list-files', false, 'invoke<LogFileInfo[]> 泛型写法，壳侧已实现 → 不该报缺口'],
  ['log:read-file', false, '同上'],
  ['log:cleanup', false, '同上'],
]
// 缺口段有两种排版，都要认：
//   `[main] fs:read-file   (3 处)`      ← 宿主侧有痕迹（`mainSideTrace` 非空）
//   `  fs:read-file         3 处  ...`  ← 宿主侧未见痕迹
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
// 所以断言分母外总数 ≥ 41，并且它们确实被扫进了 outOfList（体现在总数上）。
// 更直接：总数字符串必须出现，且日志面板这三条已实现的通道不进未处理清单。
const mOut = out.match(/分母外的 invoke 通道 (\d+) 条，其中壳侧未处理 (\d+) 条/)
if (!mOut) {
  console.log('FAIL  分母外总览行没匹配到')
  fail++
} else {
  const [, totalOut, unhandled] = mOut
  const okOut = +totalOut >= 41 && +unhandled >= 36 && +unhandled < +totalOut
  console.log(`${okOut ? 'PASS' : 'FAIL'}  分母外 ${totalOut} 条 / 未处理 ${unhandled} 条（要 ≥41/≥36 且未处理 < 总数）`)
  okOut ? pass++ : fail++
}
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
