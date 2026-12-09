/*
 * 文件树「显示隐藏文件」勾选必须持久化（T-610）。
 *
 * ## 为什么要钉这个
 *
 * T-362 加这个勾选时，诉求只是「能看隐藏文件」，值写在 `use-file-tree.ts` 的
 * `useState(false)` 里 —— 关面板 / 切 tab / 重启就丢，`.git` / `.vscode` / `.wishful-work`
 * 又全部消失，用户每次都得重新勾一次。
 *
 * 老大 2026-12-08 的要求：**全局生效，下次打开还是用户自己选的那个值**。
 *
 * ## 这条闸防的是什么
 *
 * 不测观感（勾上之后文件树变没变，靠真机验）。它防的是**退回临时 state** ——
 * 把 `useState(false)` 写回去只需要一行，而它看起来完全无害、甚至「更简单」。
 * 所以这里读源码，钉四件事：
 *
 *   1. hook 从 settings-store 读，不再自带 `useState` 管这个值；
 *   2. 写入走 `updateSettings`，且字段名与 store 定义一致；
 *   3. store 把这个字段放进了 `partialize`（**不在白名单里 = 重启就丢**，这是最容易漏的一处）；
 *   4. 迁移对缺字段的老档案兜底成 `false`（不能把老用户的默认改成「显示隐藏文件」）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 产物在 tests/file-tree-show-hidden/out/program.cjs —— 回到仓库根需要三级
const ROOT = join(__dirname, '..', '..', '..')

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

let checks = 0

function check(condition: unknown, description: string): void {
  checks += 1
  assert.ok(condition, description)
}

const HOOK = 'src/renderer/src/components/cowork/use-file-tree.ts'
const STORE = 'src/renderer/src/stores/settings-store.ts'
const MIGRATE = 'src/renderer/src/stores/settings-store-migrate.ts'
const FIELD = 'fileTreeShowHidden'

// ── 判据 1：hook 不再自带 useState 管这个值 ─────────────────────────────────
{
  const source = read(HOOK)
  check(
    !/const\s*\[\s*showHidden\s*,\s*setShowHidden\s*\]\s*=\s*useState/.test(source),
    `${HOOK}：showHidden 又变回 useState 了 —— 那就是 T-610 的老毛病（关面板即丢）`
  )
  check(
    source.includes(`useSettingsStore((s) => s.${FIELD})`),
    `${HOOK}：showHidden 必须从 settings-store 的 ${FIELD} 读`
  )
  check(
    source.includes(`updateSettings({ ${FIELD}`),
    `${HOOK}：写回必须走 updateSettings({ ${FIELD}: ... })，否则只改内存不落盘`
  )
}

// ── 判据 2：store 定义了字段、给了默认值、且进了 partialize ─────────────────
{
  const source = read(STORE)
  check(source.includes(`${FIELD}: boolean`), `${STORE}：SettingsStore 接口缺 ${FIELD}: boolean`)
  check(
    new RegExp(`${FIELD}:\\s*false`).test(source),
    `${STORE}：默认值必须是 false（T-362 定的：默认不列隐藏条目）`
  )
  // partialize 才是「写进落盘对象」的那一步；缺了它字段存在但重启读不回来。
  const partialize = source.slice(source.indexOf('partialize: (state) => ({'))
  const partializeBody = partialize.slice(0, partialize.indexOf('})'))
  check(
    partializeBody.includes(`state.${FIELD}`),
    `${STORE}：${FIELD} 没进 partialize —— 界面能勾上，重启就丢，等于没修`
  )
}

// ── 判据 3：迁移给缺字段的老档案兜底成 false ────────────────────────────────
{
  const source = read(MIGRATE)
  check(source.includes(FIELD), `${MIGRATE}：迁移里没有 ${FIELD} 的兜底`)
  check(
    new RegExp(`if\\s*\\(typeof state\\.${FIELD} !== 'boolean'\\)`).test(source),
    `${MIGRATE}：兜底要判 typeof —— 老档案里可能是字符串，直接赋值会把 'false' 当 true 用`
  )
}

// ── 判据 4：两个勾选入口仍然接到 hook 返回的同一对值 ────────────────────────
for (const entry of [
  'src/renderer/src/components/cowork/file-tree-header.tsx',
  'src/renderer/src/components/cowork/agent-file-tree-toolbar.tsx'
]) {
  const source = read(entry)
  check(
    source.includes('setShowHidden(event.target.checked)'),
    `${entry}：勾选没接上 setShowHidden（改成受控后必须仍然回调）`
  )
  check(source.includes('checked={showHidden}'), `${entry}：勾选状态没接上 showHidden`)
}

console.log(`ok 文件树「显示隐藏文件」持久化闸：${checks} 条断言通过`)
