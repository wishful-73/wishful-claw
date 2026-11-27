// T-364 路 `scripts/clean-cargo-junk.mjs` 的回归：这个脚本删的是真实构建产物，
// 判据必须钉在「留哪一份、删哪一份」上，不能靠人眼看看体积。
//
// 夹具造一棵假的 `target/`：同一个 crate 两个编译单元（新旧各一），外加两处最容易
// 写错的地方 ——
//
//   1. `tauri` 与 `tauri-build` 这种**前缀相似**的 crate 名，分组时不许被并成一个；
//   2. `deps` 里同一个 `<crate>-<hash>` 的 `.exe/.pdb/.d` 是**一个单元**，必须整组同留同删
//      （只删 .pdb 留 .exe，cargo 会以为产物完整，其实是断的）。
//
// 另钉两条安全阀：默认 dry-run 一个字节都不删；cargo 在跑时 --apply 必须拒绝。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const REPO = resolve(__dirname, '../../..')
const SCRIPT = join(REPO, 'scripts', 'clean-cargo-junk.mjs')
const conf = JSON.parse(readFileSync(join(REPO, 'src', 'tauri', 'tauri.conf.json'), 'utf8'))
const CURRENT = conf.version
const OLD_VERSION = '1.0.6'

let checks = 0
function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}
function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

const OLD = new Date(Date.now() - 6 * 3600_000)
const NEW = new Date()

function touch(path: string, when: Date): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'x'.repeat(1024))
  utimesSync(path, when, when)
}

const root = mkdtempSync(join(tmpdir(), 'wc-clean-target-'))
const at = (...parts: string[]) => join(root, ...parts)

// ── 夹具 ────────────────────────────────────────────────────────────────
// .fingerprint：wishful-claw 新旧各一；tauri / tauri-build 前缀相似各一
touch(at('debug/.fingerprint/wishful-claw-aaaaaaaaaaaaaaaa/lib-wishful_claw-old'), OLD)
touch(at('debug/.fingerprint/wishful-claw-bbbbbbbbbbbbbbbb/lib-wishful_claw-new'), NEW)
touch(at('debug/.fingerprint/tauri-cccccccccccccccc/lib-tauri'), OLD)
touch(at('debug/.fingerprint/tauri-build-dddddddddddddddd/lib-tauri-build'), NEW)

// incremental：wishful_claw 新旧各一
touch(at('debug/incremental/wishful_claw-aaaaaaaaaaaaa/s-old-1-1/dep-graph.bin'), OLD)
touch(at('debug/incremental/wishful_claw-bbbbbbbbbbbbb/s-new-0-0/dep-graph.bin'), NEW)

// deps：同一单元三个扩展名（必须整组同留同删）+ 两个没有 hash 的当前产物
for (const ext of ['exe', 'pdb', 'd']) {
  touch(at(`debug/deps/wishful_claw-1111111111111111.${ext}`), OLD)
  touch(at(`debug/deps/wishful_claw-2222222222222222.${ext}`), NEW)
}
touch(at('debug/deps/wishful_claw.exe'), NEW)
touch(at('debug/deps/build-script-build.exe'), NEW)
touch(at('debug/build/foo-build/output'), NEW)

// bundle/nsis：旧版号两份（含 .sig）+ 当前版号两份
touch(at(`release/bundle/nsis/${conf.productName}_${OLD_VERSION}_x64-setup.exe`), OLD)
touch(at(`release/bundle/nsis/${conf.productName}_${OLD_VERSION}_x64-setup.exe.sig`), OLD)
touch(at(`release/bundle/nsis/${conf.productName}_${CURRENT}_x64-setup.exe`), NEW)
touch(at(`release/bundle/nsis/${conf.productName}_${CURRENT}_x64-setup.exe.sig`), NEW)

function run(...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, '--target', root, '--json', ...args], { encoding: 'utf8' })
  const start = (r.stdout || '').indexOf('{')
  const json = start >= 0 ? JSON.parse(r.stdout.slice(start)) : null
  return { status: r.status, json, stderr: r.stderr || '' }
}

try {
  // ── 判据 1：默认 dry-run，一个字节都不删 ──────────────────────────────
  const dry = run()
  eq(dry.status, 0, 'dry-run 退出码 0')
  eq(dry.json.apply, false, 'dry-run 的 apply 必须是 false')
  eq(dry.json.removed.length, 7, 'dry-run 应列出 7 项待删：1 指纹 + 1 增量 + 3 个旧 deps 文件 + 2 个旧安装包')
  check(existsSync(at('debug/.fingerprint/wishful-claw-aaaaaaaaaaaaaaaa')), 'dry-run 不许真删：旧指纹目录还在')
  check(existsSync(at('debug/deps/wishful_claw-1111111111111111.exe')), 'dry-run 不许真删：旧 deps 产物还在')
  check(dry.json.bytes > 0, 'dry-run 也要报出可回收字节数')

  // ── 判据 2：--apply 真删，且只删旧的 ──────────────────────────────────
  const applied = run('--apply', '--force')
  eq(applied.status, 0, '--apply 退出码 0')
  eq(applied.json.removed.length, 7, '--apply 删 7 项')

  check(!existsSync(at('debug/.fingerprint/wishful-claw-aaaaaaaaaaaaaaaa')), '旧指纹目录已删')
  check(existsSync(at('debug/.fingerprint/wishful-claw-bbbbbbbbbbbbbbbb')), '新指纹目录必须留')
  check(existsSync(at('debug/.fingerprint/tauri-cccccccccccccccc')), '`tauri` 与 `tauri-build` 不许被并组')
  check(existsSync(at('debug/.fingerprint/tauri-build-dddddddddddddddd')), '`tauri-build` 自己也只留一份')

  check(!existsSync(at('debug/incremental/wishful_claw-aaaaaaaaaaaaa')), '旧增量目录已删')
  check(existsSync(at('debug/incremental/wishful_claw-bbbbbbbbbbbbb/s-new-0-0/dep-graph.bin')), '新增量目录必须留')

  for (const ext of ['exe', 'pdb', 'd']) {
    check(!existsSync(at(`debug/deps/wishful_claw-1111111111111111.${ext}`)), `旧单元 .${ext} 同组一起删`)
    check(existsSync(at(`debug/deps/wishful_claw-2222222222222222.${ext}`)), `新单元 .${ext} 同组一起留`)
  }
  check(existsSync(at('debug/deps/wishful_claw.exe')), '没有 hash 的当前产物不许碰')
  check(existsSync(at('debug/deps/build-script-build.exe')), '不属于本规则的 deps 产物不许碰')
  check(existsSync(at('debug/build/foo-build/output')), '`debug/build` 不在本脚本范围，一行不许动')

  check(!existsSync(at(`release/bundle/nsis/${conf.productName}_${OLD_VERSION}_x64-setup.exe`)), '旧版号安装包已删')
  check(!existsSync(at(`release/bundle/nsis/${conf.productName}_${OLD_VERSION}_x64-setup.exe.sig`)), '旧版号 .sig 跟着删')
  check(existsSync(at(`release/bundle/nsis/${conf.productName}_${CURRENT}_x64-setup.exe`)), '当前版号安装包必须留')
  check(existsSync(at(`release/bundle/nsis/${conf.productName}_${CURRENT}_x64-setup.exe.sig`)), '当前版号 .sig 必须留')

  // ── 判据 3：幂等 —— 再删一次没有任何可删的 ────────────────────────────
  const again = run('--apply', '--force')
  eq(again.json.removed.length, 0, '第二次执行必须无事可做（每个 crate 只剩一份）')

  // ── 判据 4：占用即拒绝（cargo 在跑时不许动目录）─────────────────────
  touch(at('debug/.fingerprint/wishful-claw-9999999999999999/lib-newer'), new Date(Date.now() + 60_000))
  const busy = run('--apply', '--pretend-busy', 'cargo.exe')
  eq(busy.status, 1, 'cargo 在跑时 --apply 必须拒绝执行')
  check(busy.stderr.includes('拒绝执行'), `拒绝理由要说人话，实际：${busy.stderr.trim()}`)
  check(existsSync(at('debug/.fingerprint/wishful-claw-9999999999999999')), '拒绝时一个字节都不许删')
  rmSync(at('debug/.fingerprint/wishful-claw-9999999999999999'), { recursive: true, force: true })

  // ── 判据 5：版号对不上时，安装包一个都不删（宁可留着，不猜）───────────
  touch(at(`release/bundle/nsis/${conf.productName}_0.9.9_x64-setup.exe`), OLD)
  const mismatch = run('--apply', '--force', '--version', '9.9.9')
  eq(mismatch.json.removed.filter((i: { kind: string }) => i.kind === 'bundle').length, 0, '版号不匹配时不动安装包')
  check(
    existsSync(at(`release/bundle/nsis/${conf.productName}_0.9.9_x64-setup.exe`)),
    '被保护住的安装包必须还在'
  )

  // ── 判据 6：--drop-incremental 整目录丢，且只丢它 ───────────────────────
  // 增量编译已关（[profile.dev] incremental = false）之后，incremental/ 里每个 crate 恰好
  // 只剩一份旧单元，默认规则永远不删它 —— 得靠这个显式开关（实测 debug/incremental 2 GB 死数据）。
  check(existsSync(at('debug/incremental/wishful_claw-bbbbbbbbbbbbb')), '前置：唯一的增量目录还在（默认规则不删）')
  const dropped = run('--apply', '--force', '--drop-incremental')
  eq(dropped.status, 0, '--drop-incremental 退出码 0')
  eq(
    dropped.json.removed.filter((i: { kind: string }) => i.kind === 'debug/incremental').length,
    1,
    '--drop-incremental 应把 debug/incremental 整目录算作 1 项'
  )
  check(!existsSync(at('debug/incremental')), '--drop-incremental 后 incremental/ 整目录必须消失')
  check(
    existsSync(at('debug/.fingerprint/wishful-claw-bbbbbbbbbbbbbbbb')),
    '只丢增量：最新那份指纹目录不许跟着消失'
  )
  check(existsSync(at('debug/deps/wishful_claw-2222222222222222.exe')), '只丢增量：最新那份 deps 产物不许跟着消失')

  console.log(`clean-target: ${checks} 项检查通过`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
