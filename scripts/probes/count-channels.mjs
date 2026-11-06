// 一次性统计：renderer 侧 MESSAGEPACK_INVOKE_CHANNELS 的权威条数。
import { readFileSync } from 'node:fs'

const txt = readFileSync(
  'src/renderer/src/lib/ipc/messagepack-channel-routing.ts',
  'utf8'
)

const start = txt.indexOf('MESSAGEPACK_INVOKE_CHANNELS')
if (start < 0) {
  console.error('MESSAGEPACK_INVOKE_CHANNELS not found')
  process.exit(1)
}

const open = txt.indexOf('[', start)
let depth = 0
let end = -1
for (let i = open; i < txt.length; i++) {
  const ch = txt[i]
  if (ch === '[') depth++
  else if (ch === ']') {
    depth--
    if (depth === 0) {
      end = i
      break
    }
  }
}

const body = txt.slice(open + 1, end)
const items = body.match(/'[^']+'/g) || []
console.log('MESSAGEPACK_INVOKE_CHANNELS =', items.length)

const prefixes = {}
for (const raw of items) {
  const ch = raw.slice(1, -1)
  const p = ch.includes(':') ? ch.slice(0, ch.indexOf(':')) : '(none)'
  prefixes[p] = (prefixes[p] || 0) + 1
}
const rows = Object.entries(prefixes).sort((a, b) => b[1] - a[1])
console.log('\n按前缀分组：')
for (const [p, n] of rows) console.log(String(n).padStart(5), p)
