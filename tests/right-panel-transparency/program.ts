/*
 * 右侧面板接入壁纸透明度（T-609）的守卫。
 *
 * ## 为什么要钉这个
 *
 * 壁纸场景下左栏（T-501）、顶栏（T-500）、中栏（T-525）都已让开，**右栏漏了**：
 * aside 挂了 `bg-background` 本会被 76% 兜底命中，但内层内容容器又刷了一遍不透明
 * `.bg-background` 并 inset 铺满 —— 等于把透明度整个盖回去。T-501 修左栏时踏过同一个坑。
 *
 * ## 这条闸防什么
 *
 * 不测观感（透得够不够只有老大能判）。它钉三件**看起来无关、但一改就坏**的事：
 *
 *   1. 每一层都挂上了 `right-panel-surface` —— 少一层就等于白改（同一条账只许记一次）；
 *   2. 新规则只在壁纸门内 —— 门关着（不装壁纸）时右栏外观必须与改动前逐字节相同；
 *   3. 混色用的是不透明的 `--card`，**不是** `--dsw-alias-bg-base` ——
 *      插件会把后者改成 `transparent`，`color-mix` 按预乘 alpha 算出来是全透（T-501 实测过）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 产物在 tests/right-panel-transparency/out/program.cjs —— 回到仓库根需要三级
const ROOT = join(__dirname, '..', '..', '..')

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

let checks = 0

function check(condition: unknown, description: string): void {
  checks += 1
  assert.ok(condition, description)
}

const CSS = 'src/renderer/src/assets/main.css'
const RIGHT_PANEL = 'src/renderer/src/components/layout/RightPanel.tsx'
const SUB_AGENTS = 'src/renderer/src/components/layout/SubAgentsPanel.tsx'
const CLASS = 'right-panel-surface'

// ── 判据 1：右栏每一层都挂上面 ──────────────────────────────────────────────
{
  const source = read(RIGHT_PANEL)
  // aside 外壳 + 内层内容容器：两处都必须挂，只改最外层等于白改。
  const hits = source.split(CLASS).length - 1
  check(
    hits >= 2,
    `${RIGHT_PANEL}：只找到 ${hits} 处 ${CLASS} —— aside 外壳与内层容器都要挂上，否则内层会把透明度盖回去`
  )
  check(
    !/className="relative min-h-0 flex-1 overflow-hidden bg-background"/.test(source),
    `${RIGHT_PANEL}：内层内容容器的 bg-background 没挂 ${CLASS}（内层刷实底 = 改了个寂寞）`
  )
}

// ── 判据 2：活动面板的三处内容容器同样挂上 ─────────────────────────────────
{
  const source = read(SUB_AGENTS)
  const bgBackground = source.split('bg-background').length - 1
  const surfaced = source.split(CLASS).length - 1
  check(
    bgBackground === surfaced,
    `${SUB_AGENTS}：有 ${bgBackground} 处 bg-background 但只有 ${surfaced} 处 ${CLASS} —— 每一处都要挂`
  )
  check(surfaced >= 3, `${SUB_AGENTS}：应有 3 处（列表 / 详情 / 明细），实得 ${surfaced}`)
}

// ── 判据 3：CSS 规则只在壁纸门内，且用不透明的 --card ───────────────────────
{
  const css = read(CSS)
  const ruleStart = css.indexOf(`.${CLASS}`)
  assert.notStrictEqual(ruleStart, -1, `${CSS}：找不到 .${CLASS} 规则 —— 结构变了，这条闸要跟着改`)

  const selectorStart = css.lastIndexOf('\n', ruleStart)
  const selector = css.slice(selectorStart, ruleStart + CLASS.length + 2).trim()
  check(
    /^body\[data-w[ce]-wallpaper\] \.right-panel-surface/.test(selector),
    `${CSS}：${CLASS} 必须挂在 body[data-wc-wallpaper] / body[data-we-wallpaper] 门内，实得选择器：${selector}`
  )

  // 取这条规则的本体（到下一个 } ）
  const bodyStart = css.indexOf('{', ruleStart)
  const body = css.slice(bodyStart, css.indexOf('}', bodyStart))

  check(
    /color-mix\(in srgb, var\(--card\) 55%, transparent\)/.test(body),
    `${CSS}：混色必须是 --card 55%（照 T-501 的口径），实得：${body.trim()}`
  )
  check(
    !/--dsw-alias-bg-base/.test(body),
    `${CSS}：不许用 --dsw-alias-bg-base 算比例 —— 插件会把它改成 transparent，color-mix 算出来是全透`
  )
  check(
    /!important/.test(body),
    `${CSS}：缺 !important 会被 dsh-chat-wallpaper 的 rgba(...,.93) !important 压回实底`
  )
}

// ── 判据 4：右栏里最常用的那块（文件树）也要让开 ───────────────────────────
{
  const css = read(CSS)
  const FILE_TREE_CLASS = 'workspace-filetree-surface--agent'
  const ruleStart = css.indexOf(`.${FILE_TREE_CLASS}`)
  assert.notStrictEqual(
    ruleStart,
    -1,
    `${CSS}：找不到 .${FILE_TREE_CLASS} —— 结构变了，这条闸要跟着改`
  )

  // 壁纸门内那一条（同一条链上靠内的层，外层透、内层实底 = 白透）
  const overlayStart = css.indexOf(`body[data-wc-wallpaper] .${FILE_TREE_CLASS}`)
  check(
    overlayStart !== -1,
    `${CSS}：.${FILE_TREE_CLASS} 没补壁纸门内的规则 —— 文件树会自己刷实底，把右栏的 55% 整个盖回去`
  )
  if (overlayStart !== -1) {
    const bodyStart = css.indexOf('{', overlayStart)
    const body = css.slice(bodyStart, css.indexOf('}', bodyStart))
    check(
      /color-mix\(in srgb, var\(--card\) 55%, transparent\)/.test(body),
      `${CSS}：文件树的混色必须与右栏同源（--card 55%），实得：${body.trim()}`
    )
    check(/!important/.test(body), `${CSS}：文件树那条也要 !important，否则压不住 --agent-files-panel`)
  }

  // 底层的 token 本身必须仍是不透明色 —— 它同时被「会话里的文件树」用着，
  // 改成带 alpha 的会把那边一起弄透（那是另一个场景，不归这条单管）。
  const tokenLine = css.split('\n').find((line) => /--agent-files-panel:\s*#/.test(line))
  check(
    tokenLine !== undefined,
    `${CSS}：--agent-files-panel 应仍是纯 #rrggbb —— 若改成带 alpha 的色值，会话里的文件树也会跟着透`
  )
}

console.log(`ok 右栏壁纸透明度闸：${checks} 条断言通过`)
