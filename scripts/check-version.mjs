// 版本号一致性断言。
//
// 为什么要有这个文件：三处版本号散在不同格式的文件里，改一处忘两处是常态。
// 2026-11-06 实测就撞上了：package.json 还停在 1.0.5，tauri.conf.json 和
// Cargo.toml 已经 1.0.6 —— 界面左下角显示 v1.0.5，装出来的包却是 1.0.6。
//
// 判据靠自觉就会漏，所以钉进 `npm test`：不一致直接红，不给人放过的机会。
//
// 四个来源：
//   1. package.json          —— renderer / 构建脚本读它
//   2. src/tauri/tauri.conf.json —— 壳的 bundle 版本，装包名带它
//   3. src/tauri/Cargo.toml   —— Rust crate 版本
//   4. src/tauri/Cargo.lock   —— 锁文件里本包那一条（cargo 自动写，但要核）
//
// 用法：node scripts/check-version.mjs
import { readFileSync } from 'node:fs'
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

// 4. Cargo.lock —— name = "wishful-work" 那一条
{
  const raw = read('src/tauri/Cargo.lock')
  if (raw === null) {
    sources.push({ file: 'src/tauri/Cargo.lock', version: null, missing: true })
  } else {
    const m = raw.match(/\[\[package\]\]\r?\nname = "wishful-work"\r?\nversion = "([^"]+)"/)
    sources.push({ file: 'src/tauri/Cargo.lock', version: m ? m[1] : null })
  }
}

// 报告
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
  console.error('  四份必须一样。改了哪一处就四份一起改。')
  process.exit(1)
}

console.log(`\nok 四处一致：${versions[0]}`)
