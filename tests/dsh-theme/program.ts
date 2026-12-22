/*
 * T-430 回归：dsh 的 `theme` 客户端服务 + `ctx.on('theme/change')` 接线。
 *
 * 钉四件事：
 *   1. 快照形状与官方一致（preference / fontSize / active / themes / revision）；
 *   2. 三处变化都涨 revision 并真的发 `theme/change`（偏好/预设、覆盖层、系统配色翻转）；
 *   3. `setTheme` 只认内置偏好与已注册预设，其余当场抛人话，不静默吞；
 *   4. 门面：`ctx.theme` 放开服务成员、`overrideTokens` 仍强制换 source、
 *      `ctx.on` 名单内真接线（卸载后监听归零），名单外能装不会响。
 */

import assert from 'node:assert/strict'

import { guardContext, type GuardEnvironment } from '../../src/renderer/src/lib/extensions/guard'
import {
  countDshClientEventListeners,
  emitDshClientEvent,
  onDshClientEvent,
  resetDshClientEventsForTests
} from '../../src/renderer/src/lib/extensions/client-events'
import {
  createDshThemeService,
  type DshThemePort,
  type DshThemePreference
} from '../../src/renderer/src/lib/theme/dsh-theme-service'
import { getOverrides, resetThemeRuntimeForTests } from '../../src/renderer/src/lib/theme/runtime'
import {
  APP_THEME_PRESETS,
  composePresetVars,
  getTerminalTheme,
  getThemePresetDefinition
} from '../../src/renderer/src/lib/theme-presets'
import { migrateSettings } from '../../src/renderer/src/stores/settings-store-migrate'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

function throws(fn: () => unknown, message: string): string {
  checks++
  try {
    fn()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error(`应当抛错但没有：${message}`)
}

/** 假端口：把 settings-store 换成一张可控的状态表。 */
function fakePort(
  init: { preference?: string; preset?: string; accent?: string; dark?: boolean } = {}
): {
  port: DshThemePort
  writes: Array<{ theme?: DshThemePreference; themePreset?: string }>
  setPreference: (value: string) => void
  setPreset: (value: string) => void
  setAccent: (value: string) => void
  flipSystem: (dark: boolean) => void
} {
  const state = {
    preference: init.preference ?? 'system',
    preset: init.preset ?? 'studio',
    accent: init.accent ?? 'blue',
    dark: init.dark ?? false
  }
  const writes: Array<{ theme?: DshThemePreference; themePreset?: string }> = []
  const preferenceListeners = new Set<() => void>()
  const systemListeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of Array.from(preferenceListeners)) listener()
  }

  return {
    writes,
    setPreference: (value: string): void => {
      // 真实 store 同值不通知（`state.theme !== previous.theme`），假端口必须同口径。
      if (state.preference === value) return
      state.preference = value
      notify()
    },
    setPreset: (value: string): void => {
      if (state.preset === value) return
      state.preset = value
      notify()
    },
    setAccent: (value: string): void => {
      if (state.accent === value) return
      state.accent = value
      notify()
    },
    flipSystem: (dark: boolean): void => {
      state.dark = dark
      for (const listener of Array.from(systemListeners)) listener()
    },
    port: {
      readPreference: () => state.preference,
      readPreset: () => state.preset,
      readAccent: () => state.accent,
      write: (patch) => {
        writes.push(patch)
        if (patch.theme !== undefined) state.preference = patch.theme
        if (patch.themePreset !== undefined) state.preset = patch.themePreset
        notify()
      },
      subscribe: (listener) => {
        preferenceListeners.add(listener)
        return () => {
          preferenceListeners.delete(listener)
        }
      },
      prefersDark: () => state.dark,
      onSystemSchemeChange: (listener) => {
        systemListeners.add(listener)
        return () => {
          systemListeners.delete(listener)
        }
      }
    }
  }
}

function fresh(): void {
  resetThemeRuntimeForTests()
  resetDshClientEventsForTests()
}

// ── 1. 快照形状与解析 ────────────────────────────────────────────────
{
  fresh()
  const fake = fakePort({ preference: 'system', preset: 'ocean', dark: false })
  const theme = createDshThemeService(fake.port)
  const snapshot = theme.getTheme()

  eq(Object.keys(snapshot).sort().join(','), 'active,fontSize,preference,revision,themes', '快照五个键齐')
  eq(snapshot.preference, 'system', 'preference 原样透出（含 system）')
  eq(snapshot.active.id, 'ocean', 'active 取当前预设')
  eq(snapshot.active.colorScheme, 'light', 'system + 系统浅色 → 解析成 light')
  eq(snapshot.revision, 0, '首次读取 revision 从 0 起')
  eq(snapshot.fontSize, 14, '字号对齐 dsh 默认 14px')
  eq(Object.keys(snapshot.active.tokens).length > 0, true, 'active.tokens 非空（基线折叠进来）')
  const ids = snapshot.themes.map((item) => item.id)
  eq(ids.includes('light'), true, 'themes 含内置 light')
  eq(ids.includes('dark'), true, 'themes 含内置 dark')
  eq(ids.includes('studio'), true, 'themes 含我们的预设')
}

// ── 1b. 快照引用稳定（useSyncExternalStore 的硬要求）───────────────
{
  fresh()
  const fake = fakePort({ preference: 'system', preset: 'ocean', dark: false })
  const theme = createDshThemeService(fake.port)

  const first = theme.getTheme()
  const second = theme.getTheme()
  eq(first === second, true, '同一状态调两次 getTheme() 返回同一个对象')
  eq(first.active === second.active, true, 'active 也是同一个引用')
  eq(first.themes === second.themes, true, 'themes 也是同一个引用')

  // 市场插件的 themeStore 就是 `getSnapshot: () => ctx.theme.getTheme()`，
  // 引用一旦每次新建，useSyncExternalStore 就判定每帧都变 → 无限重渲染。
  fake.setPreference('dark')
  const changed = theme.getTheme()
  eq(changed === first, false, '真变了就给新引用')
  eq(changed.preference, 'dark', '新快照带新值')
  eq(theme.getTheme() === changed, true, '新状态再调仍是同一个引用')
}

// ── 1c. 强调色（T-673）：accent 变化改变 --primary 且涨 revision ──────
{
  fresh()
  const fake = fakePort({ preference: 'light', preset: 'studio', accent: 'blue' })
  const theme = createDshThemeService(fake.port)

  const before = theme.getTheme()
  eq(before.revision, 0, '初始 revision 为 0')
  eq(before.active.tokens['--primary'], '#3558e8', 'blue seed 的 light --primary')

  const seen: number[] = []
  const off = onDshClientEvent('theme/change', (payload) => {
    seen.push((payload as { revision: number }).revision)
  })
  fake.setAccent('violet')
  const after = theme.getTheme()
  eq(after.active.tokens['--primary'], '#6d3fd1', 'accent 变化后 --primary 跟着变')
  eq(after.active.tokens['--ring'], '#a78bfa', 'accent 变化后 --ring 跟着变')
  eq(after.revision, 1, 'accent 变化涨 revision')
  eq(seen.length, 1, 'accent 变化发一次 theme/change')
  eq(after === before, false, 'accent 变化后给新快照引用')

  const studioBlue = after.themes.find((item) => item.id === 'studio')
  eq(studioBlue?.tokens['--primary'], '#6d3fd1', 'themes 里的预设也按当前 accent 合成')

  // 覆盖层仍优先于 accent 层。
  theme.overrideTokens('plugin:skin', { '--primary': '#123456' })
  eq(theme.getTheme().active.tokens['--primary'], '#123456', '插件覆盖层盖在 accent 层之上')
  off()
}

// ── 2. 覆盖层变化 → revision 涨 + theme/change ───────────────────────
{
  fresh()
  const fake = fakePort()
  const theme = createDshThemeService(fake.port)
  theme.getTheme()

  const seen: Array<{ revision: number; preference: string }> = []
  const off = onDshClientEvent('theme/change', (payload) => {
    const snapshot = payload as { revision: number; preference: string }
    seen.push({ revision: snapshot.revision, preference: snapshot.preference })
  })

  theme.overrideTokens('plugin:skin', { '--dsw-alias-bg-base': '#123456' })
  eq(seen.length, 1, '覆盖层变化发一次 theme/change')
  eq(seen[0].revision, 1, 'revision 单调 +1')
  eq(getOverrides('plugin:skin')?.['--dsw-alias-bg-base'], '#123456', '覆盖落到 runtime 层')

  fake.setPreference('dark')
  eq(seen.length, 2, '偏好变化再发一次')
  eq(seen[1].preference, 'dark', '事件载荷是变更后的快照')

  fake.setPreference('dark')
  eq(seen.length, 2, '同值重复写不发事件')

  off()
  eq(countDshClientEventListeners('theme/change'), 0, '取消订阅后监听清零')
}

// ── 3. 系统配色翻转只影响 system 偏好 ────────────────────────────────
{
  fresh()
  const fake = fakePort({ preference: 'system', dark: false })
  const theme = createDshThemeService(fake.port)
  eq(theme.getTheme().active.colorScheme, 'light', '系统浅色 → light')

  fake.flipSystem(true)
  const dark = theme.getTheme()
  eq(dark.active.colorScheme, 'dark', '系统深色 → dark')
  eq(dark.revision, 1, 'system 下翻转涨 revision')

  fake.setPreference('light')
  const before = theme.getTheme().revision
  fake.flipSystem(false)
  eq(theme.getTheme().revision, before, '固定 light 时系统翻转不涨 revision')
  eq(theme.getTheme().active.colorScheme, 'light', '固定 light 时仍是 light')
}

// ── 4. setTheme 只认偏好与已注册预设 ─────────────────────────────────
{
  fresh()
  const fake = fakePort({ preference: 'system', preset: 'studio' })
  const theme = createDshThemeService(fake.port)

  theme.setTheme('dark')
  eq(fake.writes.at(-1)?.theme, 'dark', 'setTheme(内置偏好) 写 theme')
  theme.setTheme('graphite')
  eq(fake.writes.at(-1)?.themePreset, 'graphite', 'setTheme(预设 id) 写 themePreset')

  const message = throws(() => theme.setTheme('neon-love'), '未注册的 id 应当抛')
  eq(message.includes('neon-love'), true, '报错里点名那个 id')
  eq(message.includes('graphite'), true, '报错里列出可用预设')
  eq(fake.writes.length, 2, '抛错时没有写任何设置')
}

// ── 5. 门面：主题服务成员放行 + overrideTokens 换 source ─────────────
{
  fresh()
  const fake = fakePort()
  const theme = createDshThemeService(fake.port)

  const failures: Error[] = []
  const env: GuardEnvironment = {
    pluginId: 'demo',
    injected: ['theme'],
    resolve: () => undefined,
    reportFailure: (error) => failures.push(error),
    theme
  }
  const ctx = guardContext(env)

  const snapshot = (ctx.theme as { getTheme: () => { preference: string } }).getTheme()
  eq(snapshot.preference, 'system', 'ctx.theme.getTheme() 可调')
  eq((ctx.theme as { exportInspectTokens: () => unknown[] }).exportInspectTokens().length, 0, 'exportInspectTokens 如实返回空表')

  ;(ctx.theme as { overrideTokens: (s: string, t: Record<string, unknown>) => unknown }).overrideTokens('mine', {
    '--dsw-alias-bg-base': '#abcdef'
  })
  eq(getOverrides('demo')?.['--dsw-alias-bg-base'], '#abcdef', 'source 被强制换成 pluginId')
  eq(getOverrides('mine'), null, '插件自称的 source 不生效')

  const message = throws(() => (ctx.theme as { exposeMe: unknown }).exposeMe, '未实现成员应当抛')
  eq(message.includes('ctx.theme.exposeMe'), true, '报错点名那个成员')
  eq(failures.length > 0, true, '拒绝上报到账本')

  // T-433：反射键不抛 —— React 19 dev 的 logComponentEffect 会摸这些键，
  // 抛在 commit 阶段会把整棵子树更新打断（弹窗点不动的真凶）。
  const reflected = ctx.theme as Record<string, unknown>
  eq(reflected['$$typeof'], undefined, 'ctx.theme.$$typeof 返回 undefined 而不是抛')
  eq(reflected.then, undefined, 'ctx.theme.then 返回 undefined（否则 await ctx.theme 会炸）')
  eq(typeof reflected.toString, 'function', 'toString 照常可读，不拦')
  eq((ctx as Record<string, unknown>)['$$typeof'], undefined, 'ctx.$$typeof 同样不抛')
  eq((ctx as Record<string, unknown>).then, undefined, 'ctx.then 返回 undefined')
  const business = throws(() => (ctx.theme as { whatever: unknown }).whatever, '业务键仍抛（纪律不回退）')
  eq(business.includes('不在主题面里'), true, '业务键报错文案保持不变')
}

// ── 6. 门面：ctx.on 名单内真接线，名单外能装不会响 ────────────────────
{
  fresh()
  const theme = createDshThemeService(fakePort().port)
  const env: GuardEnvironment = {
    pluginId: 'demo',
    injected: [],
    resolve: () => undefined,
    reportFailure: () => undefined,
    theme
  }
  const ctx = guardContext(env)
  const on = ctx.on as (name: string, listener: (payload: unknown) => void) => () => void

  const hits: unknown[] = []
  const off = on('theme/change', (payload) => hits.push(payload))
  eq(countDshClientEventListeners('theme/change'), 1, 'theme/change 真接线')
  emitDshClientEvent('theme/change', { revision: 7 })
  eq(hits.length, 1, '事件到达监听方')
  off()
  eq(countDshClientEventListeners('theme/change'), 0, 'disposer 生效')

  const once = ctx.once as (name: string, listener: (payload: unknown) => void) => () => void
  let onceHits = 0
  once('theme/change', () => {
    onceHits += 1
  })
  emitDshClientEvent('theme/change', {})
  emitDshClientEvent('theme/change', {})
  eq(onceHits, 1, 'once 只响一次')
  eq(countDshClientEventListeners('theme/change'), 0, 'once 响过自己摘掉')

  const noop = on('session/change', () => undefined)
  eq(typeof noop, 'function', '名单外仍返回 disposer（插件不会因为返回值是 undefined 崩）')
  emitDshClientEvent('session/change', {})
  eq(countDshClientEventListeners('session/change'), 0, '名单外的事件不会被真订阅')

  const message = throws(
    () => (ctx.on as (name: string, listener: unknown) => unknown)('theme/change', 'not-a-function'),
    'listener 不是函数应当抛'
  )
  eq(message.includes('listener 必须是函数'), true, '报错说清是 listener 的问题')
}

// ── 7. 设置迁移（T-673）：升版本不重置已选预设，themeAccent 缺省 / 非法回落 blue ──
{
  const kept = migrateSettings({ themePreset: 'forest', themeAccent: 'rose' }, 43)
  eq(kept.themePreset, 'forest', '升版本迁移保留已选预设')
  eq(kept.themeAccent, 'rose', '合法 themeAccent 原样保留')

  const missing = migrateSettings({ themePreset: 'forest' }, 43)
  eq(missing.themePreset, 'forest', '老档案缺 themeAccent 时不重置预设')
  eq(missing.themeAccent, 'blue', '缺 themeAccent 默认 blue')

  const invalid = migrateSettings({ themePreset: 'nope', themeAccent: 'nope' }, 43)
  eq(invalid.themePreset, 'studio', '非法 themePreset 回落默认 studio')
  eq(invalid.themeAccent, 'blue', '非法 themeAccent 回落默认 blue')
}

// ── 8. 合成层（T-673）：预设不含 accent 键、accent 在后、非 studio 不串味、终端 16 色不跟 accent ──
{
  const accentKeys = [
    '--primary',
    '--primary-foreground',
    '--ring',
    '--accent',
    '--accent-foreground',
    '--chart-1',
    '--chart-2',
    '--chart-3',
    '--chart-4',
    '--chart-5',
    '--sidebar-primary',
    '--sidebar-primary-foreground',
    '--sidebar-ring'
  ]
  const collisions: string[] = []
  for (const preset of APP_THEME_PRESETS) {
    for (const mode of ['light', 'dark'] as const) {
      for (const key of accentKeys) {
        if (Object.prototype.hasOwnProperty.call(preset.cssVars[mode], key)) {
          collisions.push(`${preset.id}.${mode}.${key}`)
        }
      }
    }
  }
  eq(collisions.join(','), '', '六套预设中性层不含 accent 层 token')

  const forestRose = composePresetVars('forest', 'rose', 'dark')
  const studioRose = composePresetVars('studio', 'rose', 'dark')
  eq(forestRose['--primary'], studioRose['--primary'], '非 studio 预设也走 accent 层')
  eq(
    forestRose['--background'],
    getThemePresetDefinition('forest').cssVars.dark['--background'],
    '换 accent 不动中性层背景'
  )
  eq(
    composePresetVars('studio', 'not-an-accent' as never, 'light')['--primary'],
    '#3558e8',
    '非法 accent 合成回落 blue'
  )

  for (const mode of ['light', 'dark'] as const) {
    for (const preset of APP_THEME_PRESETS) {
      const base = getThemePresetDefinition(preset.id).terminal[mode]
      const blue = getTerminalTheme(preset.id, mode, 'blue')
      const rose = getTerminalTheme(preset.id, mode, 'rose')
      eq(rose.black, base.black, `${preset.id}.${mode} 终端 ANSI 黑不跟 accent`)
      eq(rose.background, base.background, `${preset.id}.${mode} 终端背景不跟 accent`)
      eq(
        blue.cursor,
        composePresetVars('studio', 'blue', mode)['--primary'],
        `${preset.id}.${mode} 终端 cursor 跟 accent`
      )
      eq(rose.cursor === blue.cursor, false, `${preset.id}.${mode} 换 accent 终端 cursor 变`)
      eq(
        rose.selectionBackground === blue.selectionBackground,
        false,
        `${preset.id}.${mode} 换 accent 终端选区变`
      )
      eq(getTerminalTheme(preset.id, mode, 'blue') === blue, true, `${preset.id}.${mode} 终端主题按 key 缓存`)
    }
  }
}

console.log(`dsh-theme: ${checks} 项断言通过`)
