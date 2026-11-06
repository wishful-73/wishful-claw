// 审计：THIN_FORWARDERS 的右侧方法名，在 worker 注册表里到底存不存在。
//
// 背景（2026-11-05）：agent:changes:list-session 映射到 agent/changes-list-session，
// worker 真实名是 agent-changes/list-session-hydrated，只差一个分隔符。审计脚本
// 只查「表里有没有这条」，于是把它算成已覆盖。这个脚本专门抓这类假覆盖。
//
// 用法：node scripts/probes/audit-forwarders.cjs

const fs = require('fs')
const path = require('path')

const ROOT = 'D:\\claw\\wishful-work'

// ── 1. worker 真实注册的方法 ──
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (['bin', 'obj', 'node_modules'].includes(entry.name)) continue
      walk(full, out)
    } else if (entry.name.endsWith('.cs')) {
      out.push(full)
    }
  }
  return out
}

const registered = new Set()
for (const file of walk(path.join(ROOT, 'src', 'runtime'))) {
  const text = fs.readFileSync(file, 'utf8')
  // context.Register("name", ...)
  for (const m of text.matchAll(/context\.Register\(\s*"([^"]+)"/g)) {
    registered.add(m[1])
  }
}

// ── 2. 壳侧 THIN_FORWARDERS ──
const bridge = fs.readFileSync(
  path.join(ROOT, 'src', 'tauri', 'src', 'bridge.rs'),
  'utf8'
)
const forwarders = []
for (const m of bridge.matchAll(
  /\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*ParamShape/g
)) {
  forwarders.push({ channel: m[1], method: m[2] })
}

// ── 3. 比对 ──
const dead = forwarders.filter((f) => !registered.has(f.method))

console.log(`worker 注册方法：${registered.size}`)
console.log(`THIN_FORWARDERS：${forwarders.length}`)
console.log(`转发目标在 worker 里不存在：${dead.length}`)
console.log('')
if (dead.length) {
  console.log('通道'.padEnd(46) + '转发目标（worker 无此方法）')
  console.log('-'.repeat(46) + ' ' + '-'.repeat(50))
  for (const f of dead) {
    console.log(f.channel.padEnd(46) + f.method)
  }
} else {
  console.log('全部命中。')
}

// ── 4. 自己验证脚本可信（已知样本） ──
// ⚠️ 样本必须是真的能确认的。我第一版把 `session/list` 当正向样本，结果自检红了——
// 因为 worker 根本没有 `session/list`，真实名是 `db/sessions-list`。这不是脚本错，
// 是我把「以为存在」当成了「确认存在」。**样本本身也要先核实**。
const samples = [
  ['db/sessions-list', true, 'DbModule.cs 明写 context.Register'],
  ['agent-changes/list-session-hydrated', true, 'AgentChangeModule.cs 明写'],
  ['agent/changes-list-session', false, '这是 T-075 修掉的错名字'],
  ['mcp/list', false, 'worker 零注册（T-076）'],
  ['session/list', false, '名字像但其实不存在，真实名是 db/sessions-list'],
]
console.log('')
console.log('自检：')
let ok = true
for (const [name, expected, note] of samples) {
  const actual = registered.has(name)
  const pass = actual === expected
  if (!pass) ok = false
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name} = ${actual}（期望 ${expected}，${note}）`)
}
if (!ok) {
  console.log('')
  console.log('⚠️ 自检失败：注册表解析有问题，上面的总数不可信。')
  process.exit(1)
}
