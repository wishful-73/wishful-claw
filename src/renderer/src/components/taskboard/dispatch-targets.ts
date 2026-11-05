/**
 * T-003：任务板「派发目标会话」的派生逻辑。
 *
 * ## 为什么需要这层
 *
 * `DispatchDialog` / `TaskDetailPane` 都是**常驻挂载**的（任务板里一直在，
 * 打开某个任务就有），但它们原来都写了 `useChatStore((s) => s.sessions)`。
 *
 * store 走 immer，流式输出每帧 `appendTextDelta` 都会把 `sessions` 数组成新引用：
 *
 * 1. 两个组件每帧被叫醒重渲（跟对话框开没开无关）；
 * 2. `useMemo(() => sessions.filter((s) => s.projectId), [sessions])` 每帧
 *    重新过滤**全部会话**，产一个新数组；
 * 3. 那个新数组又进 `handleSend` 的 `useCallback` 依赖 ⇒ 回调身份每帧变，
 *    传给 `Select` / 子组件的 props 也跟着变。
 *
 * 这是 S-247 / S-297 同一条链上剩下的两处（原记录在
 * `docs/tauri-shell-and-memory-analysis.md` §4.4 的挂账清单里）。
 *
 * ## 修法
 *
 * 与 `search-dialog/recent-sessions.ts` 完全同款：
 *
 * - **订阅只拿一个签名字符串**：会话 id / title / projectId / workingFolder
 *   没变就不换引用，不重渲染；
 * - **真要渲染时才展开**：`selectDispatchTargets` 一次过滤，结果按签名缓存。
 *
 * ## 字段取舍（漏一个 = 显示陈旧数据）
 *
 * 进签名的都是**会被渲染或会被派发参数读取**的字段：
 *
 * | 字段 | 用途 |
 * |---|---|
 * | `id` | `SelectItem` 的 value、`find` 的键 |
 * | `title` | 下拉里显示 `项目 / 标题` |
 * | `projectId` | 过滤「是不是项目会话」+ 派发参数 |
 * | `workingFolder` | 派发参数（`dispatchToSession` 读） |
 *
 * **`messages` / `messageCount` 坚决不进签名** —— 它们每帧都变，
 * 进了签名等于把这次修复直接作废（S-247 的注释里原话）。
 * `updatedAt` 也不进：任务板不按时间排序，它每轮都在变。
 */

import type { Session } from '@renderer/stores/chat-store/types'

/** 派发目标会话。字段就是派发链路真正会读的那四个。 */
export interface DispatchTarget {
  id: string
  title: string
  projectId: string
  workingFolder: string | null
}

/**
 * 订阅用的签名。
 *
 * 只遍历一遍、只拼字符串、不产数组 —— 这个函数在**每次 store 通知**上都会跑
 * （流式时每秒几十次），别为了好看在这里 `map().filter().join()`。
 *
 * 分隔符用 `\u0001` / `\u0002`：标题里出现 `,` `|` `:` 的概率远高于控制字符，
 * 用可打印字符拼会撞车（侧栏 S-247 签名踩过同款坑，见
 * `sidebar-sessions-signature.ts`）。
 *
 * 会话顺序会变（新建/删除），所以签名里带上顺序 —— 顺序变了就得重算。
 */
export function buildDispatchTargetsSignature(sessions: readonly Session[]): string {
  let signature = ''
  for (const session of sessions) {
    // 非项目会话不是派发目标，不进签名
    if (!session?.projectId) continue
    signature +=
      session.id +
      '\u0001' +
      session.title +
      '\u0001' +
      session.projectId +
      '\u0001' +
      (session.workingFolder ?? '') +
      '\u0002'
  }
  return signature
}

/**
 * 真正要渲染时才调：一次过滤 + 一次映射。
 *
 * 返回**新数组**，但只在签名变化时才会被调用 —— 调用方应该直接用
 * `useMemo(..., [signature, sessions])` 包住，或者走
 * `useDispatchTargets`（见下）。
 */
export function selectDispatchTargets(sessions: readonly Session[]): DispatchTarget[] {
  const targets: DispatchTarget[] = []
  for (const session of sessions) {
    if (!session?.projectId) continue
    targets.push({
      id: session.id,
      title: session.title ?? '',
      projectId: session.projectId,
      workingFolder: session.workingFolder ?? null
    })
  }
  return targets
}

/**
 * `TaskDetailPane` 用的更轻量版本：它只需要「按 id 查标题」。
 *
 * 与 `buildDispatchTargetsSignature` 分开的原因：那个只统计**项目会话**
 * （派发目标），而详情面板要显示的是任意会话的标题（派发记录可能指向
 * 非项目会话）。混用会让「非项目会话改标题」不触发更新 —— 显示陈旧数据。
 *
 * 不进签名的字段：`messages` / `messageCount` / `updatedAt` / `mode` 等
 * 详情面板不读的，一律不碰，理由同文件头注释。
 */
export function buildSessionTitlesSignature(sessions: readonly Session[]): string {
  let signature = ''
  for (const session of sessions) {
    signature += session.id + '\u0001' + session.title + '\u0002'
  }
  return signature
}

/** 真的要渲染时才调：一次遍历建索引，`O(1)` 查标题。 */
export function selectSessionTitles(sessions: readonly Session[]): Map<string, string> {
  const titles = new Map<string, string>()
  for (const session of sessions) {
    titles.set(session.id, session.title ?? '')
  }
  return titles
}
