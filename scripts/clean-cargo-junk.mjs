/*
 * T-364：`src/tauri/target/` 的"历史分叉"清理器。
 *
 * ## 为什么要有这个
 *
 * cargo 给每个编译单元算一个元数据 hash，产物目录名就叫 `<crate>-<hash>`：
 *
 *   target/debug/incremental/wishful_claw-3i0r56mox7j3w/
 *   target/debug/.fingerprint/wishful-claw-1944b0ab8155de22/
 *   target/debug/deps/wishful_claw-3e88bf86d49770c8.exe（+ .pdb/.d 同单元）
 *
 * hash 由依赖链 / features / profile / rustflags 决定 —— 任何一项变化就是**另一个单元**，
 * 另开一组目录，而**旧的那组 cargo 永不回收**（只有 `cargo clean` 才收）。
 * 实测 2026-11-17：同一个 crate 在 `debug/incremental` 里存了 5 份、每份 ≈1.2 GB。
 *
 * 本脚本做的事就一句：**每个 crate 只留最新那一份，其余删掉**。
 * 顺带把 `release/bundle/nsis/` 里非当前版号的安装包清掉（T-295 在归集入口做过一次，
 * 但那只清 `release/` 的拷贝，`target/` 里的源目录照样堆）。
 *
 * ## 为什么默认 dry-run
 *
 * 删的是构建产物，误删的代价只是重编，但"删之前不知道会删多少"不可接受。
 * 所以默认只打印清单与回收量，`--apply` 才动手；动手前会检查 cargo/rustc 是否在跑 ——
 * 边编边删是唯一真会出事的场景。
 *
 * ## 用法
 *
 *   node scripts/clean-cargo-junk.mjs                    # dry-run，打印将删什么
 *   node scripts/clean-cargo-junk.mjs --apply            # 真删
 *   node scripts/clean-cargo-junk.mjs --json --apply     # 机器可读（回归用）
 *   node scripts/clean-cargo-junk.mjs --target <dir>     # 换目录（回归用）
 *   node scripts/clean-cargo-junk.mjs --version 2.0.1    # 指定"当前版号"（默认读 tauri.conf.json）
 *   node scripts/clean-cargo-junk.mjs --force            # 明知 cargo 在跑也要删
 *   node scripts/clean-cargo-junk.mjs --drop-incremental # 整个 incremental/ 全丢（见下）
 *
 * ## `--drop-incremental` 为什么存在
 *
 * `[profile.dev] incremental = false`（T-364-A）之后，`incremental/` 里所有目录对 cargo 都是
 * **死数据**：不会被读、不会被更新、也不会自己消失。实测 2026-11-17 留着 2 GB ——
 * 一份旧 profile 的 `wishful_claw-*`（1.26 GB）+ 一个**已退役 crate** 的
 * `wishful_claw_shell-*`（765 MB，源码都删了）。
 * 默认的"每个 crate 留最新一份"对这种情况无能为力（每个 crate 恰好只剩一份），
 * 所以给一个显式开关：开增量编译才不许带它，否则整目录该丢。
 *
 * 退出码：0 正常；1 目标目录不存在 / 被占用拒绝。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TAURI_DIR = join(REPO, 'src', 'tauri')

// ── 参数 ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const apply = argv.includes('--apply')
const asJson = argv.includes('--json')
const force = argv.includes('--force')
const dropIncremental = argv.includes('--drop-incremental')
const flagValue = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

const targetDir = resolve(flagValue('--target') ?? join(TAURI_DIR, 'target'))
if (!existsSync(targetDir)) {
  console.error(`[clean-target] 目标目录不存在：${targetDir}`)
  process.exit(1)
}

const conf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
const productName = conf.productName
const currentVersion = flagValue('--version') ?? conf.version

const rel = (p) => p.slice(targetDir.length).replace(/^[\\/]/, '')

// ── 占用检查：边编边删是唯一真会出事的场景 ──────────────────────────────
function busyProcesses() {
  // 回归专用：真实环境里没法凭空造一个正在跑的 cargo，用这个参数注入名字，
  // 把「占用就拒绝」这条分支也钉进自动用例（tests/clean-cargo-junk）。
  if (argv.includes('--pretend-busy')) return [flagValue('--pretend-busy') ?? 'cargo.exe']
  const names = new Set(['cargo.exe', 'cargo', 'rustc.exe', 'rustc'])
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync('tasklist', ['/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
        : execFileSync('ps', ['-A', '-o', 'comm='], { encoding: 'utf8' })
    const hits = out
      .split('\n')
      .map((line) => line.trim().split(',')[0].replace(/^"|"$/g, '').trim())
      .filter((name) => names.has(name.toLowerCase()))
    return [...new Set(hits)]
  } catch {
    return [] // 拿不到进程列表就别拦人：dry-run 本来就是只读
  }
}

if (apply && !force) {
  const busy = busyProcesses()
  if (busy.length) {
    console.error(`[clean-target] 拒绝执行：${busy.join('、')} 正在跑，删 target 会打架。`)
    console.error('   等构建结束再来；确认无碍可加 --force。')
    process.exit(1)
  }
}

// ── 分组规则 ────────────────────────────────────────────────────────────
// `.fingerprint` 目录名与 `deps` 文件名里的 hash 是 16 位十六进制。
const HASH16 = '[0-9a-f]{16}'
const FINGERPRINT_DIR = new RegExp(`^(.+)-(${HASH16})$`)
// `incremental` 的 hash 是 13 位左右的小写字母数字（base36 风格），长度给点余量。
const INCREMENTAL_DIR = new RegExp(`^(.+)-([0-9a-z]{12,17})$`)
// `deps` 里的产物：`<crate>-<hash>.<ext>`。扩展名白名单，避免碰到别的文件。
const DEPS_FILE = new RegExp(`^(.+)-(${HASH16})\\.(exe|pdb|dll|rlib|rmeta|d|lib|exp)$`)

function entrySize(path) {
  try {
    const st = statSync(path)
    if (!st.isDirectory()) return st.size
    let total = 0
    for (const child of readdirSync(path)) total += entrySize(join(path, child))
    return total
  } catch {
    return 0
  }
}

const removed = []
const kept = []
let plannedBytes = 0

function drop(path, kind) {
  const bytes = entrySize(path)
  removed.push({ kind, path: rel(path), bytes })
  plannedBytes += bytes
  if (apply) rmSync(path, { recursive: true, force: true })
}

function keep(path, kind) {
  kept.push({ kind, path: rel(path) })
}

/**
 * 组内最新时间。**目录自身不参与** —— 它的 mtime 只在增删条目时变，不反映编译时间
 * （注释早就这么写着，但旧实现把 `st.mtimeMs` 当了初始值，于是两个同时创建的目录会
 * 因为「自身 mtime 谁晚」而排错序；夹具里两个目录落在同一时钟粒度时就直接红了。
 * 空目录返回 0，当作最旧——它本来就没价值）。
 */
function newestMtime(path) {
  try {
    const st = statSync(path)
    if (!st.isDirectory()) return st.mtimeMs
    let newest = 0
    for (const child of readdirSync(path)) newest = Math.max(newest, newestMtime(join(path, child)))
    return newest
  } catch {
    return 0
  }
}

/**
 * 目录型（`.fingerprint` / `incremental`）：每个 crate 留 mtime 最新的一份，
 * 时间取组内**最深子项**（见 newestMtime）。
 */
function pruneDirs(parent, pattern, kind) {
  if (!existsSync(parent)) return
  const groups = new Map()
  for (const name of readdirSync(parent)) {
    const m = pattern.exec(name)
    if (!m) continue
    const [, crate] = m
    if (!groups.has(crate)) groups.set(crate, [])
    const full = join(parent, name)
    groups.get(crate).push({ path: full, mtime: newestMtime(full) })
  }
  for (const [, items] of groups) {
    items.sort((a, b) => b.mtime - a.mtime)
    keep(items[0].path, kind)
    for (const stale of items.slice(1)) drop(stale.path, kind)
  }
}

/**
 * 文件型（`deps`）：`<crate>-<hash>.{exe,pdb,d,rlib,…}` 里同一个 hash 属于**同一个编译单元**，
 * 必须整组同留同删 —— 只删 `.pdb` 留 `.exe`，cargo 会认为产物完整，其实是断的。
 *
 * 所以是两级分组：crate → 单元(hash) → 文件；按单元的 mtime 选一个单元留下。
 */
function pruneDepFiles(parent) {
  if (!existsSync(parent)) return
  const byCrate = new Map() // crate -> Map(hash -> [{path, mtime}])
  for (const name of readdirSync(parent)) {
    const m = DEPS_FILE.exec(name)
    if (!m) continue
    const [, crate, hash] = m
    if (!byCrate.has(crate)) byCrate.set(crate, new Map())
    const units = byCrate.get(crate)
    if (!units.has(hash)) units.set(hash, [])
    const full = join(parent, name)
    units.get(hash).push({ path: full, mtime: statSync(full).mtimeMs })
  }
  for (const [, units] of byCrate) {
    const ordered = [...units.entries()]
      .map(([hash, files]) => ({
        hash,
        files,
        mtime: files.reduce((max, f) => Math.max(max, f.mtime), 0)
      }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const file of ordered[0].files) keep(file.path, 'debug/deps')
    for (const stale of ordered.slice(1)) for (const file of stale.files) drop(file.path, 'debug/deps')
  }
}

/** `release/bundle/nsis/` 只留当前版号的安装包及其签名。 */
function pruneInstallerBundles() {
  const nsisDir = join(targetDir, 'release', 'bundle', 'nsis')
  if (!existsSync(nsisDir)) return
  const prefix = `${productName}_${currentVersion}_`
  const all = readdirSync(nsisDir)
  const matching = all.filter((n) => /[-_]setup\.exe$/i.test(n) && n.startsWith(prefix))
  if (matching.length === 0) {
    // 一个都不匹配就**什么都不删**：宁可留着旧包，也不能把唯一一份删掉。
    keep(`${nsisDir}  （没有匹配 ${prefix} 的包，整段跳过）`, 'bundle')
    return
  }
  for (const name of all) {
    const isInstaller = /[-_]setup\.exe(\.sig)?$/i.test(name)
    if (!isInstaller) continue
    const full = join(nsisDir, name)
    if (name.startsWith(prefix)) keep(full, 'bundle')
    else drop(full, 'bundle')
  }
}

// ── 跑 ──────────────────────────────────────────────────────────────────
for (const profile of ['debug', 'release']) {
  const dir = join(targetDir, profile)
  if (!existsSync(dir)) continue
  pruneDirs(join(dir, '.fingerprint'), FINGERPRINT_DIR, `${profile}/.fingerprint`)
  const inc = join(dir, 'incremental')
  if (dropIncremental) {
    // 整目录丢弃：增量编译已关，这些目录对 cargo 没有意义（见文件头）。
    if (existsSync(inc) && readdirSync(inc).length > 0) drop(inc, `${profile}/incremental`)
  } else {
    pruneDirs(inc, INCREMENTAL_DIR, `${profile}/incremental`)
  }
  pruneDepFiles(join(dir, 'deps'))
}
pruneInstallerBundles()

// ── 汇报 ────────────────────────────────────────────────────────────────
// 同一 crate 在不同 profile 下的 .fingerprint 目录名相同，kind 里已带 profile 前缀，
// 但 `deps` 复用同一段代码，回写时统一成所在 profile —— 这里按路径前缀修正一次。
for (const item of removed) {
  if (item.kind !== 'debug/deps') continue
  if (item.path.startsWith(`release${sep}`)) item.kind = 'release/deps'
}

const byKind = {}
for (const item of removed) {
  byKind[item.kind] = byKind[item.kind] ?? { count: 0, bytes: 0 }
  byKind[item.kind].count += 1
  byKind[item.kind].bytes += item.bytes
}
const mb = (n) => (n / 1024 / 1024).toFixed(1)

if (asJson) {
  console.log(
    JSON.stringify({ target: targetDir, apply, version: currentVersion, removed, kept, byKind, bytes: plannedBytes }, null, 2)
  )
} else {
  console.log(`[clean-target] ${apply ? 'APPLY' : 'dry-run'}  ${targetDir}${dropIncremental ? '  （--drop-incremental：整目录丢）' : ''}`)
  console.log(`  当前版号：${productName}_${currentVersion}_（安装包只保留这一份）`)
  if (removed.length === 0) {
    console.log('  没有可清的历史分叉（每个 crate 只剩一份）。')
  } else {
    for (const [kind, stat] of Object.entries(byKind)) {
      console.log(`  ${kind.padEnd(22)} 删 ${String(stat.count).padStart(4)} 项，回收 ${mb(stat.bytes)} MB`)
    }
    console.log(`  ${'合计'.padEnd(20)} 删 ${String(removed.length).padStart(4)} 项，回收 ${mb(plannedBytes)} MB`)
    if (!apply) console.log('  （dry-run：什么都没删。要真删加 --apply）')
  }
}
