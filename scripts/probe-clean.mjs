/*
 * 装机场景的本机模拟器 —— T-553。
 *
 * 为什么需要它：本机所有「装机测试」一直是假通过。
 *
 *   - `src/tauri/src/sidecar/entry.rs:48` 把**开发树**排在入口解析第一位，
 *     而 `CARGO_MANIFEST_DIR` 是编译期常量，恒为 `D:\claw\wishful-work\src\tauri`。
 *     于是只要开发树还在，本机跑安装包也走 `src/sidecar/dist/runtime.mjs`，
 *     打包段（`<exe>/sidecar/runtime.mjs`）永远走不到。
 *   - dev 壳锁死 `.wishful-work-dev`，造不出「没有 node、没有 dsh」的状态。
 *
 * 做法：`src/tauri/target/release/` 本身就是一套装机布局
 * （exe + sidecar/ + worker/ + es/），把它当成安装目录，再给它：
 *
 *   1. 一个空的数据目录            → 等价于「刚装完的机器」
 *   2. 收窄的 PATH                 → 等价于「PATH 里没有 node / npm」
 *   3. 显式的 WISHFUL_CLAW_SIDECAR_ENTRY → 堵掉 (1) 那条偷吃开发树的路
 *
 * 用法：
 *   node scripts/probe-clean.mjs            启动（沿用上次的数据目录，方便看残留状态）
 *   node scripts/probe-clean.mjs --fresh    先清空数据目录再启动
 *   node scripts/probe-clean.mjs --check    只检查布局与时间戳，不启动
 *   node scripts/probe-clean.mjs --status   看探针实例是不是还活着
 *   node scripts/probe-clean.mjs --stop     结束探针实例并删除临时目录
 *
 * 安全：只按自己写下的 pid 结束进程，**绝不按进程名**（2026-11-18 的事故）。
 * 全程不碰 `.wishful-work-dev` 与 `.wishful-work`。
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const RELEASE = join(ROOT, 'src/tauri/target/release')
const EXE = join(RELEASE, 'wishful-work.exe')
const SIDECAR_ENTRY = join(RELEASE, 'sidecar/runtime.mjs')
const WORKER = join(RELEASE, 'worker/wishful-work-worker.exe')
const DEV_DIST = join(ROOT, 'src/sidecar/dist/runtime.mjs')

const WORK = join(process.env.TEMP ?? homedir(), 'ww-probe')
const DATA = join(WORK, 'data')
const STATE = join(WORK, 'probe.json')

/** 干净机器的 PATH 等价物：系统目录之外什么都没有。 */
const CLEAN_PATH = ['C:\\Windows\\System32', 'C:\\Windows'].join(';')

const args = new Set(process.argv.slice(2))
const wantFresh = args.has('--fresh')
const wantCheck = args.has('--check')
const wantStop = args.has('--stop')
const wantStatus = args.has('--status')

function log(msg) {
  console.log(`[probe] ${msg}`)
}

function fail(msg) {
  console.error(`[probe] ${msg}`)
  process.exit(1)
}

function mtime(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'))
  } catch {
    return null
  }
}

function alive(pid) {
  if (!pid) return false
  try {
    // 信号 0：只探测，不发送。Windows 上同样有效。
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// ── 布局检查 ────────────────────────────────────────────────────────

function checkLayout() {
  const problems = []

  if (!existsSync(EXE)) {
    problems.push(
      `没有 ${relative(ROOT, EXE)} —— 先跑 \`node scripts/build-tauri.mjs\`（约 7 分钟，不出安装包）`
    )
  }
  if (!existsSync(SIDECAR_ENTRY)) {
    problems.push(
      `没有 ${relative(ROOT, SIDECAR_ENTRY)} —— 先跑 \`node scripts/build-sidecar.mjs\` 同步快照`
    )
  }
  if (!existsSync(WORKER)) {
    problems.push(`没有 ${relative(ROOT, WORKER)} —— 先跑 \`node scripts/build-worker:prod\``)
  }

  // entry.rs 开头记着的那个坑：target/release/sidecar 可能是 bundle.resources 的**旧快照**。
  // 探针若跑到旧快照，结论全是假的，所以这里不放过。
  if (existsSync(SIDECAR_ENTRY) && existsSync(DEV_DIST)) {
    const snapshot = mtime(SIDECAR_ENTRY)
    const source = mtime(DEV_DIST)
    if (snapshot < source) {
      problems.push(
        `sidecar 快照比源码旧（快照 ${new Date(snapshot).toLocaleString()} < 源码 ${new Date(
          source
        ).toLocaleString()}）—— 先跑 \`node scripts/build-sidecar.mjs\`，否则测的是旧运行时`
      )
    }
  }

  const stale = join(RELEASE, 'sidecar/zz-probe.mjs')
  if (existsSync(stale)) log(`注意：${relative(ROOT, stale)} 是历史残留，与本次探针无关`)

  return problems
}

// ── 停止 ────────────────────────────────────────────────────────────

function stopProbe() {
  const state = readState()
  if (!state?.pid) {
    log('没有探针记录，什么都不做')
    return
  }
  if (!alive(state.pid)) {
    log(`pid ${state.pid} 已经不在跑了`)
  } else {
    // /T 连子进程一起收（worker），/F 强制。**按 pid，不按名字**。
    const r = spawnSync('taskkill', ['/PID', String(state.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true
    })
    log(r.status === 0 ? `已结束 pid ${state.pid}` : `taskkill 退出码 ${r.status}`)
  }
  rmSync(STATE, { force: true })
}

// ── 启动 ────────────────────────────────────────────────────────────

function start() {
  const problems = checkLayout()
  if (problems.length) {
    console.error('[probe] 布局不完整，拒绝启动：')
    for (const p of problems) console.error(`  - ${p}`)
    process.exit(1)
  }

  const previous = readState()
  if (previous && alive(previous.pid)) {
    fail(`探针实例还在跑（pid ${previous.pid}）。先 --stop，或直接看它的日志`)
  }

  if (wantFresh) {
    rmSync(WORK, { recursive: true, force: true })
  }
  mkdirSync(DATA, { recursive: true })

  const env = {
    ...process.env,
    // 1. 空数据目录：等价于「刚装完的机器」
    WISHFULCLAW_DATA_DIR: DATA,
    // 项目目录也换掉，避免落到仓库里那份 .wishful-work
    WISHFULCLAW_PROJECT_DIR: '.wishful-work-probe',
    // 2. 收窄 PATH：等价于「没有 node / npm」
    PATH: CLEAN_PATH,
    // 3. 固定入口：堵掉 entry.rs:48 偷吃开发树那条路
    WISHFUL_CLAW_SIDECAR_ENTRY: SIDECAR_ENTRY
  }
  // 探针环境里不允许出现会改变解析结果的变量，否则测的又不是干净机器了。
  for (const key of ['WISHFUL_CLAW_NODE', 'WISHFULCLAW_ALLOW_SHARED_DATA_DIR']) {
    delete env[key]
  }

  log('启动探针实例')
  log(`  安装目录（release 布局）  ${RELEASE}`)
  log(`  数据目录（每次可清空）    ${DATA}`)
  log(`  sidecar 入口（强制指定）  ${SIDECAR_ENTRY}`)
  log(`  PATH                     ${CLEAN_PATH}`)
  log(`  node 解析结果             预期落到字面量 "node" → 干净机器上应当失败`)

  const child = spawn(EXE, [], {
    cwd: ROOT,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  })
  child.unref()

  writeFileSync(STATE, JSON.stringify({ pid: child.pid, startedAt: Date.now(), data: DATA }))

  log(`已启动 pid ${child.pid}`)
  log(`日志：${join(DATA, 'logs')}`)
  log('结束：node scripts/probe-clean.mjs --stop')
}

// ── 状态 ────────────────────────────────────────────────────────────

function status() {
  const state = readState()
  if (!state) {
    log('没有探针记录')
    return
  }
  const running = alive(state.pid)
  log(`pid ${state.pid}  ${running ? '仍在运行' : '已退出'}`)
  log(`数据目录 ${state.data}`)
  const logDir = join(state.data, 'logs')
  if (existsSync(logDir)) log(`日志 ${logDir}`)
}

if (wantStop) {
  stopProbe()
  if (!args.has('--keep-dir')) rmSync(WORK, { recursive: true, force: true })
  log('已清理')
} else if (wantStatus) {
  status()
} else if (wantCheck) {
  const problems = checkLayout()
  if (problems.length) {
    console.error('[probe] 布局有问题：')
    for (const p of problems) console.error(`  - ${p}`)
    process.exitCode = 1
  } else {
    log('布局就绪')
    log(`  exe      ${EXE}`)
    log(`  sidecar  ${SIDECAR_ENTRY}`)
    log(`  worker   ${WORKER}`)
  }
} else {
  start()
}
