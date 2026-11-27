/*
 * NSIS 模板一致性门禁（T-301）。
 *
 * ## 为什么要有这个
 *
 * `src/tauri/nsis/installer.nsi` 不是我们从头写的，而是把 tauri-cli 构建时生成的那份
 * **收进仓库再改**。这么做换来「安装流程可以按首装/更新分流」，代价是**从此不随
 * tauri-cli 自动更新**。
 *
 * 危险的地方在于：升级 tauri-cli 后，官方模板可能新增 `!define` / `Var` / 页面宏，
 * 而我们这份副本**照样能编译通过** —— 只是悄悄少了新逻辑。这种失配不会报错，
 * 只会在某次升级后表现为「安装器行为和预期不一样」，且极难联想到模板。
 *
 * 这个脚本把「副本是否已经落后于官方模板」变成机器判据。
 *
 * ## 判据
 *
 * 官方模板取自 `src/tauri/target/release/nsis/x64/installer.nsi`（tauri-cli 生成物，
 * 由构建过程刷新）。比对两者出现过的 `!define 名字` / `!insertmacro MUI_PAGE_xxx`：
 *
 *  - 官方有、副本没有 ⇒ **报错**（多半是升级后新增的，需要人工判断要不要并进来）
 *  - 副本有、官方没有 ⇒ 只在它是**手工新增**时允许（见 HAND_ADDED 白名单）
 *
 * ## 官方模板不存在时
 *
 * 干净 clone 且没构建过就没有这个文件。那种情况**跳过并提示**，不判失败 ——
 * 判据只有在「本机有生成物」时才有意义，而 CI 里 `ci:checks` 不跑打包。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { resolve, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OFFICIAL = resolve(projectRoot, 'src/tauri/target/release/nsis/x64/installer.nsi')
const COPY = resolve(projectRoot, 'src/tauri/nsis/installer.nsi')

/**
 * 副本里由我们手工新增、官方模板本来就没有的符号。
 *
 * 加进来的东西必须写清用途，否则半年后没人敢删。反过来：官方模板里出现同名符号时，
 * 说明上游也加了，要按上游的实现重新对齐，而不是继续留在白名单里。
 */
const HAND_ADDED = new Set([
  'Var IsUpgrade', // T-301：.onInit 里判「首装 / 更新」，重装页删除后由它接管跳过逻辑
])

function collectNames(text) {
  const names = new Set()
  for (const line of text.split('\n')) {
    const define = line.match(/^\s*!define\s+(?:\/ifndef\s+)?([A-Za-z_][\w]*)/)
    if (define) names.add(`!define ${define[1]}`)
    const macro = line.match(/^\s*!insertmacro\s+(MUI_(?:UN)?PAGE_\w+)/)
    if (macro) names.add(`!insertmacro ${macro[1]}`)
    const v = line.match(/^\s*Var\s+([A-Za-z_]\w*)/)
    if (v) names.add(`Var ${v[1]}`)
  }
  return names
}

if (!existsSync(COPY)) {
  console.error(`[nsis-template] 失败：找不到仓库副本 ${COPY}`)
  process.exit(1)
}

// 官方生成物只在**构建过**的本机才有（`src/tauri/target/release/nsis/x64/installer.nsi`）。
// 没构建过就跳过符号比对 —— 但**机器路径禁则照样跑**：它只看仓库副本，干净 clone 也跑得到。
// （早期版本把这条早退写在这里，结果 `pathsOk` 永远算不到，禁则形同不存在。）
const officialExists = existsSync(OFFICIAL)

/*
 * 版本号一致性（T-310）。
 *
 * 安装包的**文件名**来自 `tauri.conf.json` 的 version，而安装器**元数据**（"程序和功能"
 * 里显示的版本、注册表 UninstallString 旁边那个号）来自副本里的 `!define VERSION`。
 * 这两处是**两个独立来源**：tauri 渲染模板时不会替换 `!define VERSION`，因为副本里
 * 已经是渲染后的纯文本，没有占位符。
 *
 * 于是版本号一升，如果只改 conf 不改模板，就会出现「文件名 `..._2.0.1_x64-setup.exe`，
 * 装完显示 2.0.0」—— 不报错、不失败，只在下次比对版本时把人坑住。
 * 这条检查放在「官方生成物是否存在」之前，所以干净 clone 也能跑到。
 */
function checkVersionParity() {
  const confPath = resolve(projectRoot, 'src/tauri/tauri.conf.json')
  const pkgPath = resolve(projectRoot, 'package.json')
  const conf = JSON.parse(readFileSync(confPath, 'utf8'))
  const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, 'utf8')) : {}
  const expected = conf.version || pkg.version
  const found = readFileSync(COPY, 'utf8').match(/^\s*!define\s+VERSION\s+"([^"]*)"/m)
  if (!found) {
    console.error('[nsis-template] 失败：副本里找不到 !define VERSION')
    return false
  }
  if (found[1] !== expected) {
    console.error(
      `[nsis-template] 失败：版本号不同步 —— 模板 !define VERSION "${found[1]}"，` +
        `tauri.conf.json/package.json 是 "${expected}"。\n` +
        `  改模板 src/tauri/nsis/installer.nsi 第 36、37 两行（VERSION 与 VERSIONWITHBUILD）。`
    )
    return false
  }
  return true
}

/*
 * 机器路径禁则（刀 3 立判据，刀 4 已还债）。
 *
 * 判据：`src/tauri/nsis/` 下的模板文件（.nsi / .nsh / .cmd）里不得出现盘符路径、
 * 不得出现 `\Users\`。允许的定位手段只有三种，都不含盘符：
 *   - `${__FILEDIR__}`：makensis 编译时求值，等于模板所在目录
 *   - `%~dp0`：.cmd 自己所在目录
 *   - `vswhere` / `%ProgramFiles(x86)%`：工具链现查，不写死某台机器
 *
 * ## 这笔债是什么（2026-11-27 还完）
 *
 * 副本 1012 行里曾有 **55 行**盘符路径：
 *   - 54 行仓库根（`…\src\tauri\…`，来自 bundle.resources 展开 + iconPath + mainBinaryPath）
 *   - 1 行本机 AppData（ADDITIONALPLUGINSPATH，带用户名）
 *   - 另有 1 个 `.cmd` 把本机 VS 路径写死（还多写了一份源码绝对路径）
 *
 * 还债方式是按「相对于编译位置」重算：tauri 在 `target/release/nsis/<arch>/` 编译这份模板，
 * 所以 `..\..\..\..` = `src/tauri`、六个 `..` = 仓库根。这条约定必须和
 * `build-tauri.mjs` 保持一致，改 target 布局时要同步改这里。
 *
 * 曾以**报告态**跑过（只打印不判失败），理由是不想让长期红的门禁被 `--no-verify` 绕过。
 * 现在赃已还清，改成硬门禁：再有人写死盘符，`ci:checks` 立刻红。
 */
const STRICT_MACHINE_PATHS = true

const NSIS_DIR = resolve(projectRoot, 'src/tauri/nsis')
const MACHINE_PATH_EXTS = ['.nsi', '.nsh', '.cmd']

function collectTemplateFiles(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectTemplateFiles(full, out)
    else if (MACHINE_PATH_EXTS.some((ext) => entry.name.toLowerCase().endsWith(ext))) out.push(full)
  }
  return out
}

function checkNoMachinePaths() {
  const files = collectTemplateFiles(NSIS_DIR, [])
  const hits = []
  for (const file of files) {
    const rel = relative(projectRoot, file).split('\\').join('/')
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (/[A-Za-z]:\\/.test(lines[i]) || /\\Users\\/i.test(lines[i])) {
        hits.push(`${rel}:${i + 1}  ${lines[i].trim().slice(0, 100)}`)
      }
    }
  }
  if (hits.length === 0) return true

  const out = STRICT_MACHINE_PATHS ? console.error : console.log
  out(
    `[nsis-template] ${STRICT_MACHINE_PATHS ? '失败' : '待还债（刀 4）'}：` +
      `模板里有 ${hits.length} 行机器绝对路径 ——`
  )
  for (const h of hits.slice(0, 10)) out(`    ${h}`)
  if (hits.length > 10) out(`    …另有 ${hits.length - 10} 行`)
  out(
    '\n模板里不许出现盘符路径。可用的定位手段：`${__FILEDIR__}`（.nsi/.nsh，编译目录）、\n' +
      '  `%~dp0`（.cmd 自身目录）、`vswhere` / `%ProgramFiles(x86)%`（工具链现查）。\n' +
      '  模板在 target/release/nsis/<arch>/ 下编译，故 `..\\..\\..\\..` = src/tauri、六个 `..` = 仓库根。'
  )
  return !STRICT_MACHINE_PATHS
}

const TAURI_CONF = resolve(projectRoot, 'src/tauri/tauri.conf.json')

/**
 * 资源清单判据（刀 4 还债之后才变得有必要）。
 *
 * 把模板里那 55 行相对化之后，`File` 源路径不再随 `bundle.resources` 自动展开 ——
 * 也就是说「改 tauri.conf.json 的 resources 却忘了改模板」这种错误，**两边都能编译通过**，
 * 只是打出的安装包缺文件或带着旧文件。本判据把这件事变成机器判据：
 *
 *  - 配置里有、模板里没有 ⇒ 安装包缺文件（致命）
 *  - 模板里有、配置里没有 ⇒ 安装了旧文件（只允许白名单：位图、window-frame.dll、
 *    WebView2 引导器 —— 这些不是 resources，是模板自带的手工产物）
 *
 * 目录型 resources（如 `sidecar/node_modules/node-pty`）递归展开到文件级再比。
 */
const TEMPLATE_ONAME_ALLOWLIST = [/^\$pluginsdir\//, /^\$temp\/microsoftedgewebview2/]

function collectExpectedOnames(conf, sinks) {
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const next = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(full, next)
      else sinks.expected.add(next.toLowerCase())
    }
  }
  for (const [src, dest] of Object.entries(conf.bundle?.resources ?? {})) {
    const abs = resolve(projectRoot, 'src/tauri', src)
    if (!existsSync(abs)) {
      sinks.missingSources.push(src)
      continue
    }
    if (statSync(abs).isDirectory()) walk(abs, dest.split('\\').join('/'))
    else sinks.expected.add(dest.split('\\').join('/').toLowerCase())
  }
}

function checkResourceCoverage() {
  let conf
  try {
    conf = JSON.parse(readFileSync(TAURI_CONF, 'utf8'))
  } catch (err) {
    console.error(`[nsis-template] 读不了 ${TAURI_CONF}：${err.message}`)
    return false
  }
  const sinks = { expected: new Set(), missingSources: [] }
  collectExpectedOnames(conf, sinks)

  const nsi = readFileSync(COPY, 'utf8')
  const onames = new Set()
  for (const m of nsi.matchAll(/\/oname="?([^"\s]+)"?/g)) {
    onames.add(m[1].split('\\').join('/').toLowerCase())
  }

  const absent = [...sinks.expected].filter((n) => !onames.has(n))
  const surplus = [...onames].filter(
    (n) => !sinks.expected.has(n) && !TEMPLATE_ONAME_ALLOWLIST.some((re) => re.test(n))
  )

  let ok = true
  if (sinks.missingSources.length > 0) {
    ok = false
    console.error('[nsis-template] bundle.resources 指向的源不存在（先构建资源，或配置写错了）：')
    for (const s of sinks.missingSources) console.error(`  - ${s}`)
  }
  if (absent.length > 0) {
    ok = false
    console.error('[nsis-template] bundle.resources 里有、installer.nsi 里没打（安装包会缺文件）：')
    for (const n of absent.slice(0, 15)) console.error(`  - ${n}`)
    if (absent.length > 15) console.error(`  …另有 ${absent.length - 15} 个`)
    console.error(
      '\n  修法：在 installer.nsi 里补一行 `File /a "/oname=<目标>" "${__FILEDIR__}\\..\\..\\..\\..\\..\\..\\<源>"`。'
    )
  }
  if (surplus.length > 0) {
    ok = false
    console.error('[nsis-template] installer.nsi 里打了配置里没有的东西（会打进旧文件）：')
    for (const n of surplus.slice(0, 15)) console.error(`  + ${n}`)
    console.error('\n  确认真的是手工产物后，加到 TEMPLATE_ONAME_ALLOWLIST。')
  }
  return ok
}

const pathsOk = checkNoMachinePaths()
const resourcesOk = checkResourceCoverage()
const versionOk = checkVersionParity()

if (!officialExists) {
  console.log(
    '[nsis-template] 跳过符号比对：官方生成物不存在（未构建过），见 src/tauri/target/release/nsis/'
  )
  process.exit(pathsOk && resourcesOk && versionOk ? 0 : 1)
}

const official = collectNames(readFileSync(OFFICIAL, 'utf8'))
const copy = collectNames(readFileSync(COPY, 'utf8'))

// 副本里**故意删掉**的符号：删了页面就会删掉它的宏引用，这是预期差异。
const DELIBERATELY_REMOVED = new Set([
  '!insertmacro MUI_PAGE_WELCOME', // T-301：欢迎页不要
  '!insertmacro MUI_PAGE_STARTMENU', // T-301：不要开始菜单选择页
  'Var ReinstallPageCheck', // T-301：重装页整页删除
  '!define MUI_FINISHPAGE_NOAUTOCLOSE', // T-301：删掉才会自动跳完成页
  '!define MUI_STARTMENUPAGE_DEFAULTFOLDER', // T-301：随开始菜单页一起走
])

const missing = [...official].filter(
  (n) => !copy.has(n) && !DELIBERATELY_REMOVED.has(n)
)
const unexpected = [...copy].filter((n) => !official.has(n) && !HAND_ADDED.has(n))

let failed = false
if (missing.length > 0) {
  failed = true
  console.error('[nsis-template] 官方模板有、副本没有（多半是 tauri-cli 升级新增，需要人工并进来）：')
  for (const n of missing) console.error(`  - ${n}`)
}
if (unexpected.length > 0) {
  failed = true
  console.error('[nsis-template] 副本有、官方没有，且不在手工新增白名单（HAND_ADDED）里：')
  for (const n of unexpected) console.error(`  - ${n}`)
}
if (failed) {
  console.error('\n改完请同步更新 scripts/check-nsis-template.mjs 的两张名单，再跑一次。')
  process.exit(1)
}
if (!pathsOk || !resourcesOk || !versionOk) process.exit(1)

console.log(
  `[nsis-template] 通过：官方 ${official.size} 个符号，副本 ${copy.size} 个，差异均在白名单内`
)
