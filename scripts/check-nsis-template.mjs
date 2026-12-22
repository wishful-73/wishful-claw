/*
 * NSIS 模板门禁（T-301 / T-310 / T-313 / T-547 / T-676）。
 *
 * ## 为什么要有这个
 *
 * `src/tauri/nsis/installer.nsi` 不是我们从头写的，而是 tauri-cli 的 NSIS 模板**收进仓库再改**。
 * 这么做换来「安装流程可以按首装/更新分流」，代价是**从此不随 tauri-cli 自动更新**。
 *
 * 危险的地方在于：升级 tauri-cli 后，官方模板可能新增 `!define` / `Var` / 页面宏，
 * 而我们这份副本**照样能编译通过** —— 只是悄悄少了新逻辑。这种失配不会报错，
 * 只会在某次升级后表现为「安装器行为和预期不一样」，且极难联想到模板。
 *
 * ## 四条判据
 *
 * 1. **符号比对**（T-301）：官方模板与副本出现过的 `!define` / `Var` / `MUI_PAGE_*` 宏。
 *    官方有、副本没有 ⇒ 报错（多半是升级新增，要人工并进来）；副本有、官方没有 ⇒
 *    只允许 HAND_ADDED 白名单里的手工新增。
 * 2. **版本号一致**（T-310）：副本的 `!define VERSION` 必须等于 `tauri.conf.json` 的 version。
 *    两者是两个独立来源；只改 conf 不改模板 ⇒ 文件名是 2.0.1、装完显示 2.0.0。
 * 3. **模板里不许有机器绝对路径**（T-547）：这是本文件 2026-12-02 之前的主要失配源。
 *    历史上这份副本是**渲染产物**直接进仓库，于是 `File /a` 的源路径、`MAINBINARYSRCPATH`、
 *    `INSTALLERICON`、`ADDITIONALPLUGINSPATH` 全写死成「上次构建那台机器」的
 *    `D:\claw\wishful-claw\...` / `C:\Users\<用户名>\AppData\...`。后果不是编译报错：
 *    仓库搬家报 `os error 3`；而 NSIS 对**不存在的 File 源静默跳过**，包照样出、
 *    装上去没有 sidecar ⇒ 插件全 404（T-545 的成因）。现在这些值都是 handlebars 占位，
 *    由 tauri-cli（`--bundle`）或 `scripts/render-nsis-template.mjs`（`--nsis-only`）填。
 * 4. **渲染清单同源**（T-547）：把模板渲染一遍，逐项核对 File / CreateDirectory / Delete /
 *    RMDir 与 `bundle.resources` 是否对得上。手抄清单会与配置脱节 —— 新加的资源
 *    装不进去、卸载时又留在盘上，两种都只在用户机器上暴露。
 * 5. **渲染产物不许留模板变量**（T-676）：`CreateDirectory "$INSTDIR{{this}}"` 这种
 *    畸形路径一律硬失败。哪怕工作目录里那份是 `--nsis-only` 自己渲染的，也不能跳过。
 *    2.0.17 / 2.0.18 的「装完双击没反应」就是这么漏出去的。
 *
 * ## 官方模板 / resources 不存在时
 *
 * 干净 clone 且没构建过时，`target/release/nsis/x64/` 和 `resources/` 里都没有东西。
 * 那种情况**跳过并提示**，不判失败 —— 判据只在「本机有生成物」时才有意义，
 * 而 CI 里 `ci:checks` 不跑打包。
 */
import { readFileSync, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RENDER_MARKER, expandResources, renderNsisFromDisk } from './render-nsis-template.mjs'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TAURI_DIR = join(projectRoot, 'src', 'tauri')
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

/**
 * 卸载段允许出现、但不在 `bundle.resources` 里的 Delete 目标。
 *
 * 每一条都要写清为什么：清单外的东西被删掉是「升级后文件莫名消失」的来源。
 */
const EXTRA_DELETES = new Map([
  ['sidecar\\node.exe', 'T-526：安装包不再内置 node.exe（87 MiB），老安装目录里那份要清掉'],
  ['${MAINBINARYNAME}.exe', '主程序本体，由 File 直装，不走 resources 清单'],
  ['$OldMainBinaryName', 'T-252：productName 改过名后，老安装目录里残留的旧主程序'],
  ['uninstall.exe', '卸载器是 WriteUninstaller 写出来的，不在 resources 里'],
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

/*
 * 版本号一致性（T-310）。
 *
 * 安装包的**文件名**来自 `tauri.conf.json` 的 version，而安装器**元数据**（"程序和功能"
 * 里显示的版本）来自副本里的 `!define VERSION`。`!define VERSION` 保持字面量而不是
 * `{{version}}`：它同时是这条判据的锚点，占位化会让判据失去比对对象。
 *
 * 这条检查放在「官方生成物是否存在」之前，所以干净 clone 也能跑到。
 */
function checkVersionParity() {
  const confPath = resolve(TAURI_DIR, 'tauri.conf.json')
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
        `  改模板 src/tauri/nsis/installer.nsi 的 VERSION 与 VERSIONWITHBUILD 两行。`
    )
    return false
  }
  return true
}

/*
 * 机器绝对路径（T-547）。
 *
 * 只看**代码行**：注释里为了说明历史而提到 `D:\claw\...` 是合法的，路径本身不是。
 * 判据取「盘符 + 反斜杠」，因为这一族错误的全部样本都是它：`D:\claw\wishful-claw\...`、
 * `C:\Users\<用户名>\AppData\Local\tauri\NSIS\...`。
 */
function checkNoMachinePaths() {
  const offenders = []
  readFileSync(COPY, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      const code = line.trim()
      if (!code || code.startsWith(';')) return
      if (/[A-Za-z]:\\/.test(code)) offenders.push(`${index + 1}: ${code}`)
    })

  if (offenders.length === 0) return true

  console.error('[nsis-template] 失败：模板里出现了构建机的绝对路径（T-547）——')
  for (const line of offenders) console.error(`  ${line}`)
  console.error(
    '\n这些值必须用 handlebars 占位，不能把渲染结果贴回仓库：\n' +
      '  !define INSTALLERICON         "{{installer_icon}}"\n' +
      '  !define MAINBINARYSRCPATH     "{{main_binary_path}}"\n' +
      '  !define ADDITIONALPLUGINSPATH "{{additional_plugins_path}}"\n' +
      '  资源清单                       {{#each resources}}…{{/each}}\n' +
      '\n改完跑 `node scripts/render-nsis-template.mjs <输出文件>` 确认渲染结果，再重跑本脚本。'
  )
  return false
}

function readCodeLines(text) {
  return text.split('\n').filter((line) => {
    const code = line.trim()
    return code && !code.startsWith(';')
  })
}

/* 模板渲染出来的四组清单，按「NSIS 实际看到的东西」抠出来。 */
function extractLists(text) {
  const files = new Set()
  const createDirs = new Set()
  const deletes = new Set()
  const rmdirs = []
  /** 没被渲染掉的模板变量（畸形路径）—— 出现即是安装包废了。 */
  const unrendered = []
  for (const line of readCodeLines(text)) {
    const file = line.match(/^\s*File\s+\/a\s+"\/oname=([^"]+)"\s+"([^"]+)"/)
    if (file) {
      files.add(file[1].replace(/\//g, '\\'))
      continue
    }
    if (/^\s*File\s+"[^"]*\$\{MAINBINARYSRCPATH\}"/.test(line)) {
      files.add('<main>')
      continue
    }
    const dir = line.match(/^\s*CreateDirectory\s+"\$INSTDIR\\([^"]+)"/)
    if (dir) {
      createDirs.add(dir[1].replace(/\//g, '\\'))
      continue
    }
    // 模板变量没渲染的畸形目录：`CreateDirectory "$INSTDIR{{this}}"`（反斜杠被
    // Handlebars 当作转义吃掉）。正则要求 `$INSTDIR\` 后面有反斜杠，这种行**配不上**，
    // 于是被静默忽略 —— 而 createDirs 是拿自己的渲染结果比的，拿自己比自己永远是绿的。
    // 2.0.17 / 2.0.18 的「装了起不来」就是这么漏出去的。
    if (/^\s*CreateDirectory\s+"\$INSTDIR[^"]*\{\{/.test(line)) {
      unrendered.push(line.trim())
      continue
    }
    const del = line.match(/^\s*Delete\s+"\$INSTDIR\\([^"]+)"/)
    if (del) {
      deletes.add(del[1].replace(/\//g, '\\'))
      continue
    }
    const rm = line.match(/^\s*RMDir\s+\/REBOOTOK\s+"\$INSTDIR\\([^"]+)"/)
    if (rm) rmdirs.push(rm[1].replace(/\//g, '\\'))
  }
  return { files, createDirs, deletes, rmdirs, unrendered }
}

const dirnameOf = (path) => {
  const cut = path.lastIndexOf('\\')
  return cut < 0 ? '' : path.slice(0, cut)
}

let renderedCache
function renderTemplate() {
  if (renderedCache !== undefined) return renderedCache
  try {
    const conf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
    renderedCache = renderNsisFromDisk({
      templatePath: COPY,
      tauriDir: TAURI_DIR,
      cargoTargetDir: process.env.CARGO_TARGET_DIR || join(TAURI_DIR, 'target'),
      conf,
      localAppData: process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
    })
  } catch (error) {
    console.log(`[nsis-template] 跳过渲染清单校验：${error.message.split('\n')[0]}`)
    renderedCache = null
  }
  return renderedCache
}

/*
 * 渲染清单同源（T-547）。
 *
 * 手抄清单的两个失效方向都必须判死：
 *  - **漏装**：`bundle.resources` 有、模板没写到 ⇒ 装上去缺文件（插件全 404 就是这么来的）；
 *  - **漏删**：模板卸载段没写到 ⇒ 升级/卸载后旧文件留在盘上，下一版继续用旧文件。
 */
function checkRenderedLists() {
  const rendered = renderTemplate()
  if (rendered === null) return true

  const conf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
  const expected = expandResources(TAURI_DIR, conf.bundle?.resources ?? {})
  const expectedTargets = new Set(expected.map((entry) => entry.target))
  const expectedDirs = new Set(expected.map((entry) => dirnameOf(entry.target)))
  const { files, createDirs, deletes, rmdirs, unrendered } = extractLists(rendered)

  const problems = []

  // 自己的渲染器也不允许留字面量 —— 否则下面拿它当基准本身就不成立。
  if (unrendered.length > 0) {
    for (const line of unrendered) problems.push(`渲染后仍有未替换的模板变量：${line}`)
  }

  for (const target of expectedTargets) {
    if (!files.has(target)) problems.push(`resources 有、安装段没写：${target}`)
  }
  for (const target of expectedTargets) {
    if (!deletes.has(target)) problems.push(`resources 有、卸载段没删：${target}`)
  }
  for (const dir of expectedDirs) {
    if (!createDirs.has(dir)) problems.push(`目录没建：${dir}`)
  }
  for (const target of deletes) {
    if (!expectedTargets.has(target) && !EXTRA_DELETES.has(target)) {
      problems.push(`卸载段删了清单外的东西：${target}（要保留就加进 EXTRA_DELETES 并写清原因）`)
    }
  }

  // RMDir 必须「先子后父」，否则父目录非空、删不掉，安装目录留一堆空壳。
  const rmdirIndex = new Map(rmdirs.map((dir, index) => [dir, index]))
  const neededDirs = new Set()
  for (const target of expectedTargets) {
    let dir = dirnameOf(target)
    while (dir) {
      neededDirs.add(dir)
      dir = dirnameOf(dir)
    }
  }
  for (const dir of neededDirs) {
    const index = rmdirIndex.get(dir)
    if (index === undefined) {
      problems.push(`卸载段没有 RMDir：${dir}`)
      continue
    }
    const parent = dirnameOf(dir)
    const parentIndex = rmdirIndex.get(parent)
    if (parentIndex !== undefined && parentIndex < index) {
      problems.push(`RMDir 顺序反了：${parent} 在 ${dir} 之前（必须先删子目录）`)
    }
  }

  if (files.size !== expectedTargets.size + 1) {
    problems.push(
      `File 条数与 resources 对不上：渲染出 ${files.size} 条（含主程序），` +
        `resources 展开是 ${expectedTargets.size} 条 + 主程序 1 条`
    )
  }

  if (problems.length === 0) {
    console.log(
      `[nsis-template] 渲染清单一致：${expectedTargets.size} 个资源文件、${expectedDirs.size} 个目录`
    )
    return true
  }

  console.error('[nsis-template] 失败：渲染清单与 bundle.resources 不同源（T-547）——')
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error('\n清单由模板里的 {{#each resources}} / {{#each resources_dirs}} 生成，别手抄。')
  return false
}

/*
 * 与 tauri 的真实渲染对账（T-547）。
 *
 * `--bundle` 时是 tauri-cli 渲染模板，`--nsis-only` 时是本仓库的渲染器。两边语义必须一致，
 * 否则「同一份模板，两种打出来的包不一样」。只在生成物比模板新（即刚 bundle 过）时比对，
 * 否则报的只是「模板改过还没重新打包」这种噪音。
 */
function checkTauriRenderParity() {
  if (!existsSync(OFFICIAL)) return true
  const officialText = readFileSync(OFFICIAL, 'utf8')
  const official = extractLists(officialText)

  // ── 不管产物是谁渲染的，「有未渲染变量」一律硬失败（T-676）──
  //
  // 这条必须放在「跳过跨实现对账」之前。自 T-676 起 --bundle 也用本仓
  // 渲染器重打，所以工作目录里通常带 RENDER_MARKER、下面两条跳过都会命中 ——
  // 检查不能跟着一起被跳过去，这正是 2.0.17 / 2.0.18 漏出去的那个坑。
  //
  // 为什么单靠比 File 清单拦不住：File /a "/oname={{this.[1]}}" 前面没有反斜杠，
  // 渲染是正常的，File 集合永远对得上；坏掉的只有 CreateDirectory "$INSTDIR\{{this}}"
  // —— 文件全写进了 $INSTDIR{{this}}\，而安装根目录只剩 exe。
  if (official.unrendered.length > 0) {
    console.error('[nsis-template] 失败：安装器渲染产物里有未渲染的模板变量 ——')
    for (const line of official.unrendered.slice(0, 5)) console.error(`  ${line}`)
    if (official.unrendered.length > 5) {
      console.error(`  …共 ${official.unrendered.length} 行`)
    }
    console.error(
      '\n后果：资源被装进 $INSTDIR{{this}}\\ 这种畸形目录，安装根目录下只剩 exe，\n' +
        '  用户双击后毫无反应。\n' +
        '  成因：tauri-cli 用真 Handlebars，把 \\{{this}} 当成「转义一个 mustache」，\n' +
        '  反斜杠被吃掉、变量留成字面量；本仓渲染器不认这个转义。\n' +
        '  处理：确认 build-tauri.mjs 的「步骤 4b」还在（--bundle 后重打安装器）。'
    )
    return false
  }

  if (officialText.startsWith(RENDER_MARKER)) {
    console.log(
      '[nsis-template] 渲染产物无未处理变量；跳过跨实现对账：工作目录里那份是 --nsis-only 自己渲染的'
    )
    return true
  }
  if (statSync(OFFICIAL).mtimeMs <= statSync(COPY).mtimeMs) {
    console.log('[nsis-template] 跳过与 tauri 渲染结果对账：生成物比模板旧（模板改过还没 bundle）')
    return true
  }

  const written = extractLists(renderTemplate())
  const problems = []
  for (const target of written.files) {
    if (!official.files.has(target)) problems.push(`本仓库渲染器会装、tauri 渲染器不装：${target}`)
  }
  for (const target of official.files) {
    if (!written.files.has(target)) problems.push(`tauri 会装、本仓库渲染器不装：${target}`)
  }
  if (problems.length === 0) {
    console.log(`[nsis-template] 与 tauri 渲染结果一致：${official.files.size} 条 File`)
    return true
  }
  console.error('[nsis-template] 失败：本仓库渲染器与 tauri-cli 的渲染语义已分叉（T-547）——')
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error(
    '\n多半是 tauri-cli 升级后改了模板上下文（变量名或 resources 结构）。\n' +
      '  对照 node_modules/@tauri-apps/cli-*/cli.*.node 里内嵌的默认模板，改 scripts/render-nsis-template.mjs。'
  )
  return false
}

const noMachinePathsOk = checkNoMachinePaths()
const versionOk = checkVersionParity()
const listsOk = checkRenderedLists()
const parityOk = checkTauriRenderParity()

if (!existsSync(OFFICIAL)) {
  console.log(
    '[nsis-template] 跳过符号比对：官方生成物不存在（未构建过），见 src/tauri/target/release/nsis/'
  )
  process.exit(noMachinePathsOk && versionOk && listsOk && parityOk ? 0 : 1)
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

const missing = [...official].filter((n) => !copy.has(n) && !DELIBERATELY_REMOVED.has(n))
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
if (!noMachinePathsOk || !versionOk || !listsOk || !parityOk) process.exit(1)

console.log(
  `[nsis-template] 通过：官方 ${official.size} 个符号，副本 ${copy.size} 个，差异均在白名单内`
)
