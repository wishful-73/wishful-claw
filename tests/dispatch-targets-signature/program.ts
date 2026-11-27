// T-003 —— 任务板「派发目标会话」派生回归。
//
// 背景：`DispatchDialog` 与 `TaskDetailPane` 都在任务板上常驻挂载，原来直订
// `useChatStore((s) => s.sessions)`，流式每帧换数组引用 ⇒ 每帧重渲 + 每帧
// 重新过滤全部会话。这是 S-247 / S-297 同一条链上剩下的两处。
//
// 改成「签名订阅 + 展开时取值」之后，代价和三处老坑完全一样：
// **签名漏字段 = 界面显示陈旧数据**（改名不刷新、派发到旧 workingFolder），
// 这种错不抛异常、不崩、界面正常，只能靠双向断言钉住。
//
// 这里钉死四件事：
//   1. 渲染口径：只出项目会话、字段映射不丢。
//   2. 签名口径（正向）：进渲染的字段变了签名必须变。
//   3. 签名口径（反向）：**不进渲染的字段 churn 签名必须不变** —— 这才是性能修复本身。
//   4. 源码守卫：两个组件不许再直订 `s.sessions`。
//
// ⚠️ 改了 `dispatch-targets.ts` 的签名口径，必须同步改这个文件，否则下次漏字段照样绿。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildDispatchTargetsSignature,
  buildSessionTitlesSignature,
  selectDispatchTargets,
  selectSessionTitles
} from '../../src/renderer/src/components/taskboard/dispatch-targets'
import type { Session } from '../../src/renderer/src/stores/chat-store/types'

/** 造一条会话。默认是「项目会话」，传 projectId 为 undefined 即非项目会话。 */
function sess(
  id: string,
  overrides: Partial<Session> = {}
): Session {
  return {
    id,
    title: `会话-${id}`,
    projectId: 'p1',
    workingFolder: 'D:\\proj',
    updatedAt: 1000,
    ...overrides
  } as unknown as Session
}

/** 源码守卫要先剥注释：说明性注释里会写出「原来那行」，直接正则匹配会误报。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function readComponent(relative: string): string {
  return stripComments(readFileSync(join(process.cwd(), relative), 'utf8'))
}

const cases: Array<[string, () => void]> = [
  [
    '只出项目会话，非项目会话被过滤掉',
    () => {
      const list = [
        sess('a', { projectId: 'p1' }),
        sess('b', { projectId: undefined }),
        sess('c', { projectId: 'p2' })
      ]
      assert.deepEqual(
        selectDispatchTargets(list).map((t) => t.id),
        ['a', 'c']
      )
    }
  ],
  [
    '字段映射完整：id / title / projectId / workingFolder 一个都不能少',
    () => {
      const [target] = selectDispatchTargets([
        sess('a', { title: '标题', projectId: 'p9', workingFolder: 'D:\\w' })
      ])
      assert.deepEqual(target, {
        id: 'a',
        title: '标题',
        projectId: 'p9',
        workingFolder: 'D:\\w'
      })
    }
  ],
  [
    'workingFolder 缺失 ⇒ null（派发参数要能区分「没有」和「空串」）',
    () => {
      const [target] = selectDispatchTargets([sess('a', { workingFolder: undefined })])
      assert.equal(target.workingFolder, null)
    }
  ],
  [
    '空列表 / 全是非项目会话 ⇒ 空数组、空签名',
    () => {
      assert.deepEqual(selectDispatchTargets([]), [])
      assert.equal(buildDispatchTargetsSignature([]), '')
      const onlyGlobal = [sess('a', { projectId: undefined })]
      assert.deepEqual(selectDispatchTargets(onlyGlobal), [])
      assert.equal(buildDispatchTargetsSignature(onlyGlobal), '')
    }
  ],
  [
    '【性能核心】非项目会话在流式 churn ⇒ 签名必须不变',
    () => {
      const before = buildDispatchTargetsSignature([sess('a'), sess('b')])
      const churned = [sess('a'), sess('b'), sess('global', { projectId: undefined, title: '流式中' })]
      assert.equal(
        buildDispatchTargetsSignature(churned),
        before,
        '非项目会话进了签名 ⇒ 流式每帧重算，T-003 的修复被抵消'
      )
    }
  ],
  [
    '【性能核心】messages / messageCount / updatedAt 变化 ⇒ 签名必须不变',
    () => {
      const before = buildDispatchTargetsSignature([sess('a'), sess('b')])
      const churned = [
        sess('a', { messages: [{ id: 'm1' }] as never, messageCount: 99, updatedAt: 999999 }),
        sess('b', { messages: [{ id: 'm2' }] as never, messageCount: 42, updatedAt: 1 })
      ]
      assert.equal(
        buildDispatchTargetsSignature(churned),
        before,
        '高频字段进了签名 ⇒ 签名每帧都变，等于没修'
      )
    }
  ],
  [
    '项目会话的 title 变了 ⇒ 签名必须变（否则下拉显示旧标题）',
    () => {
      assert.notEqual(
        buildDispatchTargetsSignature([sess('a', { title: '旧' })]),
        buildDispatchTargetsSignature([sess('a', { title: '新' })])
      )
    }
  ],
  [
    '项目会话的 workingFolder 变了 ⇒ 签名必须变（否则派发到旧目录）',
    () => {
      assert.notEqual(
        buildDispatchTargetsSignature([sess('a', { workingFolder: 'D:\\old' })]),
        buildDispatchTargetsSignature([sess('a', { workingFolder: 'D:\\new' })])
      )
    }
  ],
  [
    '会话从非项目变成项目 ⇒ 签名必须变（否则下拉里少一条）',
    () => {
      assert.notEqual(
        buildDispatchTargetsSignature([sess('a', { projectId: undefined })]),
        buildDispatchTargetsSignature([sess('a', { projectId: 'p1' })])
      )
    }
  ],
  [
    '顺序变化 ⇒ 签名必须变（下拉顺序跟着 store 走）',
    () => {
      assert.notEqual(
        buildDispatchTargetsSignature([sess('a'), sess('b')]),
        buildDispatchTargetsSignature([sess('b'), sess('a')])
      )
    }
  ],
  [
    'title 里带冒号 / 竖线 / 逗号不会撞车（分隔符是不可打印字符）',
    () => {
      const x = [sess('a', { title: 'a:b|c,d', projectId: 'p1' })]
      const y = [sess('a', { title: 'a', projectId: 'b|c,d:p1' })]
      assert.notEqual(buildDispatchTargetsSignature(x), buildDispatchTargetsSignature(y))
    }
  ],
  [
    'titles 签名覆盖全部会话（含非项目会话），只认 id + title',
    () => {
      const list = [sess('a', { projectId: undefined }), sess('b')]
      const titles = selectSessionTitles(list)
      assert.equal(titles.get('a'), '会话-a')
      assert.equal(titles.get('b'), '会话-b')
      // 非项目会话也必须进签名 —— 派发记录可能指向它，改标题得刷新
      assert.notEqual(
        buildSessionTitlesSignature([sess('a', { projectId: undefined, title: '旧' })]),
        buildSessionTitlesSignature([sess('a', { projectId: undefined, title: '新' })])
      )
      // 高频字段仍然不进
      assert.equal(
        buildSessionTitlesSignature([sess('a')]),
        buildSessionTitlesSignature([sess('a', { messageCount: 9, updatedAt: 5 })])
      )
    }
  ],
  [
    '源码守卫：DispatchDialog 不许再直订 s.sessions，必须走签名',
    () => {
      const source = readComponent('src/renderer/src/components/taskboard/DispatchDialog.tsx')
      assert.doesNotMatch(
        source,
        /useChatStore\(\s*\(\s*s\s*\)\s*=>\s*s\.sessions\s*\)/,
        'DispatchDialog 又直接订了 s.sessions 数组 —— 每帧重算会回来（T-003）'
      )
      assert.match(
        source,
        /buildDispatchTargetsSignature\(/,
        'DispatchDialog 没有用 buildDispatchTargetsSignature'
      )
      assert.match(source, /selectDispatchTargets\(/, 'DispatchDialog 没有用 selectDispatchTargets')
    }
  ],
  [
    '源码守卫：TaskDetailPane 不许再直订 s.sessions，必须走签名',
    () => {
      const source = readComponent('src/renderer/src/components/taskboard/TaskDetailPane.tsx')
      assert.doesNotMatch(
        source,
        /useChatStore\(\s*\(\s*s\s*\)\s*=>\s*s\.sessions\s*\)/,
        'TaskDetailPane 又直接订了 s.sessions 数组 —— 每帧重算会回来（T-003）'
      )
      assert.match(
        source,
        /buildSessionTitlesSignature\(/,
        'TaskDetailPane 没有用 buildSessionTitlesSignature'
      )
      assert.match(source, /selectSessionTitles\(/, 'TaskDetailPane 没有用 selectSessionTitles')
    }
  ]
]

let passed = 0
const failures: string[] = []
for (const [name, fn] of cases) {
  try {
    fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push(name)
    console.error(`  FAIL ${name}`)
    console.error(`       ${(error as Error).message}`)
  }
}

console.log(`\n== 汇总 ==\n  ${passed}/${cases.length} 通过`)
if (failures.length > 0) {
  console.error(`\n失败项：\n${failures.map((f) => `  - ${f}`).join('\n')}`)
  process.exit(1)
}
