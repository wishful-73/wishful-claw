// T-103 —— 切换会话时回收「不在最近访问窗口里」的会话消息数组。
//
// 为什么要有这条判据：这套淘汰规则的失效方式全是静默的 ——
//   · 把当前会话自己回收了 ⇒ 界面当场空白；
//   · 把 `isRuntimeResident` 的会话回收了 ⇒ 那个会话的消息只存在于内存，
//     `loadRecentSessionMessages` 看到驻留标记就直接返回，切回去是空白页，且不会自愈；
//   · 阈值算错一位（比如 keep=3 时保留 4 个）⇒ 内存照涨，跑一万次也没人报错。
// 所以这里钉的是「谁**不能**被回收」，比「谁被回收了」更要紧。
//
// 判据走纯函数（`message-window-eviction.ts`），不碰 store —— store 那层只负责按结果清字段。

import assert from 'node:assert/strict'
import {
  MAX_RESIDENT_SESSION_WINDOWS,
  nextRecentlyViewed,
  selectSessionsToEvict,
  type MessageWindowCandidate
} from '../../src/renderer/src/stores/chat-store/message-window-eviction'

function loaded(id: string, count = 4, extra: Partial<MessageWindowCandidate> = {}): MessageWindowCandidate {
  return { id, messages: new Array(count).fill({ id: `${id}-msg` }), ...extra }
}

function empty(id: string): MessageWindowCandidate {
  return { id, messages: [] }
}

const cases: Array<[string, () => void]> = [
  [
    'nextRecentlyViewed：置顶 + 去重 + 封顶',
    () => {
      assert.deepEqual(nextRecentlyViewed(['a', 'b', 'c'], 'b', 3), ['b', 'a', 'c'])
      // 重复访问不复制出第二条同 id 记录（否则队列会被同一个会话虚占名额）。
      assert.deepEqual(nextRecentlyViewed(['a', 'a', 'b'], 'a', 3), ['a', 'b'])
      // 超过上限时挤掉最久没访问的。
      assert.deepEqual(nextRecentlyViewed(['a', 'b', 'c'], 'd', 3), ['d', 'a', 'b'])
      // 切到「无会话」（全部会话被删）时队列整体收缩，不残留已不可见的 id 占位。
      assert.deepEqual(nextRecentlyViewed(['a', 'b', 'c'], null, 2), ['a', 'b'])
    }
  ],
  [
    'nextRecentlyViewed：keep 非法值兜到 1，不产生空队列',
    () => {
      assert.deepEqual(nextRecentlyViewed(['a', 'b'], 'c', 0), ['c'])
      assert.deepEqual(nextRecentlyViewed(['a', 'b'], 'c', -5), ['c'])
    }
  ],
  [
    '淘汰窗口以内的会话：一个都不回收',
    () => {
      // 恰好等于上限 —— 保留名额够用，谁都不该被清。
      const sessions = [loaded('a'), loaded('b'), loaded('c')]
      assert.deepEqual(
        selectSessionsToEvict(sessions, ['a', 'b', 'c'], 'a', 3),
        []
      )
      assert.equal(MAX_RESIDENT_SESSION_WINDOWS, 3)
    }
  ],
  [
    '切到第 4 个会话：回收最久没访问的那个，活跃与近两次保留',
    () => {
      const sessions = [loaded('a'), loaded('b'), loaded('c'), loaded('d')]
      const recent = nextRecentlyViewed(['a', 'b', 'c'], 'd', MAX_RESIDENT_SESSION_WINDOWS)
      assert.deepEqual(recent, ['d', 'a', 'b'])
      assert.deepEqual(selectSessionsToEvict(sessions, recent, 'd', 3), ['c'])
    }
  ],
  [
    '当前会话不在最近队列里也不回收（启动后直接恢复的那个）',
    () => {
      const sessions = [loaded('a'), loaded('b')]
      assert.deepEqual(selectSessionsToEvict(sessions, [], 'b', 3), ['a'])
    }
  ],
  [
    'isRuntimeResident 永不回收（回收 = 切回来空白页且不自愈）',
    () => {
      const sessions = [
        loaded('a', 4, { isRuntimeResident: true }),
        loaded('b'),
        loaded('c'),
        loaded('d')
      ]
      // 即使 'a' 是最久没访问的，也不动它 —— 它的消息只在内存里。
      assert.deepEqual(selectSessionsToEvict(sessions, ['d', 'b', 'c'], 'd', 3), [])
    }
  ],
  [
    '本来就是空的会话不列进回收名单（那是空操作，只会多一次 set）',
    () => {
      const sessions = [empty('a'), empty('b'), empty('c')]
      assert.deepEqual(selectSessionsToEvict(sessions, [], 'a', 3), [])
    }
  ],
  [
    '会话列表里出现重复 id 之外的畸形项：不炸',
    () => {
      const sessions: MessageWindowCandidate[] = [
        { id: '', messages: [{}, {}] },
        { id: 'x', messages: null },
        loaded('y')
      ]
      assert.deepEqual(selectSessionsToEvict(sessions, [], null, 3), ['y'])
    }
  ]
]

function main(): void {
  let checks = 0
  for (const [name, run] of cases) {
    run()
    checks += 1
    console.log(`PASS: ${name}`)
  }
  console.log(`message-window-eviction: ${checks} cases passed`)
}

main()
