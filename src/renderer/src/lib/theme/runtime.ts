/**
 * T-383 刀 1 — 主题运行时：token override 层。
 *
 * 为什么要有这一层：现在「换皮肤」只能换整套预设（`PRESET_DEFINITIONS` 是编译期常量），
 * 第三方插件想改一个颜色就必须替换整套，等于把我们的配色全推平重写。
 * dsh 的做法是把「基线预设」和「插件覆盖」分成两层，覆盖按 token 逐个胜出 ——
 * 插件只声明它关心的那几个 token，没声明的继续用基线。
 *
 * 本刀只新增：不接管任何现有调用方（`applyThemePresetCssVars` 照旧），
 * 所以合入后视觉零变化，`resolveThemeVars` 在无 override 时与原行为逐值相同。
 *
 * 语义（写死，后续刀不要再改）：
 * 1. 覆盖单位是**单个 token**，不是整套预设；
 * 2. 同 token 多处覆盖时，**最近一次设置的那个来源**胜出（`seq` 越大越新）；
 * 3. 每个 token 可给两档 `{ light, dark }`，也可给单值字符串（两档同值）；
 * 4. 给了对象但缺当前档位的，**不覆盖**（回落基线），而不是写空值 ——
 *    写空值会让没配 dark 的插件在暗色下把元素弄成透明。
 */

import type { AppThemeMode } from '../theme-presets/types'

/** 一个 token 的覆盖值：单值（两档同值）或按明暗两档分别给。 */
export type ThemeTokenValue = string | Record<AppThemeMode, string>

/** token 名 → 覆盖值。token 名必须带 `--` 前缀，与 CSS 变量同名。 */
export type ThemeTokenSet = Record<string, ThemeTokenValue>

/** 覆盖来源。约定的取值：`builtin` / `settings` / `plugin:<id>`。 */
export type ThemeSource = string

export interface ThemeOverrideSnapshot {
  /** 当前所有覆盖来源，按 `seq` 升序（旧 → 新）。 */
  sources: Array<{ source: ThemeSource; seq: number; tokenCount: number }>
}

interface OverrideLayer {
  source: ThemeSource
  seq: number
  tokens: ThemeTokenSet
}

const layers = new Map<ThemeSource, OverrideLayer>()
const listeners = new Set<(snapshot: ThemeOverrideSnapshot) => void>()
let seqCounter = 0

function snapshot(): ThemeOverrideSnapshot {
  return {
    sources: Array.from(layers.values())
      .sort((a, b) => a.seq - b.seq)
      .map((layer) => ({
        source: layer.source,
        seq: layer.seq,
        tokenCount: Object.keys(layer.tokens).length
      }))
  }
}

function emit(): void {
  const current = snapshot()
  for (const listener of listeners) {
    try {
      listener(current)
    } catch {
      // 订阅方自己炸掉不该影响其它订阅方，也不该让主题变更失败
    }
  }
}

function isTokenModePair(value: ThemeTokenValue): value is Record<AppThemeMode, string> {
  return typeof value === 'object' && value !== null
}

/**
 * 设置某个来源的覆盖。同一来源重复调用是**替换**（不是累加），
 * 且 `seq` 刷新 —— 语义是「这个来源刚刚改了口径」。
 * 传 `{}` 等价于清除该来源（走 `clearOverrides` 更明确）。
 */
export function overrideTokens(source: ThemeSource, tokens: ThemeTokenSet): void {
  if (!source) throw new Error('overrideTokens: source 不能为空')
  const keys = Object.keys(tokens)
  if (keys.length === 0) {
    clearOverrides(source)
    return
  }
  for (const key of keys) {
    if (!key.startsWith('--')) {
      throw new Error(`overrideTokens: token 名必须带 -- 前缀，收到 ${key}`)
    }
  }
  seqCounter += 1
  layers.set(source, { source, seq: seqCounter, tokens: { ...tokens } })
  emit()
}

/** 撤掉某来源的全部覆盖。来源不存在时是 no-op（卸载路径可以无脑调用）。 */
export function clearOverrides(source: ThemeSource): void {
  if (!layers.delete(source)) return
  emit()
}

/** 读某来源当前的覆盖；没有则返回 `null`。 */
export function getOverrides(source: ThemeSource): ThemeTokenSet | null {
  const layer = layers.get(source)
  return layer ? { ...layer.tokens } : null
}

/** 全部覆盖层（含 token 内容），按 `seq` 升序。跨窗口镜像用。 */
export function getAllOverrides(): Array<{ source: ThemeSource; tokens: ThemeTokenSet }> {
  return Array.from(layers.values())
    .sort((a, b) => a.seq - b.seq)
    .map((layer) => ({ source: layer.source, tokens: { ...layer.tokens } }))
}

/**
 * 用一份外部快照**整组替换**本地覆盖层。
 *
 * 语义是「以对方为准」，不是合并 —— 跨窗口镜像必须这样，否则对面撤掉的皮肤
 * 会在本地残留下来（合并只能看见「有」，看不见「没了」）。
 */
export function replaceAllOverrides(
  entries: Array<{ source: ThemeSource; tokens: ThemeTokenSet }>
): void {
  let changed = false
  const nextSources = new Set(entries.map((entry) => entry.source))
  for (const source of Array.from(layers.keys())) {
    if (!nextSources.has(source)) {
      layers.delete(source)
      changed = true
    }
  }
  for (const entry of entries) {
    if (!entry.source) continue
    seqCounter += 1
    layers.set(entry.source, { source: entry.source, seq: seqCounter, tokens: { ...entry.tokens } })
    changed = true
  }
  if (changed) emit()
}

/** 当前所有来源快照（面板/诊断用）。 */
export function getThemeSnapshot(): ThemeOverrideSnapshot {
  return snapshot()
}

/** 订阅覆盖变化，返回取消订阅函数。 */
export function subscribe(listener: (snapshot: ThemeOverrideSnapshot) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 把基线 token 与所有覆盖层解析成最终的「token 名 → CSS 值」。
 *
 * 步骤刻意保持朴素（基线 → 逐层按 `seq` 升序覆盖），因为这一层会被每一帧主题重放调用，
 * 任何缓存都要额外处理失效，收益不值。
 */
export function resolveThemeVars(
  base: Record<string, string>,
  mode: AppThemeMode
): Record<string, string> {
  const resolved: Record<string, string> = { ...base }
  const ordered = Array.from(layers.values()).sort((a, b) => a.seq - b.seq)
  for (const layer of ordered) {
    for (const [token, value] of Object.entries(layer.tokens)) {
      if (isTokenModePair(value)) {
        const modeValue = value[mode]
        // 缺当前档位 = 不覆盖（见文件头第 4 条）
        if (typeof modeValue === 'string' && modeValue.length > 0) {
          resolved[token] = modeValue
        }
        continue
      }
      if (typeof value === 'string' && value.length > 0) {
        resolved[token] = value
      }
    }
  }
  return resolved
}

/** 仅供测试：把所有状态复位，避免套件之间互相污染。 */
export function resetThemeRuntimeForTests(): void {
  layers.clear()
  listeners.clear()
  seqCounter = 0
}
