import fs from 'node:fs'
import path from 'node:path'

const SKIP = /(^|\\)(node_modules|obj|bin|dist-renderer|target|\.git)(\\|$)/
const exts = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.cs'])

const walk = (dir, acc = []) => {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (SKIP.test(p)) continue
    if (e.isDirectory()) walk(p, acc)
    else if (exts.has(path.extname(e.name))) acc.push(p)
  }
  return acc
}

const targets = ['src/renderer', 'src/main', 'src/preload', 'src/shared', 'src/runtime']
for (const t of targets) {
  if (!fs.existsSync(t)) continue
  const files = walk(t)
  let lines = 0
  for (const f of files) lines += fs.readFileSync(f, 'utf8').split('\n').length
  console.log(t.padEnd(16), 'files=' + String(files.length).padEnd(6), 'lines=' + lines)
}

// tests 目录只统计 .ts/.tsx/.mjs/.cs，排除 obj/bin
const tf = walk('tests')
let tl = 0
for (const f of tf) tl += fs.readFileSync(f, 'utf8').split('\n').length
console.log('tests'.padEnd(16), 'files=' + String(tf.length).padEnd(6), 'lines=' + tl)
