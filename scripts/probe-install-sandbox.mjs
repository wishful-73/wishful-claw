/*
 * 装机探针的状态保护壳 —— T-561。
 *
 * 为什么需要它：NSIS 安装器**不知道**自己被 `/D=` 指到了临时目录。写
 * `HKCU\Software\wishfulwork\WishfulWork`、写卸载键、建桌面与开始菜单快捷方式
 * 这几件事是全局且无条件的，于是「装到 %TEMP% 里试一下」等价于「把真机的安装
 * 登记整体改写到 %TEMP%」。沙箱删掉之后，桌面和开始菜单的图标都点不开，设置里的
 * 「卸载」也会失败 —— 症状看起来像产品 bug，其实是探针没收拾现场。
 *
 * 这个脚本**不装任何东西**，只负责：装之前把现场拍下来，装之后原样还回去，
 * 并且逐项比对，不等就 exit 非零（污染不许静默通过）。
 *
 * 用法：
 *   node scripts/probe-install-sandbox.mjs --status              看现场（等价 Get-InstallHealth）
 *   node scripts/probe-install-sandbox.mjs --snapshot            只拍快照，打印快照目录
 *   node scripts/probe-install-sandbox.mjs --verify              与最近一次快照逐项比对
 *   node scripts/probe-install-sandbox.mjs --restore             还原并比对
 *   node scripts/probe-install-sandbox.mjs --run --installer <setup.exe> [/D 用的沙箱目录]
 *
 * `--run` 的顺序是「快照 → 装到沙箱 → 还原 → 比对」，**还原放在 finally 里**，
 * 安装器崩了、超时了、退出码非零，照样还原 —— 这正是当初缺的那一步。
 *
 * 快照落在 %TEMP%\ww-install-guard\<时间戳>\，`reg export` 出来的 .reg 也能手工
 * 双击还原，不留只有这个脚本才读得懂的格式。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const MANU_KEY = 'HKCU\\Software\\wishfulwork\\WishfulWork'
const UNINST_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WishfulWork'
// both/currentUser 两种安装模式下安装器都写了 HKCU；perMachine 会写 HKLM。
// 两个根都拍，才不至于「本来有、还原时漏掉」。
const MANU_KEY_HKLM = 'HKLM\\Software\\wishfulwork\\WishfulWork'
const UNINST_KEY_HKLM = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WishfulWork'

const KEYS = [MANU_KEY, UNINST_KEY, MANU_KEY_HKLM, UNINST_KEY_HKLM]

const GUARD_ROOT = join(tmpdir(), 'ww-install-guard')
const POINTER = join(GUARD_ROOT, 'latest.json')

/**
 * 快照格式版本。指纹是「`reg query` 解码后的文本」，解码口径一变（比如从 UTF-8 改成
 * 按 OEM 代码页解），旧快照就和新快照不可比 —— 比出来的全是假差异。宁可直接拒绝，
 * 也不要拿两份不同口径的指纹糊着比。
 */
const SNAPSHOT_VERSION = 2

const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const valueOf = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

function log(msg) {
  console.log(`[guard] ${msg}`)
}

function fail(msg) {
  console.error(`[guard] ${msg}`)
  process.exit(1)
}

// ── 注册表 ─────────────────────────────────────────────────────────

/**
 * `reg.exe` 按**控制台 OEM 代码页**输出，中文机器上是 GBK(936)。Node 默认按 UTF-8 解，
 * 于是「(默认)」变成「(Ĭ��)」—— 比对还能过（两次都乱得一样），但报告给人看没法看。
 * 这里问一次 `chcp` 拿到真实代码页，按它解码。取不到就退回 UTF-8。
 */
let cachedCodepage
function systemCodepage() {
  if (cachedCodepage !== undefined) return cachedCodepage
  const r = spawnSync('cmd', ['/c', 'chcp'], { encoding: 'utf8', windowsHide: true })
  const m = (r.stdout ?? '').match(/(\d{3,5})/)
  cachedCodepage = m ? m[1] : null
  return cachedCodepage
}

function decodeReg(buffer) {
  const cp = systemCodepage()
  const label = cp === '65001' ? 'utf-8' : cp === '936' ? 'gbk' : cp === '950' ? 'big5' : 'utf-8'
  try {
    return new TextDecoder(label).decode(buffer)
  } catch {
    return buffer.toString('utf8')
  }
}

/** reg export 一个键。键不存在时返回 null —— 这是「本来就没有」的正常状态。 */
function exportKey(key, file) {
  const r = spawnSync('reg', ['export', key, file, '/y'], { encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) {
    if (existsSync(file)) rmSync(file, { force: true })
    return null
  }
  return file
}

/** reg query 一个键的全部内容，用作指纹。键不存在返回 null。 */
function queryKey(key) {
  const r = spawnSync('reg', ['query', key, '/s'], { windowsHide: true })
  if (r.status !== 0) return null
  // 去掉空行与行尾空格，避免无关的排版差异被当成「变了」
  return decodeReg(r.stdout)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.length > 0)
    .join('\n')
}

function importKey(file) {
  const r = spawnSync('reg', ['import', file], { encoding: 'utf8', windowsHide: true })
  return r.status === 0
}

function deleteKey(key) {
  const scope = key.slice(0, 4).toLowerCase() === 'hklm' ? 'HKLM' : 'HKCU'
  const rest = key.slice(5)
  spawnSync('reg', ['delete', scope, rest, '/f'], { stdio: 'ignore', windowsHide: true })
}

// ── 快捷方式 ───────────────────────────────────────────────────────

/**
 * 桌面 / 开始菜单的真实路径从注册表读，不自己拼。
 * 桌面可能被重定向到 OneDrive，开始菜单可能被策略改过 —— 安装器用的是 shell 给的
 * `$DESKTOP` / `$SMPROGRAMS`，我们照着同一份真相走，否则拍下来的是另一个目录。
 */
function shellFolder(valueName) {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'
  const r = spawnSync('reg', ['query', key, '/v', valueName], { encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) return null
  const m = r.stdout.match(/REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m)
  if (!m) return null
  const expanded = m[1].replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? '')
  return expanded
}

function shortcutTargets() {
  const desktop = shellFolder('Desktop')
  const programs = shellFolder('Programs')
  const targets = []
  if (desktop) {
    targets.push({
      kind: 'file',
      label: '桌面快捷方式',
      path: join(desktop, 'WishfulWork.lnk')
    })
  }
  if (programs) {
    targets.push({
      kind: 'dir',
      label: '开始菜单文件夹',
      path: join(programs, 'WishfulWork')
    })
  }
  return targets
}

function sha256(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

/** 目录/文件的指纹：不存在的记 null，存在则记下内容哈希清单。 */
function fingerprintPath(target) {
  if (!existsSync(target.path)) return null
  if (target.kind === 'file') return { file: sha256(target.path) }
  const entries = []
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      const st = statSync(full)
      if (st.isDirectory()) walk(full, rel)
      else entries.push({ rel, hash: sha256(full) })
    }
  }
  walk(target.path, '')
  return { dir: entries }
}

function backupPath(target, dir) {
  if (!existsSync(target.path)) return null
  const dest = join(dir, `shortcut-${target.label.replace(/[^\w\u4e00-\u9fa5-]/g, '_')}`)
  if (target.kind === 'file') {
    mkdirSync(dest, { recursive: true })
    const file = join(dest, 'WishfulWork.lnk')
    copyFileSync(target.path, file)
    return file
  }
  mkdirSync(dest, { recursive: true })
  const walk = (from, to) => {
    mkdirSync(to, { recursive: true })
    for (const name of readdirSync(from)) {
      const f = join(from, name)
      const t = join(to, name)
      if (statSync(f).isDirectory()) walk(f, t)
      else copyFileSync(f, t)
    }
  }
  walk(target.path, dest)
  return dest
}

function restorePath(target, backup) {
  if (!backup) {
    // 装之前没有 → 装之后也不该有
    if (existsSync(target.path)) rmSync(target.path, { recursive: true, force: true })
    return
  }
  if (target.kind === 'file') {
    const file = join(backup, 'WishfulWork.lnk')
    if (existsSync(file)) {
      mkdirSync(join(target.path, '..'), { recursive: true })
      copyFileSync(file, target.path)
    }
    return
  }
  rmSync(target.path, { recursive: true, force: true })
  const walk = (from, to) => {
    mkdirSync(to, { recursive: true })
    for (const name of readdirSync(from)) {
      const f = join(from, name)
      const t = join(to, name)
      if (statSync(f).isDirectory()) walk(f, t)
      else copyFileSync(f, t)
    }
  }
  walk(backup, target.path)
}

// ── 快照 ───────────────────────────────────────────────────────────

function captureSnapshot() {
  mkdirSync(GUARD_ROOT, { recursive: true })
  const stamp = new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14)
  const dir = mkdtempSync(join(GUARD_ROOT, `${stamp}-`))

  const keys = {}
  for (const key of KEYS) {
    const safe = key.replace(/[\\]/g, '_')
    const file = exportKey(key, join(dir, `${safe}.reg`))
    keys[key] = { regFile: file ? `${safe}.reg` : null, fingerprint: queryKey(key) }
  }

  const shortcuts = shortcutTargets().map((t) => ({
    ...t,
    backup: backupPath(t, dir) ? true : null,
    fingerprint: fingerprintPath(t)
  }))

  const snapshot = { version: SNAPSHOT_VERSION, dir, at: new Date().toISOString(), keys, shortcuts }
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snapshot, null, 2))
  writeFileSync(POINTER, JSON.stringify({ dir }, null, 2))
  return snapshot
}

function loadLatest() {
  if (!existsSync(POINTER)) fail('没有快照。先跑 --snapshot。')
  const { dir } = JSON.parse(readFileSync(POINTER, 'utf8'))
  const file = join(dir, 'snapshot.json')
  if (!existsSync(file)) fail(`快照记录指向 ${dir}，但快照文件不在了`)
  const snapshot = JSON.parse(readFileSync(file, 'utf8'))
  if (snapshot.version !== SNAPSHOT_VERSION) {
    fail(
      `最新快照是旧格式（v${snapshot.version ?? '无'}，当前 v${SNAPSHOT_VERSION}）：${dir}\n` +
        '  指纹口径变了，比出来的差异不可信。先跑 --snapshot 重新拍一份。'
    )
  }
  return snapshot
}

// ── 比对 ───────────────────────────────────────────────────────────

/** 逐行找第一处不同，用于把「哪里变了」说清楚 —— 只说「有内容/有内容」等于没说。 */
function firstDifferentLine(want, now) {
  if (!want || !now) return null
  const a = want.split('\n')
  const b = now.split('\n')
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return { line: i + 1, want: a[i] ?? '(缺行)', now: b[i] ?? '(缺行)' }
  }
  return null
}

function diffAgainst(snapshot) {
  const diffs = []

  for (const key of KEYS) {
    const want = snapshot.keys[key]?.fingerprint ?? null
    const now = queryKey(key)
    if (want !== now) {
      const line = firstDifferentLine(want, now)
      diffs.push({
        what: `注册表 ${key}`,
        want: want ? '有内容' : '不存在',
        now: now ? '有内容' : '不存在',
        detail: line ? `第 ${line.line} 行：快照「${line.want.trim()}」→ 现在「${line.now.trim()}」` : undefined
      })
    }
  }

  for (const target of shortcutTargets()) {
    const want = snapshot.shortcuts.find((s) => s.path === target.path)?.fingerprint ?? null
    const now = fingerprintPath(target)
    if (JSON.stringify(want) !== JSON.stringify(now)) {
      diffs.push({
        what: target.label,
        want: want ? '存在' : '不存在',
        now: now ? '存在' : '不存在',
        detail:
          want && now
            ? `内容不同：快照 ${JSON.stringify(want).slice(0, 160)} / 现在 ${JSON.stringify(now).slice(0, 160)}`
            : undefined
      })
    }
  }

  return diffs
}

function reportDiffs(diffs, context) {
  if (diffs.length === 0) {
    log(`${context}：与快照逐项一致 ✅`)
    return true
  }
  console.error(`[guard] ${context}：${diffs.length} 处不一致 ❌`)
  for (const d of diffs) {
    console.error(`  - ${d.what}：快照=${d.want}，现在=${d.now}`)
    if (d.detail) console.error(`      ${d.detail}`)
  }
  return false
}

// ── 还原 ───────────────────────────────────────────────────────────

function restore(snapshot) {
  for (const key of KEYS) {
    const entry = snapshot.keys[key]
    const had = entry?.regFile
    if (had) {
      const file = join(snapshot.dir, had)
      if (!existsSync(file)) {
        log(`快照缺 ${file}，跳过 ${key}`)
        continue
      }
      if (!importKey(file)) log(`reg import 失败：${key}`)
      else log(`已还原 ${key}`)
    } else {
      // 装之前没有这个键 —— 装出来的那份必须删掉，否则「全新安装」的假象会留下
      deleteKey(key)
      log(`已清除 ${key}（装之前不存在）`)
    }
  }

  for (const target of shortcutTargets()) {
    const entry = snapshot.shortcuts.find((s) => s.path === target.path)
    const dirName = `shortcut-${target.label.replace(/[^\w\u4e00-\u9fa5-]/g, '_')}`
    restorePath(target, entry?.backup ? join(snapshot.dir, dirName) : null)
    log(`已还原 ${target.label}`)
  }
}

// ── 跑安装器 ───────────────────────────────────────────────────────

function runInstaller() {
  const installer = valueOf('--installer')
  if (!installer) fail('--run 需要 --installer <path-to-setup.exe>')
  if (!existsSync(installer)) fail(`安装器不存在：${installer}`)

  const sandbox = valueOf('--sandbox') ?? join(tmpdir(), 'ww-install-sandbox')
  log(`安装器 ${installer}`)
  log(`沙箱   ${sandbox}`)

  const snapshot = captureSnapshot()
  log(`快照   ${snapshot.dir}`)

  let exitCode = null
  try {
    // /S 静默、/D= 指定目录。注意：/D 必须是最后一个参数，且不带引号 —— NSIS 的规矩。
    const r = spawnSync(installer, ['/S', `/D=${sandbox}`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10 * 60 * 1000
    })
    exitCode = r.status
    log(`安装器退出码 ${r.status}${r.signal ? `（signal ${r.signal}）` : ''}`)
  } finally {
    // 还原放在 finally：探针崩了、超时了、被杀了，现场都得还回去
    restore(snapshot)
    const diffs = diffAgainst(snapshot)
    const ok = reportDiffs(diffs, '还原后比对')
    rmSync(sandbox, { recursive: true, force: true })
    if (!ok) {
      console.error('[guard] 现场没有完全还原 —— 快照留在 ' + snapshot.dir + '，可手工 reg import')
      process.exitCode = 2
    } else if (exitCode !== 0) {
      process.exitCode = exitCode ?? 1
    }
  }
}

// ── 入口 ───────────────────────────────────────────────────────────

if (has('--run')) {
  runInstaller()
} else if (has('--snapshot')) {
  const s = captureSnapshot()
  log(`快照已存 ${s.dir}`)
} else if (has('--restore')) {
  const s = loadLatest()
  restore(s)
  const ok = reportDiffs(diffAgainst(s), '还原后比对')
  if (!ok) process.exitCode = 2
} else if (has('--verify')) {
  const s = loadLatest()
  const ok = reportDiffs(diffAgainst(s), '与快照比对')
  if (!ok) process.exitCode = 1
} else if (has('--status')) {
  log(`用户 ${homedir()}`)
  for (const key of KEYS) {
    const content = queryKey(key)
    log(`${key} → ${content ? '有内容' : '不存在'}`)
    if (content) {
      for (const line of content.split('\n').slice(1, 8)) console.log(`    ${line}`)
    }
  }
  for (const target of shortcutTargets()) {
    log(`${target.label} ${target.path} → ${existsSync(target.path) ? '存在' : '不存在'}`)
  }
} else {
  console.log(`用法：
  node scripts/probe-install-sandbox.mjs --status
  node scripts/probe-install-sandbox.mjs --snapshot
  node scripts/probe-install-sandbox.mjs --verify
  node scripts/probe-install-sandbox.mjs --restore
  node scripts/probe-install-sandbox.mjs --run --installer <setup.exe> [--sandbox <dir>]`)
}
