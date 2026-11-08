/*
 * 把一份现成数据目录「灌」进打包版的数据目录（`~/.wishful-claw-tauri`）。
 *
 * 为什么需要它
 * ------------
 * 安装器装出来的版本是**全新空库**：没有 provider、没有会话、没有插件配置，
 * 首次打开走引导页。想让它开箱就能用，得把 dev 库（或正式库）搬过去。
 *
 * 为什么不能直接 `Copy-Item` 整个目录
 * -----------------------------------
 * 1. **index.db 是 WAL 模式且可能正被另一个实例写**。直接拷 `.db` 会拿到一个
 *    缺了最新 WAL 页的库，轻则丢最后几条消息，重则报 `database disk image is malformed`。
 *    这里用 SQLite 的 `VACUUM INTO` 生成一致快照 —— 它能在一个正在被写的库上
 *    拿到某个时刻的完整镜像。
 * 2. **缓存目录占了九成体积**：dev 库里 `electron-user-data` 768 MB、`webview` 470 MB、
 *    `screenshots` 152 MB、`webview-plugins` 71 MB。这些是 WebView2/Electron 的
 *    磁盘缓存与网页数据，搬过去只会让新库一启动就几十万文件。所以走白名单，
 *    不搬缓存。
 *
 * 用法
 * ----
 *   node scripts/init-packaged-data.mjs --dry-run       先看要拷什么
 *   node scripts/init-packaged-data.mjs                 从 dev 库灌进打包版库
 *   node scripts/init-packaged-data.mjs --from=prod     从正式库灌（⚠️ 先备份）
 *   node scripts/init-packaged-data.mjs --force         目标已有数据时覆盖
 *   node scripts/init-packaged-data.mjs --with-screenshots   连截图一起搬（+150 MB）
 */

import { DatabaseSync } from 'node:sqlite'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  copyFileSync
} from 'node:fs'
import { join, resolve, basename } from 'node:path'

const HOME = process.env.USERPROFILE || process.env.HOME
if (!HOME) {
  console.error('[init] 找不到 USERPROFILE / HOME')
  process.exit(1)
}

const DIRS = {
  prod: '.wishful-claw',
  dev: '.wishful-claw-tauri-dev',
  packaged: '.wishful-claw-tauri'
}

// ── 参数 ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const force = argv.includes('--force')
const withScreenshots = argv.includes('--with-screenshots')
const fromArg = argv.find((a) => a.startsWith('--from='))
const toArg = argv.find((a) => a.startsWith('--to='))

function log(msg) {
  console.log(`[init] ${msg}`)
}

// ── 源 / 目标 ─────────────────────────────────────────────────────────
let src
if (fromArg) {
  const v = fromArg.slice('--from='.length)
  src = DIRS[v] ? join(HOME, DIRS[v]) : resolve(v)
} else {
  src = join(HOME, DIRS.dev)
}
const dst = toArg ? resolve(toArg.slice('--to='.length)) : join(HOME, DIRS.packaged)

if (!existsSync(src)) {
  console.error(`[init] 源数据目录不存在：${src}`)
  process.exit(1)
}
if (resolve(src) === resolve(dst)) {
  console.error('[init] 源和目标是同一个目录，没有意义')
  process.exit(1)
}

// 正式库灌进打包版库是可行但高风险的动作：两边共用一份来源，
// 一旦打包版跑了写操作，回灌正式库就会串。必须先自己备份。
if (resolve(src) === resolve(join(HOME, DIRS.prod)) && !argv.includes('--i-backed-up')) {
  console.error(
    `[init] 拒绝执行：源是正式库 ${src}\n` +
      '       先手动备份一份，确认后加 --i-backed-up 再来。'
  )
  process.exit(1)
}

// ── 白名单：只搬「数据和配置」，不搬「缓存」 ─────────────────────────
//
// 判定标准：删掉之后用户会觉得「我的东西没了」就搬；删掉之后只是「重新生成
// 一次」，就不搬。
const DATA_DIRS = [
  'ai-provider', // 服务商 + key
  'settings', // 壳与渲染层设置
  'plugins', // 插件产物
  'plugin-assets', // 插件资产
  'extensions', // 扩展
  'personas', // 人设
  'agents', // 子 agent 配置
  'prompts', // 提示词
  'memory', // 长期记忆文件
  'commands', // 自定义命令
  'projects', // 项目登记
  'images', // 聊天图片
  'clipboard-images', // 剪贴板图片
  'uwp-icons' // UWP 应用图标（与 uwp-apps.json 配对）
]

const DATA_FILES = [
  'MEMORY.md',
  'SOUL.md',
  'USER.md',
  'config.json',
  'plugins.json',
  'extensions.json',
  'extensions-storage.json',
  'launcher-config.json',
  'main-window-config.json',
  'input-drafts.json',
  'memory-organization-log.json',
  'mcp-servers.json',
  'clipboard-history.json',
  'clipboard-config.json',
  'uwp-apps.json',
  'workbuddy-checkin.json'
]

// 明确不搬的，写在这里是为了下次别再纠结：
//   webview / electron-user-data / webview-plugins  ← 浏览器磁盘缓存，几十万文件
//   screenshots                                     ← 默认不搬，要就加 --with-screenshots
//   spill / logs / tmp / t087 / crash-dumps         ← 临时与日志
//   shell.lock                                      ← 锁文件，搬过去会让新实例以为已有实例在跑
const SKIP_ALWAYS = [
  'webview',
  'electron-user-data',
  'webview-plugins',
  'spill',
  'logs',
  'tmp',
  't087',
  'crash-dumps',
  'shell.lock',
  'index.db-shm',
  'index.db-wal'
]

// ── 目标检查 ─────────────────────────────────────────────────────────
const dstDb = join(dst, 'index.db')
if (existsSync(dstDb) && !force) {
  console.error(
    `[init] 目标已有数据库：${dstDb}\n` +
      '       确认要覆盖就加 --force（会先把它挪成 index.db.bak-<时间戳>）'
  )
  process.exit(1)
}

// ── 执行 ─────────────────────────────────────────────────────────────
log(`源    ${src}`)
log(`目标  ${dst}`)
log(dryRun ? '模式  演练（不写任何文件）' : '模式  执行')

if (!dryRun) mkdirSync(dst, { recursive: true })

let totalFiles = 0
let totalBytes = 0
const report = []

function record(label, files, bytes) {
  totalFiles += files
  totalBytes += bytes
  report.push({ label, files, bytes })
}

// 1) index.db —— 一致快照
const srcDb = join(src, 'index.db')
if (existsSync(srcDb)) {
  if (dryRun) {
    const mb = statSync(srcDb).size / 1048576
    log(`将快照 index.db（源 ${mb.toFixed(1)} MB，VACUUM INTO 一致快照）`)
    record('index.db（快照）', 1, statSync(srcDb).size)
  } else {
    if (existsSync(dstDb)) {
      const bak = `${dstDb}.bak-${Date.now()}`
      rmSync(bak, { force: true })
      cpSync(dstDb, bak)
      log(`旧库已备份：${bak}`)
      for (const suffix of ['-wal', '-shm']) {
        rmSync(dstDb + suffix, { force: true })
      }
    }
    rmSync(dstDb, { force: true })
    const t0 = Date.now()
    const db = new DatabaseSync(srcDb, { readOnly: true })
    try {
      db.exec(`VACUUM INTO '${dstDb.replaceAll('\\', '/')}'`)
    } finally {
      db.close()
    }
    const ms = Date.now() - t0
    const bytes = statSync(dstDb).size
    // 快照出来必须是可读的库，否则后面全白干
    const check = new DatabaseSync(dstDb, { readOnly: true })
    const sessions = check.prepare('SELECT count(*) AS c FROM sessions').get()
    const messages = check.prepare('SELECT count(*) AS c FROM messages').get()
    check.close()
    log(
      `index.db 快照完成 ${(bytes / 1048576).toFixed(1)} MB / ${ms} ms｜` +
        `sessions=${sessions.c} messages=${messages.c}`
    )
    record('index.db（快照）', 1, bytes)
  }
} else {
  log('源里没有 index.db，跳过（会得到一个空会话库）')
}

// 2) 白名单目录
for (const name of DATA_DIRS) {
  const p = join(src, name)
  if (!existsSync(p)) continue
  const [files, bytes] = measure(p)
  if (files === 0) continue
  if (!dryRun) copyTree(p, join(dst, name))
  log(`目录 ${name}  ${files} 文件  ${(bytes / 1048576).toFixed(1)} MB`)
  record(name, files, bytes)
}

// 3) 白名单文件
for (const name of DATA_FILES) {
  const p = join(src, name)
  if (!existsSync(p)) continue
  const bytes = statSync(p).size
  if (!dryRun) copyFileSync(p, join(dst, name))
  record(name, 1, bytes)
}

// 4) 截图（可选）
if (withScreenshots) {
  const p = join(src, 'screenshots')
  if (existsSync(p)) {
    const [files, bytes] = measure(p)
    if (!dryRun) copyTree(p, join(dst, 'screenshots'))
    log(`目录 screenshots  ${files} 文件  ${(bytes / 1048576).toFixed(1)} MB`)
    record('screenshots', files, bytes)
  }
}

// 5) 报告
console.log('')
log('─────── 汇总 ───────')
for (const r of report.sort((a, b) => b.bytes - a.bytes)) {
  console.log(
    `  ${(r.bytes / 1048576).toFixed(1).padStart(8)} MB  ${String(r.files).padStart(6)} 文件  ${r.label}`
  )
}
console.log(
  `  ${(totalBytes / 1048576).toFixed(1).padStart(8)} MB  ${String(totalFiles).padStart(6)} 文件  合计`
)
console.log('')
log(`跳过（缓存/临时/锁）：${SKIP_ALWAYS.join('、')}`)
if (!withScreenshots) log('跳过 screenshots（要就加 --with-screenshots）')

if (dryRun) {
  log('演练结束，未写入任何文件')
} else {
  log(`完成。启动打包版即可看到这些数据：${dst}`)
  log('注意：打包版与 dev 壳不能同时用同一个数据目录（单实例锁按 data_dir 区分）')
}

function measure(dir) {
  let files = 0
  let bytes = 0
  const walk = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, e.name)
      if (e.isDirectory()) walk(q)
      else {
        files++
        bytes += statSync(q).size
      }
    }
  }
  walk(dir)
  return [files, bytes]
}

// 为什么不用 `cpSync(recursive)`：Windows 上目标目录已存在时它会抛
// `EIO: Access is denied`（目标 ai-provider 是打包版第一次跑时自己建的，
// 已经在）。自实现递归，逐文件覆盖，行为可预期。
function copyTree(from, to) {
  mkdirSync(to, { recursive: true })
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const s = join(from, e.name)
    const d = join(to, e.name)
    if (e.isDirectory()) copyTree(s, d)
    else copyFileSync(s, d)
  }
}

// 让未使用变量检查闭嘴（SKIP_ALWAYS / basename 只在文档意义上存在）
void SKIP_ALWAYS
void basename
