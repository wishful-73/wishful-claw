/*
 * T-428 摸底：从 dsh 客户端源码里抽每个插件的 `inject` 全集，按频次排序。
 *
 * 为什么扫构建产物（lib/*.js）而不是 src：插件在我们这边跑的就是构建产物，
 * `inject: ['a','b']` 是运行期字面量；src 里可能拆成常量，容易漏。
 * 但 src 更可读，两边都扫，以产物为准、src 兜底。
 *
 * 输出：JSON（stdout），结构
 *   { packages: [{name, injects: [...]}], freq: [{service, count, pkgs: [...]}] }
 */
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2] ?? 'D:/claw/deepseek-harness/packages/client'

/** 从一个 js/ts 文本里抽出所有 inject 声明里的字符串项。
 *
 * dsh 的真实写法是模块级导出（`export const inject = ['slots', 'locale']`，也可能跨行），
 * 不是对象字段；两种都抓。 */
function extractInjects(text) {
  const found = new Set()
  const patterns = [
    /export\s+const\s+inject\b[^=]{0,40}=\s*\[([\s\S]{0,3000}?)\]/g,
    /\binject\s*:\s*\[([\s\S]{0,3000}?)\]/g
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(text)) !== null) {
      const body = m[1]
      const strRe = /'([^']+)'|"([^"]+)"/g
      let s
      while ((s = strRe.exec(body)) !== null) {
        const name = s[1] ?? s[2]
        if (name && !name.includes(' ') && !name.includes('/')) found.add(name)
      }
    }
  }
  return [...found]
}

const pkgs = []
for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue
  const pkgDir = path.join(root, dir.name)
  const pkgJsonPath = path.join(pkgDir, 'package.json')
  if (!fs.existsSync(pkgJsonPath)) continue

  const injects = new Set()
  const files = []
  for (const sub of ['lib', 'dist', 'src']) {
    const d = path.join(pkgDir, sub)
    if (!fs.existsSync(d)) continue
    const stack = [d]
    while (stack.length) {
      const cur = stack.pop()
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const p = path.join(cur, e.name)
        if (e.isDirectory()) {
          stack.push(p)
          continue
        }
        if (!/\.(js|mjs|cjs|ts|tsx)$/.test(e.name)) continue
        if (/\.map$|\.d\.ts$/.test(e.name)) continue
        files.push(p)
      }
    }
  }
  if (files.length === 0) continue

  for (const f of files) {
    let text
    try {
      text = fs.readFileSync(f, 'utf8')
    } catch {
      continue
    }
    for (const name of extractInjects(text)) injects.add(name)
  }

  pkgs.push({ name: dir.name, injects: [...injects].sort(), scanned: files.length })
}

const freqMap = new Map()
for (const p of pkgs) {
  for (const s of p.injects) {
    const rec = freqMap.get(s) ?? { service: s, count: 0, pkgs: [] }
    rec.count += 1
    rec.pkgs.push(p.name)
    freqMap.set(s, rec)
  }
}
const freq = [...freqMap.values()].sort((a, b) => b.count - a.count || a.service.localeCompare(b.service))

const out = process.argv[3]
const text = JSON.stringify(
  {
    packageCount: pkgs.length,
    withInjects: pkgs.filter((p) => p.injects.length > 0).length,
    freq,
    packages: pkgs.sort((a, b) => b.injects.length - a.injects.length)
  },
  null,
  2
)
// PowerShell 的 `>` 会写成 UTF-16（BOM 一片），直接自己落盘。
if (out) fs.writeFileSync(out, text, 'utf8')
else console.log(text)
