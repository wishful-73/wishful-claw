/*
 * T-026 守卫自检：对着**当前 dist 产物**跑一遍 build-frontend-tauri.mjs 里那两条判据，
 * 用来证明「改回静态 import 时守卫真的会红」。不重新构建，只读产物。
 *
 * 用法：node scripts/probes/t026-guard-selftest.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const assetDir = 'src/tauri/dist-renderer/assets'
const jsFiles = readdirSync(assetDir).filter((f) => f.endsWith('.js'))
const entry = jsFiles
  .filter((f) => /^index-.*\.js$/.test(f))
  .sort((a, b) => statSync(join(assetDir, b)).size - statSync(join(assetDir, a)).size)[0]

const STATIC_RE = /(?:from\s*|import\s+)["']\.\/([\w.@-]+\.js)["']/g
const reached = new Set()
const queue = [entry]
while (queue.length) {
  const n = queue.pop()
  if (reached.has(n)) continue
  reached.add(n)
  const code = readFileSync(join(assetDir, n), 'utf8')
  let m
  STATIC_RE.lastIndex = 0
  while ((m = STATIC_RE.exec(code))) {
    if (code.slice(m.index, m.index + 7) === 'import(') continue
    if (!reached.has(m[1]) && jsFiles.includes(m[1])) queue.push(m[1])
  }
}

const chunkExists = jsFiles.some((f) => /^SettingsPage-/.test(f))
const inClosure = [...reached].filter((f) => /^SettingsPage-/.test(f))

console.log(`入口 ${entry}`)
console.log(`SettingsPage chunk 存在            ${chunkExists}`)
console.log(`SettingsPage chunk 在静态闭包里    ${inClosure.length > 0}`)
console.log(chunkExists && inClosure.length === 0 ? '=> 守卫通过' : '=> 守卫失败（会 exit 1）')
