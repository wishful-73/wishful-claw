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
]
let pass = 0, fail = 0
for (const [ch, want, why] of expect) {
  if (want === 'out') {
    const ok = out.includes('=== 分母外的 invoke 通道') && out.includes(ch)
    console.log((ok ? 'PASS' : 'FAIL') + `  ${ch} 应出现在「分母外」段 — ${why}`)
    ok ? pass++ : fail++
    continue
  }
  const inGapSection = new RegExp(`\\n${ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\(\\d+ 处\\)`).test(out)
  const ok = inGapSection === want
  console.log((ok ? 'PASS' : 'FAIL') + `  ${ch} 缺口=${inGapSection} 期望=${want} — ${why}`)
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
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
