/**
 * T-509 刀三 / T-534：**profile 根配置**（`cordis.yml`）里那些「本来不该在盘上」的块。
 *
 * 从 `dsh-platform.ts` 拆出来（那文件已经 500 行线上）：这里的逻辑只跟「根配置的文本形状」
 * 有关，不碰 vendor 安装、也不碰 profile 清单，边界天然独立。
 *
 * ## 两类该剔的块
 *
 * 1. **我们的桥条目**（块里有 `config.extensionId`）—— 扩展条目本来就「不落盘」：启停由
 *    `runtimeStates` 说话（D-003），条目由 `ensureRuntime` 每次启动动态 `tree.create`。
 *    但盘上曾经留下过 `wishful-ext-*` 四行（历史写入口的产物），于是启动顺序变成
 *    「`mountRootInclude` 先按旧 id 起一遍 → `ensureRuntime` 再按行 id 建一遍」，同一个插件
 *    apply 两次，`dsh-boot-suite` 当场 `webserver: duplicate exact route "/dsh-startup/splash.css"`
 *    起不来，另几个悄悄起了两份。
 *
 * 2. **指向 ghost 的插件本体行**（T-534）—— 形如 `- id: wishful-ext-dsh-todo-0`，`name` 是
 *    插件本体的 `file://` 绝对路径，没有 `extensionId`，所以第 1 条判据认不出它。插件目录
 *    被移走（旧验证靶子进了 `.trash`、用户手动删了）之后，这一行就指向一个不存在的模块，
 *    每次启动都去 apply 一个空。
 *
 * 判据都只认 YAML 里写得明明白白的东西（`extensionId` 键 / `file://` 且文件确实不在），
 * 其余写法（裸包名、相对路径、解析不了的值）一律原样保留 —— 那些有别的解析路径，不能
 * 拿「此刻文件不在」当理由删。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 块里的 `name` 是不是指向一个**已经不存在的** `file://` 模块。 */
function blockHasMissingModule(block: string[]): boolean {
  let raw = ''
  for (let i = 0; i < block.length; i += 1) {
    const matched = /^\s+name:\s*(.*)$/.exec(block[i])
    if (!matched) continue
    raw = matched[1].trim()
    // YAML 折叠标量：`name: >-` 时真值在下一行。
    if (raw === '' || raw === '>-' || raw === '>' || raw === '|' || raw === '|-') {
      raw = (block[i + 1] ?? '').trim()
    }
    break
  }

  const url = raw.replace(/^['"]|['"]$/g, '')
  if (!url.startsWith('file://')) return false
  try {
    return !existsSync(fileURLToPath(url))
  } catch {
    return false
  }
}

/**
 * 剔掉根配置里该剔的块（返回剔掉的条数）。
 *
 * 写回只在真有剔除时发生，其余情况一个字节都不动。
 *
 * @param dir profile 目录（`dsh-host/`）
 * @param filename 根配置文件名（`cordis.yml`，常量在 `dsh-platform.ts`）
 */
export function pruneProfileRootRows(dir: string, filename: string): number {
  const file = join(dir, filename)
  if (!existsSync(file)) return 0
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  if (text.trim().length === 0) return 0

  const kept: string[] = []
  let block: string[] = []
  let removed = 0
  const flush = (): void => {
    if (block.length === 0) return
    const isBridge = block.some((line) => /^\s+extensionId:\s*\S/.test(line))
    if (isBridge || blockHasMissingModule(block)) removed += 1
    else kept.push(...block)
    block = []
  }
  for (const line of text.split(/\r?\n/)) {
    // 顶层条目（`- id: …`）是分块边界，缩进行一律跟着上一块走。
    if (/^-\s/.test(line)) flush()
    block.push(line)
  }
  flush()
  if (removed === 0) return 0

  const rest = kept.join('\n').trim()
  writeFileSync(file, rest.length === 0 ? '[]\n' : `${rest}\n`, 'utf8')
  return removed
}
