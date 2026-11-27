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
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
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

if (!existsSync(OFFICIAL)) {
  console.log('[nsis-template] 跳过：官方生成物不存在（未构建过），见 src/tauri/target/release/nsis/')
  process.exit(0)
}
if (!existsSync(COPY)) {
  console.error(`[nsis-template] 失败：找不到仓库副本 ${COPY}`)
  process.exit(1)
}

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
 * 写死路径校验（T-313）。
 *
 * 副本是**渲染产物**，渲染时 tauri 把仓库绝对路径直接替换进了 `!define`，所以这三行
 * 现在是常量，不是占位符：
 *
 *   !define INSTALLERICON         "<仓库根>\src\tauri\icons\icon.ico"
 *   !define MAINBINARYSRCPATH     "<仓库根>\src\tauri\target\release\wishful-claw.exe"
 *   !define ADDITIONALPLUGINSPATH "<本机 LOCALAPPDATA>\tauri\NSIS\Plugins\x86-unicode\additional"
 *
 * 两种失配都不会在模板这一层报错，而是以**误导性错误**出现：
 *
 *  - 仓库搬家（`D:\claw\wishful-claw` → 别处）⇒ makensis 找不到 exe，报 `os error 3`；
 *  - 换机器 / 换用户名 ⇒ `C:\Users\<用户名>` 失效，报 `Plugin not found`。
 *
 * 判据取「前缀必须落在本机对应根之下」，比对比字符串更耐改：仓库改名、深浅不变时不会误报。
 * 这条放在 official 是否存在之前，干净 clone 也跑得到。
 */
function readDefine(name) {
  const re = new RegExp(`^\\s*!define\\s+${name}\\s+"([^"]*)"`, 'm')
  const found = readFileSync(COPY, 'utf8').match(re)
  return found ? found[1] : null
}

// Windows 路径大小写不敏感，且分隔符在模板里是 `\`、在 node 里可能是 `/`，统一再比。
function normalisePath(p) {
  return resolve(p).replace(/\\/g, '/').toLowerCase()
}

function checkPinnedPaths() {
  const problems = []
  const repoRoot = normalisePath(projectRoot)

  for (const name of ['INSTALLERICON', 'MAINBINARYSRCPATH']) {
    const value = readDefine(name)
    if (value === null) {
      problems.push(`副本里找不到 !define ${name}`)
      continue
    }
    if (!normalisePath(value).startsWith(`${repoRoot}/`)) {
      problems.push(`${name} = "${value}" 不在本仓库根（${projectRoot}）之下`)
    }
  }

  const pluginPath = readDefine('ADDITIONALPLUGINSPATH')
  const localAppData = process.env.LOCALAPPDATA
  if (pluginPath === null) {
    problems.push('副本里找不到 !define ADDITIONALPLUGINSPATH')
  } else if (!localAppData) {
    // 非 Windows 环境下这条判据无从谈起，跳过而不是判失败。
    console.log('[nsis-template] 跳过 ADDITIONALPLUGINSPATH 校验：本机没有 LOCALAPPDATA')
  } else if (!normalisePath(pluginPath).startsWith(`${normalisePath(localAppData)}/`)) {
    problems.push(
      `ADDITIONALPLUGINSPATH = "${pluginPath}" 不在本机 LOCALAPPDATA（${localAppData}）之下`
    )
  }

  if (problems.length === 0) return true

  console.error('[nsis-template] 失败：模板里的路径是上次渲染时写死的，与本机不符 ——')
  for (const p of problems) console.error(`  - ${p}`)
  console.error(
    '\n这份副本是渲染产物，没有占位符，路径不会自动更新。重新生成：\n' +
      '  1. 备份 src/tauri/nsis/installer.nsi 里的定制块（T-301 首装/更新分流、T-310 位图接线）；\n' +
      '  2. 删掉该文件后跑一次 `npm run build:tauri:bundle`，tauri 会在 ' +
      'src/tauri/target/release/nsis/x64/installer.nsi 重新生成；\n' +
      '  3. 把它拷回 src/tauri/nsis/installer.nsi，再把第 1 步的定制重新贴上去；\n' +
      '  4. 重跑 `node scripts/check-nsis-template.mjs`。'
  )
  return false
}

const pathsOk = checkPinnedPaths()
const versionOk = checkVersionParity()

if (!existsSync(OFFICIAL)) {
  console.log(
    '[nsis-template] 跳过符号比对：官方生成物不存在（未构建过），见 src/tauri/target/release/nsis/'
  )
  process.exit(pathsOk && versionOk ? 0 : 1)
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
if (!pathsOk || !versionOk) process.exit(1)

console.log(
  `[nsis-template] 通过：官方 ${official.size} 个符号，副本 ${copy.size} 个，差异均在白名单内`
)
