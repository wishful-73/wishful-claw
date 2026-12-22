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
 *   1. 右栏只有 aside 一层刷底，内层挂 `.right-panel-flat` 全部让开 —— 透明度是**合成量**，
 *      每层都刷 55% 会算成 1-(1-.55)³ ≈ 91%，等于没改（T-609 刀 3 踩过）；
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
const FLAT = 'right-panel-flat'
const ACTIVITY = 'src/renderer/src/components/activity/ActivityPanel.tsx'
const TIMELINE = 'src/renderer/src/components/timeline/TimelinePanel.tsx'
const PREVIEW = 'src/renderer/src/components/layout/PreviewPanel.tsx'
const RIGHT_HEADER = 'src/renderer/src/components/layout/RightPanelHeader.tsx'
const GIT_PAGE = 'src/renderer/src/components/chat/GitPage.tsx'
const SCM_SIDEBAR = 'src/renderer/src/components/chat/GitPage/ScmSidebar.tsx'

// ── 判据 1：aside 是**唯一**刷底那层，内层让开 ────────────────────────────
{
  const source = read(RIGHT_PANEL)
  const surfaced = source.split(CLASS).length - 1
  const flatted = source.split(FLAT).length - 1
  check(
    surfaced === 1,
    `${RIGHT_PANEL}：${CLASS} 应恰好 1 处（aside 外壳），实得 ${surfaced} —— 内层再刷一次就叠成 ~91% 实白`
  )
  check(flatted >= 1, `${RIGHT_PANEL}：内层内容容器要挂 ${FLAT}，否则它自己刷实底`)
  check(
    !/className="relative min-h-0 flex-1 overflow-hidden bg-background"/.test(source),
    `${RIGHT_PANEL}：内层内容容器的 bg-background 没挂 ${FLAT}`
  )
}

// ── 判据 2：活动面板的三处内容容器改挂 flat，且不得再挂 surface ──────────
{
  const source = read(SUB_AGENTS)
  const bgBackground = source.split('bg-background').length - 1
  const flatted = source.split(FLAT).length - 1
  check(
    bgBackground === flatted,
    `${SUB_AGENTS}：有 ${bgBackground} 处 bg-background 但只有 ${flatted} 处 ${FLAT}`
  )
  check(flatted >= 3, `${SUB_AGENTS}：应有 3 处（列表 / 详情 / 明细），实得 ${flatted}`)
  check(!source.includes(CLASS), `${SUB_AGENTS}：内层不得再挂 ${CLASS}，否则与 aside 叠加成实白`)
}

// ── 判据 2b：其余铺满右栏的面板根节点（活动 / 时间轴 / 预览）也要让开 ────
{
  const panels = [
    [ACTIVITY, '活动面板'],
    [TIMELINE, '时间轴面板'],
    [PREVIEW, '预览面板'],
    [RIGHT_HEADER, '右栏 tab 条'],
    [GIT_PAGE, 'Git 页'],
    [SCM_SIDEBAR, 'Git 侧栏']
  ] as const
  for (const [file, label] of panels) {
    const source = read(file)
    check(
      source.includes(FLAT),
      `${file}：${label}根节点没挂 ${FLAT}，它自己刷的底色会把右栏盖回实底`
    )
    check(!source.includes(CLASS), `${file}：${label}不得挂 ${CLASS}，铺在 aside 之上再刷一层就是叠加`)
  }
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
    /color-mix\(in srgb, var\(--card\) 40%, transparent\)/.test(body),
    `${CSS}：混色必须是 --card 40%（与左栏 30% 同一档，右栏稍实一点），实得：${body.trim()}`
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

// ── 判据 3b：左右两侧要对得上 ────────────────────────────────────────────
// 老大 2026-12-08 17:0x：「这个透明度 左右有点不对应啊」。
// 同为一对侧栏，并排看差太多就是一实一透。右栏可以比左栏实，但必须同一档（差值 ≤ 12 个点）
// —— 右栏是成排小字/表格行，比左栏密；不允许再回飙到 55%（那轮反馈就是「不对应」）。
{
  const css = read(CSS)
  const percentOf = (selector: string): number => {
    // 注释里也会出现这些类名（还带反引号），直接正则转义容易出坑；
    // 做法：从选择器首次出现处往后找第一个 `{`，且中间不得穿过一个 `*/` ——
    // 穿过就说明命中在注释里，继续往后找下一处。
    let from = 0
    let bodyStart = -1
    let percent: RegExpExecArray | null = null
    while (from < css.length) {
      const at = css.indexOf(selector, from)
      if (at === -1) break
      const brace = css.indexOf('{', at)
      const commentEnd = css.indexOf('*/', at)
      if (brace !== -1 && (commentEnd === -1 || commentEnd > brace)) {
        const body = css.slice(brace, css.indexOf('}', brace))
        const match = /var\(--card\) (\d+)%/.exec(body)
        if (match) {
          bodyStart = brace
          percent = match
          break
        }
      }
      from = at + selector.length
    }
    assert.notStrictEqual(bodyStart, -1, `${CSS}：找不到 ${selector} 的规则声明`)
    assert.ok(percent, `${CSS}：${selector} 里没读到 --card 百分比`)
    return Number(percent![1])
  }
  const left = percentOf('aside.sidebar-surface')
  const right = percentOf('body[data-wc-wallpaper] .right-panel-surface')
  check(
    right - left >= 0 && right - left <= 12,
    `${CSS}：左右侧栏差得太多（左 ${left}% / 右 ${right}%）—— 右栏只允许比左栏实 0~12 个点`
  )
  check(right < 55, `${CSS}：右栏 ${right}% 已经回到老大反馈过的 55% 那一档，不行`)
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
    // 必须是「透明」，不能是又一个百分比：aside 已经是那层底，
    // 文件树再刷 40% 就合成为 1-(.6×.6)=64% 白，老大看到的就是「没啥变化」。
    check(
      /background-color:\s*transparent/.test(body),
      `${CSS}：文件树必须 background-color: transparent（aside 已经是那层底），实得：${body.trim()}`
    )
    check(
      !/color-mix/.test(body),
      `${CSS}：文件树不得再设一个半透明色 —— 与 aside 叠加就又回到实白`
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
