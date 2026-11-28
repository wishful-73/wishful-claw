// 一条命令把版本号写进所有真源。
//
// 为什么要有这个文件：发版要改的是六处版本号，其中两处（`Cargo.lock`、安装器模板的
// `!define VERSION`）根本不显眼 —— 前者由 cargo 顺手写，后者藏在 NSIS 模板里。
// 漏掉后者的后果特别安静：安装器留给下一版做块级差分的文件名会对不上，差分永远拿不到
// 旧包、退回全量，不报错也不崩溃。`scripts/check-version.mjs` 能事后抓到，但抓到的时候
// 包已经出完了。与其靠记性改五遍，不如让改一次就够。
//
// 用法：
//   node scripts/set-version.mjs 2.0.8
//   npm run version:set -- 2.0.8
//
// 改完必须重跑构建：第六处「前端产物里 bake 进去的版本」是构建生成的，本脚本不碰它。
//   npm run build:tauri:bundle && node scripts/check-version.mjs
//
// 幂等：目标版本与现值相同时照样算成功（重复跑不会报「没找到要改的行」）。
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 严格三段数字：安装器模板把版本拼进文件名，`2.0.8-beta` 这种会让留包对不上。 */
const SEMVER = /^\d+\.\d+\.\d+$/

const target = (process.argv[2] ?? '').trim()
if (!SEMVER.test(target)) {
  console.error(`[version] 需要一个 x.y.z 版本号，收到的是 "${target}"`)
  console.error('  例：node scripts/set-version.mjs 2.0.8')
  process.exit(1)
}

// 每条 edit 的 `apply` 在「找不到锚点」时返回 null —— 那是格式变了，必须人看一眼。
const edits = [
  {
    file: 'package.json',
    why: 'renderer 与构建脚本读它',
    apply: (text) => {
      const next = text.replace(/^(\s*"version"\s*:\s*")[^"]+(")/m, `$1${target}$2`)
      return next === text && !/^(\s*"version"\s*:\s*")[^"]+(")/m.test(text) ? null : next
    }
  },
  {
    file: 'src/tauri/tauri.conf.json',
    why: '壳的 bundle 版本，安装包名带它',
    apply: (text) => {
      const next = text.replace(/^(\s*"version"\s*:\s*")[^"]+(")/m, `$1${target}$2`)
      return next === text && !/^(\s*"version"\s*:\s*")[^"]+(")/m.test(text) ? null : next
    }
  },
  {
    file: 'package-lock.json',
    why: '锁文件两处（顶层 + packages[""]）；不改 npm ci 会报版本不匹配',
    apply: (text) => {
      const top = /(\{\s*"name": "wishful-claw",\s*"version": ")[^"]+(")/
      const inner = /("packages": \{\s*"": \{\s*"name": "wishful-claw",\s*"version": ")[^"]+(")/
      if (!top.test(text) || !inner.test(text)) return null
      return text.replace(top, `$1${target}$2`).replace(inner, `$1${target}$2`)
    }
  },
  {
    file: 'src/tauri/Cargo.toml',
    why: 'crate 版本；只动 [package] 段，别碰依赖',
    apply: (text) => {
      const pkgIdx = text.search(/^\[package\]/m)
      if (pkgIdx < 0) return null
      const head = text.slice(0, pkgIdx)
      const section = text.slice(pkgIdx)
      if (!/^\s*version\s*=\s*"[^"]+"/m.test(section)) return null
      const tail = section.replace(/^(\s*version\s*=\s*")[^"]+"/m, `$1${target}"`)
      return head + tail
    }
  },
  {
    file: 'src/tauri/Cargo.lock',
    why: '锁文件里本包那一条（只认这个包名）',
    apply: (text) => {
      const pattern = /(\[\[package\]\]\r?\nname = "wishful-claw"\r?\nversion = ")[^"]+(")/
      if (!pattern.test(text)) return null
      return text.replace(pattern, `$1${target}$2`)
    }
  },
  {
    file: 'src/tauri/nsis/installer.nsi',
    why: '差分留包 setup-<VERSION>.exe 的名字靠它',
    apply: (text) => {
      if (!/^!define\s+VERSION\s+"[^"]+"/m.test(text)) return null
      if (!/^!define\s+VERSIONWITHBUILD\s+"[^"]+"/m.test(text)) return null
      return text
        .replace(/^(!define\s+VERSION\s+")[^"]+(")/m, `$1${target}$2`)
        .replace(/^(!define\s+VERSIONWITHBUILD\s+")[^"]+(")/m, `$1${target}.0$2`)
    }
  }
]

const failed = []
for (const item of edits) {
  const path = resolve(projectRoot, item.file)
  let before
  try {
    before = readFileSync(path, 'utf8')
  } catch {
    failed.push(`${item.file}：读不到（文件被改名或删了？）`)
    continue
  }
  const after = item.apply(before)
  if (after === null) {
    failed.push(`${item.file}：找不到要替换的那一行（${item.why}）`)
    continue
  }
  if (after !== before) writeFileSync(path, after, 'utf8')
  console.log(`  ${after === before ? '==' : 'ok'} ${item.file.padEnd(30)} ${item.why}`)
}

if (failed.length > 0) {
  console.error('\n[version] 有文件没改成功，版本现在处于半改状态：')
  for (const line of failed) console.error(`  - ${line}`)
  console.error('处理：按上面提示把那一处补上，或 `git checkout -- <文件>` 回退后重来。')
  process.exit(1)
}

console.log(`\n[version] 真源已写成 ${target}。还有前端产物那一处：里面 bake 的版本是构建生成的。`)
console.log('  下一步：npm run build:tauri:bundle && node scripts/check-version.mjs')
