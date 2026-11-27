// T-383 刀 1 — 主题运行时与 presenter 的契约测试。
//
// 钉的是四件容易在后续刀里被改坏的事：
// 1. 没有覆盖时，解析结果必须与基线**逐值相同**（否则合入即视觉回归）；
// 2. 覆盖单位是单个 token，不是整套预设；
// 3. 缺当前明暗档位的 token **不许**被写成空值（会把元素弄透明）；
// 4. presenter 只撤自己写过的 key，不盲删别人的变量。

import assert from 'node:assert/strict'
import {
  clearOverrides,
  getAllOverrides,
  getOverrides,
  getThemeSnapshot,
  overrideTokens,
  replaceAllOverrides,
  resetThemeRuntimeForTests,
  resolveThemeVars,
  subscribe
} from '../../src/renderer/src/lib/theme/runtime'
import {
  createThemePresenter,
  type ThemePresenterOptions,
  type ThemeStyleTarget
} from '../../src/renderer/src/lib/theme/presenter'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

// ── 1. 无覆盖 === 基线 ────────────────────────────────────────────────
{
  resetThemeRuntimeForTests()
  const base = { '--background': '#ffffff', '--foreground': '#111111' }
  const dark = resolveThemeVars(base, 'dark')
  eq(dark['--background'], '#ffffff', '无覆盖时浅色 token 原样返回')
  eq(dark['--foreground'], '#111111', '无覆盖时深色 token 原样返回')
  eq(Object.keys(dark).length, 2, '无覆盖时不凭空多出 token')

  // 返回值是副本：改结果不许污染基线
  dark['--background'] = '#000000'
  eq(base['--background'], '#ffffff', 'resolve 返回副本，不写穿基线')
}

// ── 2. 单 token 覆盖 ─────────────────────────────────────────────────
{
  resetThemeRuntimeForTests()
  const base = { '--background': '#ffffff', '--foreground': '#111111' }
  overrideTokens('plugin:skin', { '--background': '#ff0000' })
  const vars = resolveThemeVars(base, 'light')
  eq(vars['--background'], '#ff0000', '被覆盖的 token 取覆盖值')
  eq(vars['--foreground'], '#111111', '未被覆盖的 token 保持基线')
}

// ── 3. 后设置者胜 + 重复 override 刷新顺序 ───────────────────────────
{
  resetThemeRuntimeForTests()
  const base = { '--background': '#ffffff' }
  overrideTokens('a', { '--background': '#111111' })
  eq(resolveThemeVars(base, 'light')['--background'], '#111111', 'a 覆盖生效')

  overrideTokens('b', { '--background': '#222222' })
  eq(resolveThemeVars(base, 'light')['--background'], '#222222', 'b 更晚设置，b 胜')

  overrideTokens('a', { '--background': '#333333' })
  eq(resolveThemeVars(base, 'light')['--background'], '#333333', 'a 重新设置后序位刷新，a 胜')

  const sources = getThemeSnapshot().sources.map((s) => s.source)
  eq(sources.join(','), 'b,a', '快照按 seq 升序')

  clearOverrides('a')
  eq(resolveThemeVars(base, 'light')['--background'], '#222222', '清掉 a 后回落到 b')
  clearOverrides('b')
  eq(resolveThemeVars(base, 'light')['--background'], '#ffffff', '全清后回基线')
}

// ── 4. 明暗两档 ─────────────────────────────────────────────────────
{
  resetThemeRuntimeForTests()
  const base = { '--background': '#ffffff' }
  overrideTokens('plugin:skin', { '--background': { light: '#eeeeee', dark: '#101010' } })
  eq(resolveThemeVars(base, 'light')['--background'], '#eeeeee', 'light 档取 light 值')
  eq(resolveThemeVars(base, 'dark')['--background'], '#101010', 'dark 档取 dark 值')
}

// ── 5. 缺档不许写成空 ───────────────────────────────────────────────
{
  resetThemeRuntimeForTests()
  const base = { '--background': '#ffffff', '--border': '#cccccc' }
  overrideTokens('plugin:partial', {
    '--background': { light: '#eeeeee' } as unknown as Record<'light' | 'dark', string>,
    '--border': ''
  })
  const dark = resolveThemeVars(base, 'dark')
  eq(dark['--background'], '#ffffff', '缺 dark 档时回落基线，不写空')
  eq(dark['--border'], '#cccccc', '空字符串覆盖被忽略')
}

// ── 6. 参数校验 + 清除语义 ───────────────────────────────────────────
{
  resetThemeRuntimeForTests()
  assert.throws(() => overrideTokens('', {}), /source 不能为空/, '空 source 应抛错')
  assert.throws(
    () => overrideTokens('x', { background: '#fff' }),
    /必须带 -- 前缀/,
    '不带 -- 前缀的 token 应抛错'
  )
  checks += 2

  overrideTokens('x', { '--a': '#fff' })
  eq(getOverrides('x')?.['--a'], '#fff', 'getOverrides 读到值')
  overrideTokens('x', {})
  eq(getOverrides('x'), null, '传空对象等价于清除')
}

// ── 7. 订阅：收到通知，取消后不再收 ─────────────────────────────────
{
  resetThemeRuntimeForTests()
  let hits = 0
  let lastSources = ''
  const off = subscribe((snap) => {
    hits++
    lastSources = snap.sources.map((s) => s.source).join(',')
  })
  overrideTokens('p1', { '--a': '#fff' })
  eq(hits, 1, 'override 触发一次通知')
  eq(lastSources, 'p1', '通知里带来源')
  clearOverrides('p1')
  eq(hits, 2, '清除也触发通知')
  clearOverrides('p1')
  eq(hits, 2, '清除不存在的来源不发通知')
  off()
  overrideTokens('p2', { '--a': '#000' })
  eq(hits, 2, '取消订阅后不再收到')
}

// ── 8. 整组替换（跨窗口镜像语义）─────────────────────────────
{
  resetThemeRuntimeForTests()
  const base = { '--background': '#ffffff' }

  overrideTokens('plugin:a', { '--background': '#aaaaaa' })
  overrideTokens('plugin:b', { '--border': '#bbbbbb' })
  const mirror = getAllOverrides()
  eq(mirror.map((m) => m.source).join(','), 'plugin:a,plugin:b', 'getAllOverrides 按 seq 升序')

  // 对端只剩 a：本地多出来的 b 必须消失
  replaceAllOverrides([{ source: 'plugin:a', tokens: { '--background': '#cccccc' } }])
  eq(getOverrides('plugin:b'), null, '整组替换会删掉对端已撤掉的来源')
  eq(resolveThemeVars(base, 'light')['--background'], '#cccccc', '整组替换后取新值')

  // 对端全空：本地清空
  replaceAllOverrides([])
  eq(getThemeSnapshot().sources.length, 0, '空快照清空全部层')
  eq(resolveThemeVars(base, 'light')['--background'], '#ffffff', '清空后回基线')
}

// ── 9. presenter：写入 / 收敛 / 撤干净 ──────────────────────────────
function makeFakeRoot(): ThemeStyleTarget & { written: Map<string, string> } {
  const written = new Map<string, string>()
  return {
    written,
    style: {
      setProperty(name: string, value: string) {
        written.set(name, value)
      },
      removeProperty(name: string) {
        written.delete(name)
      }
    }
  }
}

{
  const root = makeFakeRoot()
  const presenter = createThemePresenter(root)

  presenter.apply({ '--background': '#fff', '--foreground': '#000' }, 'light')
  eq(root.written.get('--background'), '#fff', 'presenter 写入 token')
  eq(root.written.get('color-scheme'), 'light', 'presenter 写 color-scheme')
  eq(presenter.getAppliedKeys().sort().join(','), '--background,--foreground', '记账两个 key')

  presenter.apply({ '--background': '#eee' }, 'dark')
  eq(root.written.get('--background'), '#eee', '第二轮覆盖同 key')
  eq(root.written.has('--foreground'), false, '这轮不再出现的 key 被撤掉')
  eq(root.written.get('color-scheme'), 'dark', 'color-scheme 跟随模式')

  presenter.dispose()
  eq(root.written.size, 0, 'dispose 后不剩任何 key（含 color-scheme）')
  eq(presenter.getAppliedKeys().length, 0, 'dispose 后记账清空')
}

// ── 9. presenter：不动别人的变量 ────────────────────────────────────
{
  const root = makeFakeRoot()
  root.style.setProperty('--app-background', '#123456')
  const presenter = createThemePresenter(root)
  presenter.apply({ '--background': '#fff' }, 'light')
  presenter.dispose()
  eq(root.written.get('--app-background'), '#123456', 'presenter 不误伤 --app-background')
}

// ── 10. presenter：meta theme-color ─────────────────────────────────
{
  const appended: Array<{ attrs: Record<string, string>; isConnected: boolean }> = []
  const metaEl = {
    attrs: {} as Record<string, string>,
    isConnected: true,
    setAttribute(key: string, value: string) {
      this.attrs[key] = value
    },
    remove() {
      this.isConnected = false
    }
  }
  let created = false
  const fakeDoc = {
    head: {
      appendChild(el: unknown) {
        appended.push(el as (typeof appended)[number])
      }
    },
    querySelector() {
      return created ? (metaEl as unknown as HTMLMetaElement) : null
    },
    createElement() {
      created = true
      return metaEl
    }
  }
  const options: ThemePresenterOptions = { ownerDocument: fakeDoc as unknown as Document }
  const root = makeFakeRoot()
  const presenter = createThemePresenter(root, options)

  presenter.apply({ '--background': '#abcdef' }, 'light')
  eq(appended.length, 1, '首次 apply 创建一个 meta')
  eq(metaEl.attrs['name'], 'theme-color', 'meta 的 name 正确')
  eq(metaEl.attrs['content'], '#abcdef', 'meta content 取背景色')

  presenter.apply({ '--background': 'oklch(0.7 0.1 200)' }, 'light')
  eq(metaEl.attrs['content'], '#abcdef', '无法直接解析的颜色不写入 meta')

  presenter.apply({ '--background': '#111111' }, 'dark')
  eq(appended.length, 1, '重复 apply 不重复创建 meta')
  eq(metaEl.attrs['content'], '#111111', 'meta 跟随新背景色')

  presenter.dispose()
  eq(metaEl.isConnected, false, 'dispose 移除 meta')
}

resetThemeRuntimeForTests()
console.log(`theme-runtime: ${checks} 项检查通过`)
