/*
 * T-695：dev 进程树白名单清理的纯函数用例。
 *
 * 关键场景：dev 壳后代里挂着用户微信 / Chrome / 终端里起的 Chrome，清理计划必须
 * 只选 dev 自有进程，且子先父后；正式版路径、其它 dev 壳、无关 node 都不选。
 */
import assert from 'node:assert/strict'
import {
  collectAncestorPids,
  findDevShellProcesses,
  killDevProcesses,
  parseProcessSnapshot,
  planDevProcessCleanup
} from '../../scripts/lib/dev-process-tree.mjs'

let checks = 0
function check(condition, description) {
  checks += 1
  assert.ok(condition, description)
}

const REPO = 'C:\\work\\wishful-claw'
const DEV_EXE = `${REPO}\\src\\tauri\\target\\debug\\wishful-claw.exe`
const WORKER_RELEASE = `${REPO}\\src\\runtime\\WishfulClaw.Worker\\bin\\Release\\net11.0\\wishful-claw-worker.exe`
const WORKER_DEBUG = `${REPO}\\src\\runtime\\WishfulClaw.Worker\\bin\\Debug\\net11.0\\wishful-claw-worker.exe`
const NODE = 'C:\\Program Files\\nodejs\\node.exe'
const SIDECAR_CMD = `"${NODE}" ${REPO}\\src\\tauri\\..\\sidecar\\dist\\runtime.mjs`
const DEV_DATA_DIR = 'C:\\Users\\tester\\.wishful-claw-dev'
const WEBVIEW = 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\145.0.0\\msedgewebview2.exe'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const WEIXIN = 'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe'

function rawRow(pid, ppid, name, exe, commandLine = '') {
  return {
    ProcessId: pid,
    ParentProcessId: ppid,
    Name: name,
    ExecutablePath: exe,
    CommandLine: commandLine
  }
}

const snapshot = [
  // dev:tauri 启动链：cmd -> cargo 代理 -> cargo 工具链 -> dev 壳
  rawRow(10, 1, 'cmd.exe', 'C:\\Windows\\System32\\cmd.exe', 'cmd /d /s /c "cargo run"'),
  rawRow(20, 10, 'cargo.exe', 'C:\\Users\\tester\\.cargo\\bin\\cargo.exe', 'cargo run'),
  rawRow(30, 20, 'cargo.exe', 'C:\\Users\\tester\\.rustup\\toolchains\\cargo.exe', 'cargo run'),
  rawRow(100, 30, 'wishful-claw.exe', DEV_EXE, '"target\\debug\\wishful-claw.exe"'),

  // dev 自有：worker（Release + Debug 两种路径）+ 终端壳
  rawRow(200, 100, 'wishful-claw-worker.exe', WORKER_RELEASE, 'worker --ipc pipe'),
  rawRow(201, 200, 'conhost.exe', 'C:\\Windows\\System32\\conhost.exe'),
  rawRow(202, 100, 'wishful-claw-worker.exe', WORKER_DEBUG, 'worker --ipc pipe'),
  rawRow(210, 200, 'pwsh.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'pwsh'),
  rawRow(212, 200, 'cmd.exe', 'C:\\Windows\\System32\\cmd.exe', 'cmd'),
  rawRow(211, 210, 'chrome.exe', CHROME, 'chrome.exe https://example.com'),

  // 同名但不在仓库 worker 路径下：不选
  rawRow(220, 100, 'wishful-claw-worker.exe', 'C:\\Temp\\wishful-claw-worker.exe', 'fake worker'),

  // dev 自有：sidecar；无关 node 不选
  rawRow(300, 100, 'node.exe', NODE, SIDECAR_CMD),
  rawRow(301, 100, 'node.exe', NODE, `"${NODE}" C:\\Temp\\tool.js`),

  // dev 自有：WebView2 根及 WebView2 子进程
  rawRow(
    400,
    100,
    'msedgewebview2.exe',
    WEBVIEW,
    `"${WEBVIEW}" --webview-exe-name=wishful-claw.exe --user-data-dir="${DEV_DATA_DIR}\\webview\\EBWebView"`
  ),
  rawRow(401, 400, 'msedgewebview2.exe', WEBVIEW, '--type=renderer'),
  rawRow(402, 401, 'msedgewebview2.exe', WEBVIEW, '--type=gpu-process'),

  // 用户自己的 WebView2（别的 user-data-dir）不选
  rawRow(
    403,
    100,
    'msedgewebview2.exe',
    WEBVIEW,
    `"${WEBVIEW}" --webview-exe-name=chrome.exe --user-data-dir="C:\\Users\\tester\\AppData\\Local\\Other"`
  ),

  // 用户程序直接挂在 dev 壳下面（现场微信就是这种情况）—— 不选，连同它们的孩子
  rawRow(500, 100, 'Weixin.exe', WEIXIN, `"${WEIXIN}"`),
  rawRow(501, 500, 'WeixinAppEx.exe', 'C:\\Program Files\\Tencent\\Weixin\\WeixinAppEx.exe'),
  rawRow(600, 100, 'chrome.exe', CHROME, `"${CHROME}"`),
  rawRow(601, 600, 'chrome.exe', CHROME, '--type=renderer'),

  // 正式版实例：即使名字相同、commandLine 指向本仓 sidecar，也不能选
  rawRow(900, 80, 'wishful-claw.exe', 'D:\\tools\\Wishful-Work\\wishful-claw.exe'),
  rawRow(901, 900, 'wishful-claw-worker.exe', 'D:\\tools\\Wishful-Work\\worker\\wishful-claw-worker.exe'),
  rawRow(902, 900, 'node.exe', NODE, SIDECAR_CMD),
  rawRow(
    903,
    900,
    'msedgewebview2.exe',
    WEBVIEW,
    `"${WEBVIEW}" --webview-exe-name=wishful-claw.exe --user-data-dir="C:\\Users\\tester\\.wishful-claw\\webview"`
  ),

  // 另一只不在本次启动根下的 dev 壳
  rawRow(950, 940, 'wishful-claw.exe', DEV_EXE, '"target\\debug\\wishful-claw.exe"')
]

// 1. 解析：单对象 / 数组 / BOM 空白
const parsedSingle = parseProcessSnapshot(JSON.stringify(rawRow(7, 1, 'cmd.exe', 'C:\\Windows\\System32\\cmd.exe')))
check(parsedSingle.length === 1 && parsedSingle[0].pid === 7, '单个 Win32_Process JSON 对象必须能解析')
check(parseProcessSnapshot('  \n').length === 0, '空快照必须解析为空数组')
check(
  parseProcessSnapshot(JSON.stringify([rawRow(7, 1, 'cmd.exe', 'C:\\Windows\\System32\\cmd.exe')]))[0].ppid === 1,
  '数组快照的 ParentProcessId 必须映射到 ppid'
)

// 2. 找 dev 壳：只认仓库 debug 路径，正式版路径不算
const allShells = findDevShellProcesses(snapshot, { devExePath: DEV_EXE })
check(
  allShells.length === 2 && allShells.some((row) => row.pid === 100) && allShells.some((row) => row.pid === 950),
  '只认路径严格等于 dev debug 壳的两个进程，正式版 900 必须排除'
)
const scopedShells = findDevShellProcesses(snapshot, {
  devExePath: DEV_EXE,
  launchRootPids: [10]
})
check(
  scopedShells.length === 1 && scopedShells[0].pid === 100,
  '给了 launchRootPids 时只认该启动根下的 dev 壳'
)
check(
  findDevShellProcesses(snapshot, { devExePath: DEV_EXE, launchRootPids: [999999] }).length === 0,
  '启动根不存在时不能退化成命中全部 dev 壳'
)

// 3. 祖先链
const ancestors = collectAncestorPids(snapshot, 401)
check(
  ancestors.has(400) && ancestors.has(100) && ancestors.has(30) && ancestors.has(20) && ancestors.has(10),
  '祖先链必须一路爬到启动根'
)
check(!ancestors.has(401), '祖先链不能包含自己')

// 4. dev:tauri 场景：启动根 10 的清理计划（子先父后）
const plan = planDevProcessCleanup(snapshot, {
  devExePath: DEV_EXE,
  repoRoot: REPO,
  devDataDir: DEV_DATA_DIR,
  launchRootPids: [10],
  protectedPids: []
})
const selectedPids = plan.map((item) => item.pid)
const expectedPids = [10, 20, 30, 100, 200, 202, 210, 212, 300, 400, 401, 402]
check(
  JSON.stringify([...selectedPids].sort((a, b) => a - b)) === JSON.stringify(expectedPids),
  `选中集合不符：${JSON.stringify([...selectedPids].sort((a, b) => a - b))}`
)
const selected = new Map(plan.map((item) => [item.pid, item]))
check(selected.get(100)?.kind === 'dev-shell', '壳必须标为 dev-shell')
check(selected.get(200)?.kind === 'worker' && selected.get(202)?.kind === 'worker', 'Release/Debug worker 都要选中')
check(selected.get(300)?.kind === 'sidecar', 'sidecar 必须选中')
check(selected.get(400)?.kind === 'webview' && selected.get(401)?.kind === 'webview', 'dev WebView2 必须选中')
check(selected.get(210)?.kind === 'terminal-shell' && selected.get(212)?.kind === 'terminal-shell', 'worker 直属终端壳必须选中')
check(selected.get(10)?.kind === 'launcher-chain' && selected.get(30)?.kind === 'launcher-chain', '启动链必须标为 launcher-chain')

for (const pid of [201, 211, 220, 301, 403, 500, 501, 600, 601, 900, 901, 902, 903, 950]) {
  check(!selected.has(pid), `不允许选中 pid=${pid}`)
}

// 5. 子先父后
const indexOf = (pid) => selectedPids.indexOf(pid)
check(indexOf(402) < indexOf(401) && indexOf(401) < indexOf(400), 'WebView2 子孙必须在根之前')
check(indexOf(400) < indexOf(100) && indexOf(200) < indexOf(100) && indexOf(300) < indexOf(100), '壳的子进程必须在壳之前')
check(indexOf(100) < indexOf(30) && indexOf(30) < indexOf(20) && indexOf(20) < indexOf(10), 'cargo / cmd 启动链必须最后收')

// 6. 保护 pid：受保护节点和它的子树都不选
const protectedPlan = planDevProcessCleanup(snapshot, {
  devExePath: DEV_EXE,
  repoRoot: REPO,
  devDataDir: DEV_DATA_DIR,
  launchRootPids: [10],
  protectedPids: [400]
})
check(
  !protectedPlan.some((item) => [400, 401, 402].includes(item.pid)),
  '受保护的 WebView2 根及其子树必须整体不选'
)

// 7. stop-dev 场景：不给 launchRootPids 时选全部 dev 壳，但不选 cargo / cmd 启动链
const stopPlan = planDevProcessCleanup(snapshot, {
  devExePath: DEV_EXE,
  repoRoot: REPO,
  devDataDir: DEV_DATA_DIR,
  protectedPids: []
})
const stopPids = new Set(stopPlan.map((item) => item.pid))
check(stopPids.has(100) && stopPids.has(950), 'stop-dev 必须命中全部 dev 壳')
check(!stopPids.has(10) && !stopPids.has(20) && !stopPids.has(30), 'stop-dev 不选启动链祖先')
check(!stopPids.has(500) && !stopPids.has(600), 'stop-dev 也不能选微信 / Chrome')

// 8. 执行参数：逐个 /PID /F，绝无 /T，顺序与计划完全一致
const calls = []
const killed = killDevProcesses(plan, {
  run: (command, args) => {
    calls.push({ command, args })
    return { status: 0 }
  }
})
check(killed.failures.length === 0 && killed.terminated.length === plan.length, '全部成功时不得有失败项')
check(calls.length === plan.length, '计划中每个进程必须恰好调用一次 taskkill')
check(calls.every((call) => call.command === 'taskkill'), '必须调用 taskkill')
check(calls.every((call) => call.args.includes('/F') && !call.args.includes('/T')), '只能 /F 单杀，绝不能带 /T')
check(
  calls.map((call) => call.args[1]).join(',') === plan.map((item) => String(item.pid)).join(','),
  '执行顺序必须与计划的子先父后一致'
)

const partlyFailed = killDevProcesses(plan, {
  run: (_command, args) => (args[1] === '100' ? { status: 1 } : { status: 0 })
})
check(
  partlyFailed.failures.length === 1 && partlyFailed.failures[0].pid === 100,
  'taskkill 非零退出码必须收进 failures'
)

console.log(`[dev-process-tree] ${checks} passed / ${checks} total`)
