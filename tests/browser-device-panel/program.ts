/*
 * T-666 回归：内置浏览器「设备模式」下拉面板 + 原生 pane 让位。
 *
 * 这条需求踩过两次坑，所以用源码闸钉住三件事：
 *   1. 设备面板必须是 Radix Popover 真浮层（`browser-device-picker.tsx`），
 *      不能再退回 T-417 的工具栏第二行 `BrowserDeviceBar`；
 *   2. 原生子 WebView 永远画在 DOM 之上 —— 面板打开时必须铺「让位遮罩」
 *      （`data-slot="browser-device-backdrop"`），否则 Radix 浮层会被页面盖住；
 *   3. 让位必须是立刻的纯 DOM 骨架占位（`browser-device-backdrop-skeleton.tsx`）：
 *      不许再 `capturePage()` 截图等往返（T-666 首版截图被老大 2026-12-17 打回
 *      「点击切换移动端模式卡慢，不需要截图这些……就一个默认骨架占位就行了」），
 *      且设备切换重载期间也铺同一张骨架（`switching`）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 产物在 tests/browser-device-panel/out/program.cjs —— 回到仓库根需要三级
const ROOT = join(__dirname, '..', '..', '..')
const RENDERER = join(ROOT, 'src', 'renderer', 'src')

function read(rel: string): string {
  return readFileSync(join(RENDERER, rel), 'utf8')
}

/** 只检查真实代码：剥掉块注释与行注释，避免注释里提到旧做法就误判 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

let checks = 0
function check(condition: boolean, description: string): void {
  assert.ok(condition, description)
  checks++
}

const picker = read('components/layout/browser-device-picker.tsx')
const toolbar = read('components/layout/browser-toolbar.tsx')
const panel = read('components/layout/BrowserPanel.tsx')
const backdrop = read('components/layout/use-browser-device-backdrop.ts')
const skeleton = read('components/layout/browser-device-backdrop-skeleton.tsx')
const emulation = read('components/layout/use-browser-device-emulation.ts')
const backdropCode = stripComments(backdrop)
const panelCode = stripComments(panel)

// —— 1. 设备面板是 Radix Popover 真浮层，不是工具栏第二行 ——
check(/from '@renderer\/components\/ui\/popover'/.test(picker), '设备面板必须用 Radix Popover 真浮层')
check(/<Popover\b/.test(picker) && /<PopoverTrigger/.test(picker) && /<PopoverContent/.test(picker), '三个 Popover 部件都要用上')
check(!/BrowserDeviceBar/.test(picker), '工具栏第二行 BrowserDeviceBar 必须删掉')
check(!/BrowserDeviceBar/.test(toolbar), 'browser-toolbar.tsx 不许再引用 BrowserDeviceBar')
check(!/\{deviceOpen &&/.test(toolbar), 'browser-toolbar.tsx 不许再渲染设备面板第二行')

// —— 2. 面板打开时必须给原生子 WebView 让位 ——
check(/data-slot="browser-device-backdrop"/.test(skeleton), '让位遮罩必须带 data-slot="browser-device-backdrop"')
check(/useBrowserDeviceBackdrop/.test(panel), 'BrowserPanel 必须接上让位 hook')
check(/BrowserDeviceBackdropSkeleton/.test(panel), 'BrowserPanel 必须渲染骨架占位遮罩')
check(/devicePanelOpen/.test(toolbar), '设备面板开关状态必须从 BrowserPanel 下传（让位依据）')

// —— 3. 让位是立刻的纯 DOM 骨架：不许截图、不许等异步 ——
check(!/capturePage/.test(backdropCode), '让位 hook 不许再 capturePage() 截图（点击卡慢被老大打回）')
check(!/capturePage/.test(panelCode), 'BrowserPanel 不许再调 capturePage()')
check(/animate-pulse/.test(skeleton), '骨架占位必须是纯 DOM 脉冲占位块，不依赖 webview 就绪')
check(/setOpenState\(next\)/.test(backdropCode), 'setOpen 必须同步立刻生效（没有异步等待）')
check(/deviceBackdrop\.open \|\| switching/.test(panel), '面板打开或设备切换重载期间都要铺骨架占位')
check(/switching/.test(emulation) && /setSwitching\(true\)/.test(emulation), '切换设备期间必须报 switching 状态')
check(/setSwitching\(false\)/.test(emulation), '切换落定后必须收掉 switching')

console.log(`browser-device-panel: ${checks} checks passed`)
