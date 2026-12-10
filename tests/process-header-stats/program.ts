// 极简档执行中折叠块标题守卫（T-619）。
//
// 要钉住的三件事都是「文案/结构」层面的，跑 dev 靠肉眼反而漏 ——
// 所以全是静态断言：读源码切片 + 读 locale 常量，不渲染 React。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// esbuild 打成 cjs 后 `import.meta.url` 为空（其它套件同理），
// `scripts/run-tests.mjs` 一律在仓库根跑，所以用 cwd 找根。
const projectRoot = resolve(process.cwd())
const read = (...segments: string[]): string =>
  readFileSync(join(projectRoot, ...segments), 'utf8')

let assertions = 0
const check = (label: string, fn: () => void): void => {
  fn()
  assertions += 1
  console.log(`  ✓ ${label}`)
}

const block = read(
  'src/renderer/src/components/chat/AssistantMessage/execution-process-block.tsx'
)

// 取值链那一段：从占位定义到 displayText 赋值结束。
// 只取**代码**这一段，别把注释也圈进来 —— 注释里提「不能回落 activeDetail」是禁止说明，不是用法。
const chainStart = block.indexOf('const runningPlaceholder')
assert.ok(chainStart >= 0, '找不到 runningPlaceholder 所在代码段')
const displayStart = block.indexOf('const displayText', chainStart)
assert.ok(displayStart > chainStart, '找不到 displayText 赋值')
// 文件在 Windows 下是 CRLF，空行得用正则找，不能写死 `\n\n`。
const blank = /\r?\n\s*\r?\n/.exec(block.slice(displayStart))
const chainEnd = blank ? displayStart + blank.index : block.length
const chain = block.slice(chainStart, chainEnd)

// ── 1. 执行中的标题只认统计，不许再回落动作文案 ──
check('displayText 取值链里不再出现 activeDetail', () => {
  assert.equal(
    chain.includes('activeDetail'),
    false,
    'activeDetail 又回到标题取值链里了 —— 极简档执行中会和输入框上方的状态条重复'
  )
  assert.ok(chain.includes('summary?.trim() ? summary'), 'summary 必须是最先取的那个')
})

// ── 2. 起步占位：统计还没有时标题不能秃 ──
// T-623（2026-12-10）把块级 `isStreaming` 拆成了 `active`，判据没变：
// 只有执行中的那块才给占位，结束态不硬塞。
check('执行中的块用固定占位兜住空标题', () => {
  assert.ok(
    /runningPlaceholder\s*=\s*active\s*\n?\s*\?\s*t\('assistantMessage\.processRunning'/.test(
      chain
    ),
    '起步占位只应在执行中出现（active 为真），文案键是 assistantMessage.processRunning'
  )
})

// ── 3. 执行中标题最左有转圈图标，且它不是按钮 ──
// T-623（2026-12-10）后挂载条件是块级 `active`（只有最后一块在跑），
// 语义没变：仍然是「执行中」，结束态不出图标。
check('执行中标题带 animate-spin 状态图标且不挂 onClick', () => {
  const iconStart = block.indexOf('{active && (')
  assert.ok(iconStart >= 0, '找不到执行中的转圈图标')
  const iconEnd = block.indexOf(')}', iconStart)
  assert.ok(iconEnd > iconStart, '转圈图标那段 JSX 没有闭合')
  const icon = block.slice(iconStart, iconEnd)
  assert.ok(icon.includes('animate-spin'), '执行中图标必须一直在转（animate-spin）')
  assert.ok(icon.includes('Loader2'), '统一用 Loader2，别换别的图标')
  assert.equal(
    icon.includes('onClick'),
    false,
    '图标是状态指示，不许做成「点一下重新执行」的按钮'
  )
})

// ── 4. 占位文案两个语言都得有 ──
check('zh / en 都有 assistantMessage.processRunning', () => {
  for (const lang of ['zh', 'en']) {
    const json = JSON.parse(read(`src/renderer/src/locales/${lang}/chat.json`)) as {
      assistantMessage?: Record<string, string>
    }
    const value = json.assistantMessage?.processRunning
    assert.ok(
      typeof value === 'string' && value.trim().length > 0,
      `${lang} 少了 assistantMessage.processRunning —— 起步那几秒标题会只剩一个箭头`
    )
  }
})

assert.ok(assertions >= 4, `守卫断言数应 ≥ 4，实际 ${assertions}`)
console.log(`process header stats guard passed (${assertions} checks)`)
