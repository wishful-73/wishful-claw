// 守卫：`src/tauri/shim/api-shim.js` 里 `window.electron.ipcRenderer` 的
// 6 个方法必须**行为**对得上 Electron，不能只是形状对得上。
//
// ## 为什么需要这个守卫（T-132）
//
// shim 是手写的 Electron `ipcRenderer` 替身。它一旦有方法退化成空实现，
// **不报错、不崩溃、功能看起来正常**，只是监听器永不退订 —— 内存慢慢涨，
// 而且涨的位置跟症状离得很远，排查成本极高。
//
// 实测代价：`once` 曾与 `on` 完全等价（回调会重复 53 次），
// `removeListener` / `removeAllListeners` 曾是空函数（`ipcClient.on()` 的
// 退订全部失效，React 组件卸载清理白跑）。
//
// ## 判据
//
// 1. `once` 不能是 `subscribe(channel, ...)` 的直接别名 —— 必须走一次性路径
// 2. `removeListener` 不能是空函数体，必须真的调用退订逻辑
// 3. `removeAllListeners` 同上
// 4. `on` 必须返回函数（Electron `on()` 返回值可调用为退订）
//
// 用法：node scripts/check-shim-ipc-compat.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const SHIM = join(here, '..', 'src/tauri/shim/api-shim.js')

const text = readFileSync(SHIM, 'utf8')

/** 截出 `const ipcRenderer = {...}` 的对象字面量正文。 */
function extractIpcRenderer() {
  const start = text.indexOf('const ipcRenderer = {')
  if (start < 0) throw new Error('在 api-shim.js 里找不到 `const ipcRenderer = {`')
  // 从 `{` 起配对花括号，跳过字符串/模板/注释里的括号
  let i = text.indexOf('{', start)
  let depth = 0
  let inStr = null
  let inLineComment = false
  let inBlockComment = false
  for (; i < text.length; i++) {
    const c = text[i]
    const next = text[i + 1]
    if (inLineComment) {
      if (c === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      if (c === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }
    if (inStr) {
      if (c === '\\') i++
      else if (c === inStr) inStr = null
      continue
    }
    if (c === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (c === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      inStr = c
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return text.slice(text.indexOf('{', start), i + 1)
    }
  }
  throw new Error('ipcRenderer 对象字面量没有闭合')
}

const body = extractIpcRenderer()

/** 取某个方法名对应的箭头函数/函数体文本。 */
function methodBody(name) {
  // 形如：  removeListener: (channel, handler) => { ... }
  //        removeListener: () => {}
  //        once: (channel, handler) => subscribeOnce(channel, handler)
  const re = new RegExp(`\\n\\s*${name}\\s*:\\s*`)
  const m = re.exec(body)
  if (!m) return null
  let i = m.index + m[0].length
  // 往后扫到该属性结束：跟踪 (){} 与 [] 的配对，遇到顶层 `,` 或属性块结束就停
  let depth = 0
  let inStr = null
  const start = i
  for (; i < body.length; i++) {
    const c = body[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === inStr) inStr = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      inStr = c
      continue
    }
    if (c === '{' || c === '(' || c === '[') depth++
    else if (c === '}' || c === ')' || c === ']') {
      depth--
      if (depth < 0) break // 走到 ipcRenderer 对象自身的收尾了
    } else if (c === ',' && depth === 0) break
  }
  return body.slice(start, i).trim()
}

const failures = []

function check(name, ok, detail) {
  if (!ok) failures.push(`${name}${detail ? ` —— ${detail}` : ''}`)
  return ok
}

// ── 1. once 不能是 subscribe 的直接别名 ────────────────────────────────
const onceBody = methodBody('once')
if (onceBody === null) {
  failures.push('ipcRenderer 缺 `once` 方法（Electron 有，渲染层可能依赖）')
} else {
  // 允许：显式调用 subscribeOnce(...)，或体内自带 done/once 标记
  const usesOneShot =
    /\bsubscribeOnce\s*\(/.test(onceBody) ||
    (/\bdone\b/.test(onceBody) && /\bsubscribe\s*\(/.test(onceBody))
  check(
    'once 必须一次性',
    usesOneShot,
    `once 体是 \`${onceBody.slice(0, 90)}\`，看起来与 on 等价，回调会重复触发`,
  )
}

// ── 2/3. removeListener / removeAllListeners 不能空实现 ────────────────
for (const name of ['removeListener', 'removeAllListeners']) {
  const b = methodBody(name)
  if (b === null) {
    failures.push(`ipcRenderer 缺 \`${name}\` 方法（Electron 有）`)
    continue
  }
  // 空实现形态：`() => {}`、`() => { }`、`() => { /* 注释 */ }`、`() => undefined`
  const stripped = b
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/\s+/g, '')
  const isEmpty =
    /^\([^)]*\)=>\{\}$/.test(stripped) ||
    /^function\([^)]*\)\{\}$/.test(stripped) ||
    /=>undefined$/.test(stripped)
  check(
    `${name} 不能是空实现`,
    !isEmpty,
    `体是 \`${b.slice(0, 90)}\`，退订会静默失效 → 监听器只增不减`,
  )
}

// ── 4. on 必须返回可调用的退订函数 ─────────────────────────────────────
const onBody = methodBody('on')
if (onBody === null) {
  failures.push('ipcRenderer 缺 `on` 方法')
} else {
  check(
    'on 必须返回退订函数',
    /\breturn\b/.test(onBody),
    `on 体是 \`${onBody.slice(0, 90)}\`，Electron 的 on() 返回值可调用为退订`,
  )
}

if (failures.length > 0) {
  console.error('✗ shim 的 ipcRenderer 与 Electron 行为不一致：')
  for (const f of failures) console.error(`  - ${f}`)
  console.error('\n见 T-132：这类缺陷不报错，只会让监听器泄漏。')
  process.exit(1)
}

console.log('✓ shim ipcRenderer 行为对齐：once 一次性、removeListener/removeAllListeners 真退订、on 返回退订函数')
