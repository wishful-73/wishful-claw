// 版本号一致性断言。
//
// 为什么要有这个文件：三处版本号散在不同格式的文件里，改一处忘两处是常态。
// 2026-11-06 实测就撞上了：package.json 还停在 1.0.5，tauri.conf.json 和
// Cargo.toml 已经 1.0.6 —— 界面左下角显示 v1.0.5，装出来的包却是 1.0.6。
//
// 判据靠自觉就会漏，所以钉进 `npm test`：不一致直接红，不给人放过的机会。
//
// 五个文件、八处（T-590 补了 package-lock.json 的两处）：
//   1. package.json              —— renderer / 构建脚本读它
//   2. package-lock.json         —— 顶层 `version`（T-590）
//   3. package-lock.json         —— `packages[""].version`（T-590，与 2 是两个独立字段）
//   4. src/tauri/tauri.conf.json —— 壳的 bundle 版本，装包名带它
//   5. src/tauri/Cargo.toml      —— Rust crate 版本
//   6. src/tauri/Cargo.lock      —— 锁文件里本包那一条（cargo 自动写，但要核）
//   7. src/tauri/nsis/installer.nsi —— !define VERSION（安装器“程序和功能”里显示的版本）
//   8. src/tauri/nsis/installer.nsi —— !define VERSIONWITHBUILD（同上，带 .0）
//   （外加前端产物里 bake 进去的版本，见下方第 5 段）
//
// 用法：node scripts/check-version.mjs
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function read(rel) {
  try {
    return readFileSync(resolve(projectRoot, rel), 'utf8')
  } catch (e) {
    return null
  }
}

const sources = []

// 1. package.json
{
  const raw = read('package.json')
  if (raw === null) {
    console.error('FAIL 读不到 package.json')
    process.exit(1)
  }
  try {
    sources.push({ file: 'package.json', version: JSON.parse(raw).version })
  } catch (e) {
    console.error(`FAIL package.json 不是合法 JSON：${e.message}`)
    process.exit(1)
  }
}

// 2. tauri.conf.json
{
  const raw = read('src/tauri/tauri.conf.json')
  if (raw === null) {
    sources.push({ file: 'src/tauri/tauri.conf.json', version: null, missing: true })
  } else {
    try {
      sources.push({ file: 'src/tauri/tauri.conf.json', version: JSON.parse(raw).version })
    } catch (e) {
      console.error(`FAIL tauri.conf.json 不是合法 JSON：${e.message}`)
      process.exit(1)
    }
  }
}

// 3. Cargo.toml —— 只认 [package] 段里的那一条，别把依赖的 version 抓进来
{
  const raw = read('src/tauri/Cargo.toml')
  if (raw === null) {
    sources.push({ file: 'src/tauri/Cargo.toml', version: null, missing: true })
  } else {
    const pkgIdx = raw.search(/^\[package\]/m)
    let version = null
    if (pkgIdx >= 0) {
      // [package] 段到下一个 `[` 开头的行之间
      const rest = raw.slice(pkgIdx)
      const nextSection = rest.slice(1).search(/^\[/m)
      const section = nextSection >= 0 ? rest.slice(0, nextSection + 1) : rest
      const m = section.match(/^\s*version\s*=\s*"([^"]+)"/m)
      if (m) version = m[1]
    }
    sources.push({ file: 'src/tauri/Cargo.toml', version })
  }
}

// 4. Cargo.lock —— name = "wishful-claw" 那一条
{
  const raw = read('src/tauri/Cargo.lock')
  if (raw === null) {
    sources.push({ file: 'src/tauri/Cargo.lock', version: null, missing: true })
  } else {
    const m = raw.match(/\[\[package\]\]\r?\nname = "wishful-claw"\r?\nversion = "([^"]+)"/)
    sources.push({ file: 'src/tauri/Cargo.lock', version: m ? m[1] : null })
  }
}

// 5. 前端产物里 bake 进去的版本（T-337）
//
// app-version.ts 编译后长这样（实测 2.0.1 产物）：
//   const mct="2.0.1",fct={version:mct},fb=fct.version.trim(),OV=fb?`v${fb}`:"",gb="WishfulClaw"
// 变量名每次构建都会被压缩器改名，所以只按结构匹配：`="x.y.z",<id>={version:<同一 id>}`。
// 再用紧邻的 WishfulClaw 常量排除第三方库的同形结构（实测 lucide 是 v0.563.0）。
{
  const assetsDir = resolve(projectRoot, 'src/tauri/dist-renderer/assets')
  let baked = null
  let candidates = []
  try {
    candidates = readdirSync(assetsDir).filter((f) => f.endsWith('.js'))
  } catch {
    candidates = []
  }

  if (candidates.length === 0) {
    sources.push({ file: '前端产物(dist-renderer)', version: null, missing: true })
  } else {
    const pattern = /="(\d+\.\d+\.\d+)",\s*[\w$]+=\{version:\s*[\w$]+\}/g
    for (const file of candidates) {
      const text = readFileSync(resolve(assetsDir, file), 'utf8')
      for (const match of text.matchAll(pattern)) {
        if (!text.slice(match.index, match.index + 400).includes('WishfulClaw')) continue
        baked = match[1]
      }
    }
    sources.push({ file: '前端产物(dist-renderer)', version: baked })
  }
}

// 6-7. package-lock.json 的两处版本号（T-590）
//
// 现场：2.0.13 那轮只改了 package.json，lock 根条目停在 2.0.12，而当时这个守卫压根不核 lock
// —— 漏改能一路绿灯（2.0.14 收尾时才手工补上）。npm 自己会拿 lock 的版本号与 package.json 对账
// （`npm ci` 等），漏久了会以「依赖树莫名变化」的形式出现，离病因很远。
//
// 顶层 `version` 与 `packages[""].version` 是**两个独立字段**：只改一个是最容易犯的错，
// 所以分两条登记，任何一条对不上都能红。
{
  const raw = read('package-lock.json')
  if (raw === null) {
    sources.push({ file: 'package-lock.json', version: null, missing: true })
  } else {
    let lock = null
    try {
      lock = JSON.parse(raw)
    } catch (e) {
      console.error(`FAIL package-lock.json 不是合法 JSON：${e.message}`)
      process.exit(1)
    }
    sources.push({
      file: 'package-lock.json',
      version: typeof lock.version === 'string' ? lock.version : null
    })
    const root = lock.packages && typeof lock.packages === 'object' ? lock.packages[''] : null
    sources.push({
      file: 'package-lock.json packages[""]',
      version: root && typeof root.version === 'string' ? root.version : null
    })
  }
}

// 7-8. NSIS 安装器里的版本号（安装器元数据）
//
// 安装包**文件名**来自 tauri.conf.json，而「程序和功能」里显示的版本来自 installer.nsi 的
// `!define VERSION`。两者是两个独立来源：只改一边 ⇒ 文件名是 2.0.16、装完显示 2.0.15。
// 上游已把这两行改成模板占位，本仓那份仍是字面量，所以必须核。
{
  const raw = read('src/tauri/nsis/installer.nsi')
  if (raw === null) {
    sources.push({ file: 'src/tauri/nsis/installer.nsi', version: null, missing: true })
  } else {
    const m = raw.match(/^!define VERSION "([^"]+)"/m)
    sources.push({ file: 'src/tauri/nsis/installer.nsi', version: m ? m[1] : null })
    const wb = raw.match(/^!define VERSIONWITHBUILD "([^"]+)"/m)
    sources.push({
      file: 'src/tauri/nsis/installer.nsi VERSIONWITHBUILD',
      version: wb ? wb[1].replace(/\.0$/, '') : null
    })
  }
}


const present = sources.filter((s) => !s.missing)
const missing = sources.filter((s) => s.missing)

console.log('== 版本号一致性 ==')
for (const s of sources) {
  const shown = s.missing ? '(文件不存在，跳过)' : (s.version ?? '(读不到 version 字段)')
  console.log(`  ${s.file.padEnd(28)} ${shown}`)
}

if (missing.length) {
  console.log(`\n注：${missing.length} 处文件缺失，本轮不参与比对（非 tauri 构建时属正常）。`)
}

const withVersion = present.filter((s) => s.version)
const versions = [...new Set(withVersion.map((s) => s.version))]

if (withVersion.length !== present.length) {
  console.error('\nFAIL 有文件能读到但 version 字段缺失，格式可能变了，先修读取逻辑。')
  process.exit(1)
}

if (versions.length > 1) {
  console.error(`\nFAIL 版本号不一致：${versions.join(' / ')}`)
  console.error('  以上各处（含 package-lock.json 的两处）必须一样。改了哪一处就全部一起改。')
  console.error('  若只有「前端产物」对不上：版本号或源码改了但前端没重建，')
  console.error('  重跑 npm run build:tauri:bundle —— 不要用 --nsis-only，它跳过前端与 cargo。')
  process.exit(1)
}

console.log(`\nok 全部一致：${versions[0]}`)
