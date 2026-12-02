/*
 * NSIS 模板渲染器（T-547）。
 *
 * ## 为什么需要它
 *
 * `src/tauri/nsis/installer.nsi` 是 tauri-cli 的 NSIS 模板，被我们收进仓库改（T-301 起）。
 * 历史上它是**渲染后的产物**直接进仓库，于是每一条 `File /a` 的源路径、`MAINBINARYSRCPATH`、
 * `INSTALLERICON`、`ADDITIONALPLUGINSPATH` 都写死成「上次构建那台机器」的绝对路径
 * （`D:\claw\wishful-work\...`、`C:\Users\<用户名>\AppData\...`）。
 *
 * 后果不是编译报错，而是：
 *
 *  - 仓库搬家 / 换机器 / 换用户名 ⇒ makensis 找不到文件，报 `os error 3` 这种谜语；
 *  - 更糟的是 NSIS 对**不存在的 File 源**直接跳过不报错 ⇒ 安装包能出、装上去没有 sidecar，
 *    以「插件全 404」的形式在用户机器上炸（T-545 的成因之一）。
 *
 * 所以模板必须是**真模板**：机器相关的东西由 handlebars 占位，构建时渲染。
 * 正常 `--bundle` 由 tauri-cli 自己渲染；`--nsis-only`（跳过 cargo 只重封安装器）
 * 绕过 tauri，就必须由这里渲染，否则 makensis 会看到 `{{#each ...}}` 并报 `Invalid command`。
 *
 * ## 支持范围
 *
 * 只实现模板里真正用到的 handlebars 子集，**故意不支持别的**：
 *
 *   {{#each 名字}}…{{/each}}      数组 → 元素为 this；对象 → 值为 this、键为 @key
 *   {{#if 名字}}…{{/if}}          真值渲染
 *   {{名字}}                      普通变量，按 handlebars 规则 HTML 转义
 *   {{no-escape @key}}            原样输出（路径里有反斜杠，转义会毁掉）
 *   {{this}} / {{this.[1]}}       当前元素 / 当前元素的第 N 项
 *
 * 遇到不认识的语法**直接抛错**，不静默留字面量 —— 静默的模板错误会以
 * 「安装器少装几个文件」的形式出现，比构建失败难查得多。
 *
 * ## 与 tauri-cli 的一致性
 *
 * 上下文变量的名字与语义照抄 tauri-cli 内嵌的默认模板（可从
 * `node_modules/@tauri-apps/cli-win32-x64-msvc/cli.win32-x64-msvc.node` 里提取）：
 * `resources` 的值是 `[绝对目标, 相对目标]`，`{{this.[1]}}` 用相对目标；
 * `resources_dirs` 是**会直接落文件的那些目录**（不是所有祖先目录 —— `sidecar\node_modules`
 * 就不在里面，NSIS 自己会建中间层）。
 *
 * `scripts/check-nsis-template.mjs` 会拿本渲染器的输出与 tauri 真实渲染的
 * `target/release/nsis/x64/installer.nsi` 做**集合级比对**，两边语义漂移会被抓住。
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * 渲染缝隙：`--nsis-only` 渲染出的文件会顶掉 tauri 渲染的那份，
 * 给它打上一行注释，对账时才能区分「这是 tauri 渲染的」还是「这是我们自己渲染的」——
 * 否则就成了拿自己跟自己比，永远绿。
 */
export const RENDER_MARKER = '; rendered-by: wishful-work/render-nsis-template.mjs'

/* ── handlebars 子集 ─────────────────────────────────────────────────── */

function tokenize(template) {
  const tokens = []
  let i = 0
  while (i <= template.length) {
    const open = template.indexOf('{{', i)
    if (open < 0) {
      if (i < template.length) tokens.push({ type: 'text', value: template.slice(i) })
      break
    }
    if (open > i) tokens.push({ type: 'text', value: template.slice(i, open) })
    const close = template.indexOf('}}', open)
    if (close < 0) throw new Error(`模板语法错误：第 ${open} 个字符起的 {{ 没有闭合`)
    tokens.push({ type: 'tag', value: template.slice(open + 2, close).trim() })
    i = close + 2
  }
  return tokens
}

function parseBlock(tokens, state) {
  const nodes = []
  while (state.i < tokens.length) {
    const token = tokens[state.i]
    if (token.type === 'text') {
      nodes.push({ kind: 'text', value: token.value })
      state.i += 1
      continue
    }
    const tag = token.value
    if (tag === 'else') throw new Error('模板不支持 {{else}}')
    if (tag.startsWith('/')) {
      // 交给调用方收尾：当前层结束
      return { nodes, closer: tag.slice(1).trim() }
    }
    if (tag.startsWith('#')) {
      const [helper, ...rest] = tag.slice(1).split(/\s+/)
      const name = rest.join(' ')
      if (helper !== 'each' && helper !== 'if') {
        throw new Error(`模板不支持 {{#${helper}}}（只支持 each / if）`)
      }
      state.i += 1
      const inner = parseBlock(tokens, state)
      if (inner.closer !== helper) {
        throw new Error(`{{#${helper} ${name}}} 没有配对的 {{/${helper}}}（遇到 ${inner.closer ?? '文件结尾'}）`)
      }
      state.i += 1
      nodes.push({ kind: helper, name, body: inner.nodes })
      continue
    }
    if (tag.startsWith('!')) throw new Error(`模板不支持注释节点 {{!...}}`)
    nodes.push({ kind: 'var', expr: tag })
    state.i += 1
  }
  return { nodes, closer: null }
}

const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
  '`': '&#x60;',
  '=': '&#x3D;',
}

function escapeExpression(value) {
  return String(value).replace(/[&<>"'`=]/g, (ch) => ESCAPES[ch])
}

/** `this`、`this.[1]`、`@key`、`名字` 这种最小表达式求值。 */
function evaluate(expr, scope) {
  let rest = expr
  let head = null
  const accessors = []

  const at = rest.match(/^@([A-Za-z_]\w*)/)
  if (at) {
    head = { kind: 'meta', name: at[1] }
    rest = rest.slice(at[0].length)
  } else if (rest === 'this' || rest.startsWith('this.')) {
    head = { kind: 'this' }
    rest = rest.slice('this'.length)
  } else {
    const plain = rest.match(/^([A-Za-z_][\w]*)/)
    if (!plain) throw new Error(`模板里出现了无法求值的表达式：{{${expr}}}`)
    head = { kind: 'ctx', name: plain[1] }
    rest = rest.slice(plain[0].length)
  }

  while (rest.length > 0) {
    const dot = rest.match(/^\.([A-Za-z_]\w*|\d+|\[[^\]]+\])/)
    if (!dot) throw new Error(`模板里出现了无法求值的表达式：{{${expr}}}`)
    accessors.push(dot[1].replace(/^\[|\]$/g, ''))
    rest = rest.slice(dot[0].length)
  }

  const scopes = [scope, ...ancestors(scope)]
  let value
  if (head.kind === 'meta') {
    value = scope.meta?.[head.name]
  } else if (head.kind === 'this') {
    value = scope.this
  } else {
    for (const frame of scopes) {
      if (frame.vars && Object.prototype.hasOwnProperty.call(frame.vars, head.name)) {
        value = frame.vars[head.name]
        break
      }
    }
  }
  for (const key of accessors) {
    if (value == null) return undefined
    value = value[key]
  }
  return value
}

function ancestors(scope) {
  const out = []
  let cur = scope.parent
  while (cur) {
    out.push(cur)
    cur = cur.parent
  }
  return out
}

function renderNodes(nodes, scope) {
  let out = ''
  for (const node of nodes) {
    if (node.kind === 'text') {
      out += node.value
      continue
    }
    if (node.kind === 'var') {
      if (node.expr.startsWith('no-escape ')) {
        const value = evaluate(node.expr.slice('no-escape '.length), scope)
        if (value == null) throw new Error(`模板变量为空：{{${node.expr}}}`)
        out += String(value)
      } else {
        const value = evaluate(node.expr, scope)
        if (value == null) throw new Error(`模板变量为空：{{${node.expr}}}`)
        out += escapeExpression(value)
      }
      continue
    }
    if (node.kind === 'if') {
      const value = evaluate(node.name, scope)
      if (value) out += renderNodes(node.body, { parent: scope, vars: scope.vars, meta: {} })
      continue
    }
    // each
    const value = evaluate(node.name, scope)
    if (value == null) continue
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        out += renderNodes(node.body, {
          parent: scope,
          vars: scope.vars,
          this: item,
          meta: { ...scope.meta, key: index, index },
        })
      })
      continue
    }
    if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        out += renderNodes(node.body, {
          parent: scope,
          vars: scope.vars,
          this: item,
          meta: { ...scope.meta, key },
        })
      }
      continue
    }
    throw new Error(`{{#each ${node.name}}} 的值不是数组也不是对象`)
  }
  return out
}

/** 渲染模板。`context` 就是普通对象，键名与 tauri-cli 的 NSIS 上下文一致。 */
export function renderNsisTemplate(template, context) {
  const state = { i: 0 }
  const parsed = parseBlock(tokenize(template), state)
  if (parsed.closer) throw new Error(`模板有多余的 {{/${parsed.closer}}}`)
  return renderNodes(parsed.nodes, { parent: null, vars: context, meta: {}, this: context })
}

/* ── 上下文：照 tauri-cli 的语义拼 ───────────────────────────────────── */

function walkFiles(root, base = '') {
  const out = []
  for (const name of readdirSync(join(root, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${name.name}` : name.name
    if (name.isDirectory()) out.push(...walkFiles(root, rel))
    else out.push(rel)
  }
  return out
}

/**
 * 把 `bundle.resources` 展开成逐文件清单。
 *
 * tauri 的两种写法都要支持：值指向**单个文件**（`es.exe`）和指向**整个目录**
 * （`sidecar`，递归展开，目标路径保留目录内相对结构）。
 */
export function expandResources(tauriDir, resources) {
  const entries = []
  for (const [rawSource, rawTarget] of Object.entries(resources)) {
    const sourceAbs = `${tauriDir}\\${rawSource.replace(/\//g, '\\')}`
    const target = rawTarget.replace(/\//g, '\\')
    const onDisk = resolve(tauriDir, rawSource)
    if (!existsSync(onDisk)) {
      throw new Error(
        `bundle.resources 里的源不存在：${rawSource}（解析为 ${onDisk}）。\n` +
          '  先跑一次构建让 resources/ 有产物；空目录会被 tauri 直接忽略，不要靠它兜底。'
      )
    }
    if (statSync(onDisk).isDirectory()) {
      for (const rel of walkFiles(onDisk)) {
        entries.push({
          source: `${sourceAbs}\\${rel.replace(/\//g, '\\')}`,
          target: `${target}\\${rel.replace(/\//g, '\\')}`,
        })
      }
      continue
    }
    entries.push({ source: sourceAbs, target })
  }
  return entries.sort((a, b) => a.target.localeCompare(b.target))
}

function dirnameOf(relPath) {
  const cut = relPath.lastIndexOf('\\')
  return cut < 0 ? '' : relPath.slice(0, cut)
}

/**
 * 主可执行文件名来自 `src/tauri/Cargo.toml` 的 `[package] name`，不是 productName。
 * 两者不是一回事：productName 是展示名（`WishfulWork`），产物文件叫 `wishful-work.exe`。
 * 2026-12-02 就错了一次 —— 渲染出 `WishfulWork.exe`，makensis 报找不到源文件。
 */
function readCargoPackageName(tauriDir) {
  const manifest = readFileSync(join(tauriDir, 'Cargo.toml'), 'utf8')
  const section = manifest.split(/^\[package\]/m)[1] ?? ''
  const found = section.match(/^name\s*=\s*"([^"]+)"/m)
  if (!found) throw new Error(`src/tauri/Cargo.toml 里找不到 [package] name：${tauriDir}`)
  return found[1]
}

export function buildNsisContext({ tauriDir, cargoTargetDir, conf, localAppData }) {
  const nsis = conf?.bundle?.windows?.nsis ?? {}
  const resources = conf?.bundle?.resources ?? {}
  const entries = expandResources(tauriDir, resources)

  const resourcesMap = {}
  const dirs = new Set()
  for (const entry of entries) {
    resourcesMap[entry.source] = [`${cargoTargetDir}\\release\\nsis\\x64\\${entry.target}`, entry.target]
    let dir = dirnameOf(entry.target)
    while (dir) {
      dirs.add(dir)
      dir = dirnameOf(dir)
    }
  }

  const mainBinaryName = conf?.mainBinaryName || readCargoPackageName(tauriDir)
  return {
    resources: resourcesMap,
    // 只保留「直接落文件」的目录：NSIS 的 File 会自己建中间层，多列无害但会与官方渲染不一致。
    resources_dirs: [...dirs]
      .filter((dir) => entries.some((entry) => dirnameOf(entry.target) === dir))
      .sort((a, b) => a.localeCompare(b)),
    binaries: {},
    main_binary_path: `${cargoTargetDir}\\release\\${mainBinaryName}.exe`,
    installer_icon: nsis.installerIcon ? resolve(tauriDir, nsis.installerIcon) : '',
    additional_plugins_path: `${localAppData}\\tauri\\NSIS\\Plugins\\x86-unicode\\additional`,
    product_name: conf?.productName ?? '',
    version: conf?.version ?? '',
    manufacturer: conf?.publisher ?? '',
  }
}

/** 读模板文件并按本模块的上下文渲染成最终要给 makensis 的文本。 */
export function renderNsisFromDisk({ templatePath, ...contextArgs }) {
  const template = readFileSync(templatePath, 'utf8')
  return renderNsisTemplate(template, buildNsisContext(contextArgs))
}

/* ── 自测用 CLI：渲染到 stdout 或指定文件 ────────────────────────────── */
if (process.argv[1] && process.argv[1].endsWith('render-nsis-template.mjs')) {
  const { writeFileSync } = await import('node:fs')
  const { homedir } = await import('node:os')
  const repo = resolve(process.argv[1], '..', '..')
  const tauriDir = join(repo, 'src', 'tauri')
  const conf = JSON.parse(readFileSync(join(tauriDir, 'tauri.conf.json'), 'utf8'))
  const rendered = renderNsisFromDisk({
    templatePath: join(tauriDir, 'nsis', 'installer.nsi'),
    tauriDir,
    cargoTargetDir: process.env.CARGO_TARGET_DIR || join(tauriDir, 'target'),
    conf,
    localAppData: process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
  })
  const outAt = process.argv[2]
  if (outAt && !outAt.startsWith('--')) writeFileSync(outAt, rendered, 'utf8')
  else process.stdout.write(rendered)
}
