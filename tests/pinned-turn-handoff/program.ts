// T-624 — 顶部吸顶副本的判据（到顶时机 / 行身份 / 原文藏不藏）。
//
// 老大原话（2026-12-09 16:06）：
//   「624 如果能做到刚接近顶部，原有消息就暂时隐藏 然后直接出现吸顶效果么」
//
// 本套件钉的是判据，不是观感：
//   1. 原文**顶边**碰到容器上沿就出副本 —— 旧判据等底边越过，中间那几百毫秒是「消息没了、吸顶没来」；
//   2. 整条还整整齐齐在下面 → 不出副本（不许提前顶上）；
//   3. 容差 1px：亚像素抖动不许来回翻；
//   4. 行身份按 `originMessageId` 认 —— 压缩切出来的片段 `displayId` 是片段 id，比 `key` 永远找不到；
//   5. 找不到那一行时不许当成「可见」；6. 副本出现后原文藏起来且**不动高度**；
//   7. 源码守卫：`useMessageListScroll` 不许再自己写 `bottom <=`，`VirtualListContent` 不许覆盖 height。
//
// 为什么必须锁：这条判据本机永远看不出坏 —— 消息短、没有压缩时，`key` 恰好等于消息 id，
// 旧实现「看起来是对的」；只有被压缩卡片切开过、或消息很长时才露馅。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  PINNED_OVERLAY_EDGE_TOLERANCE_PX,
  findPinnedRowIndex,
  isPinnedRow,
  shouldHidePinnedOriginal,
  shouldShowPinnedTurnOverlay,
  type PinnedRowLike
} from '../../src/renderer/src/components/chat/MessageList/pinned-turn-overlay'

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

const CONTAINER_TOP = 100

/** 一条普通消息行：三个 id 相同（`renderable-chat-items.ts` 的 `appendMessage`）。 */
function plainRow(id: string): PinnedRowLike {
  return {
    key: id,
    data: {
      kind: 'message',
      displayId: id,
      messageId: id,
      originMessageId: id
    } as PinnedRowLike['data']
  }
}

/** 压缩切分出来的片段行：`displayId` 是片段 id，`originMessageId` 才是原消息 id。 */
function fragmentRow(id: string, originId: string): PinnedRowLike {
  return {
    key: id,
    data: {
      kind: 'message',
      displayId: id,
      messageId: id,
      originMessageId: originId
    } as PinnedRowLike['data']
  }
}

// ── 1. 顶边越过上沿就出副本（本单的根因）────────────────────────────
{
  // 消息顶边已经在上沿之上 10px，但底边还在下面 —— 旧实现（看 bottom）在这里判 false。
  const visible = shouldShowPinnedTurnOverlay({ rowTop: CONTAINER_TOP - 10, containerTop: CONTAINER_TOP })
  eq(visible, true, '顶边越过上沿就出副本，不等整条消息消失')
  check(
    PINNED_OVERLAY_EDGE_TOLERANCE_PX >= 1,
    '容差至少 1px：0 会让亚像素位置每帧在 true/false 之间翻'
  )
}

// ── 2. 整条还在下面 → 不出副本 ───────────────────────────────────
{
  eq(
    shouldShowPinnedTurnOverlay({ rowTop: CONTAINER_TOP + 40, containerTop: CONTAINER_TOP }),
    false,
    '消息还整整齐齐在可视区里时不许提前顶上'
  )
}

// ── 3. 边界与容差 ────────────────────────────────────────────────
{
  eq(
    shouldShowPinnedTurnOverlay({ rowTop: CONTAINER_TOP, containerTop: CONTAINER_TOP }),
    true,
    '正好贴住上沿算已越过'
  )
  eq(
    shouldShowPinnedTurnOverlay({ rowTop: CONTAINER_TOP + 1, containerTop: CONTAINER_TOP }),
    true,
    '1px 容差内算越过（避免抖动翻边）'
  )
  eq(
    shouldShowPinnedTurnOverlay({ rowTop: CONTAINER_TOP + 2, containerTop: CONTAINER_TOP }),
    false,
    '超出容差就不再出副本'
  )
  // 幂等：同一几何反复求值恒定（scroll 事件会连着来几十次）
  const geometry = { rowTop: CONTAINER_TOP - 3, containerTop: CONTAINER_TOP }
  eq(
    shouldShowPinnedTurnOverlay(geometry),
    shouldShowPinnedTurnOverlay(geometry),
    '同一几何的判定必须恒定'
  )
}

// ── 4. 行身份：片段 / 普通消息都要认得出 ──────────────────────────
{
  const messageId = 'm-user-1'
  check(isPinnedRow(plainRow(messageId), messageId), '普通消息行：displayId 就是消息 id')
  check(
    isPinnedRow(fragmentRow('m-user-1::frag-2', messageId), messageId),
    '压缩片段行：必须按 originMessageId 认出它，否则吸顶在压缩过的会话里永远不出来'
  )
  check(!isPinnedRow(plainRow('m-user-2'), messageId), '别的消息不许误认')
  check(!isPinnedRow(plainRow('m-user-1 '), messageId), 'id 不许做去空格之类的模糊匹配')
}

// ── 5. 找不到那一行时返回 -1，调用方据此判「不显示」───────────────
{
  const rows = [plainRow('a'), fragmentRow('b::frag', 'b'), plainRow('c')]
  eq(findPinnedRowIndex(rows, 'b'), 1, '片段行按下标找到（第 2 行）')
  eq(findPinnedRowIndex(rows, 'c'), 2, '普通行按下标找到')
  eq(findPinnedRowIndex(rows, 'missing'), -1, '找不到就是 -1，不许回落成「可见」')
  eq(findPinnedRowIndex(rows, null), -1, '没有当前轮用户消息时直接 -1')
}

// ── 6. 副本出现后原文藏起来，且不动高度 ──────────────────────────
{
  eq(
    shouldHidePinnedOriginal({ overlayVisible: true, rowIsPinnedMessage: true }),
    true,
    '副本在 + 是那条消息 → 藏原文（长消息的下半截不许从卡片下摆露出来）'
  )
  eq(
    shouldHidePinnedOriginal({ overlayVisible: true, rowIsPinnedMessage: false }),
    false,
    '别的行一律不许藏'
  )
  eq(
    shouldHidePinnedOriginal({ overlayVisible: false, rowIsPinnedMessage: true }),
    false,
    '副本不在时必须还原原文'
  )
}

// ── 7. 源码守卫 ─────────────────────────────────────────────────
{
  // `__dirname` 是打包产物目录（tests/pinned-turn-handoff/out）—— 上溯三级即仓库根。
  const root = resolve(__dirname, '../../..')
  const scroll = readFileSync(
    resolve(root, 'src/renderer/src/components/chat/MessageList/useMessageListScroll.ts'),
    'utf8'
  )
  check(
    scroll.includes('shouldShowPinnedTurnOverlay('),
    '吸顶判据必须走 pinned-turn-overlay 的纯函数'
  )
  check(
    !/getBoundingClientRect\(\)\.bottom\s*<=\s*containerTop/.test(scroll),
    '不许再回退成「看底边越过上沿」（那就是「触发太晚」本身）'
  )
  check(
    !/row\.key === pinnedMessageId/.test(scroll),
    '不许再用 row.key 认吸顶行（压缩片段里 key 是片段 id，永远对不上）'
  )

  const content = readFileSync(
    resolve(root, 'src/renderer/src/components/chat/MessageList/VirtualListContent.tsx'),
    'utf8'
  )
  check(
    content.includes('shouldHidePinnedOriginal('),
    '藏原文的判据也必须走纯函数'
  )
  check(
    /visibility: 'hidden'/.test(content),
    '藏原文只能靠 visibility'
  )
  check(
    !/hidePinnedOriginal[\s\S]{0,200}(height|marginTop|display: 'none')/.test(content),
    '不许用 height / margin / display:none 藏原文 —— 那会重排，正是抖动来源'
  )
  check(
    /className="pinned-turn-surface[^"]*pt-1/.test(content),
    '吸顶卡自己带上边距（老大 2026-12-09：贴死顶部不好看）'
  )
}

console.log(`pinned turn handoff checks passed: ${checks}`)
