/*
 * T-390 刀 2 的宿主侧：把已装插件的**浏览器半源码**取出来交给渲染层。
 *
 * 为什么不直接读 `extension.json` 的 `entry`：那个是 host 半（我们的工具执行器用它），
 * dsh 的 UI 插件是**两半**——`main` 走宿主，`exports["./client"]` 走浏览器。
 * 安装收尾时已经把 `dshClientEntry` 写进清单（`install-runner.ts` 的 `resolveClientEntry`），
 * 这里只负责读文件，不再猜路径。
 *
 * 为什么不在安装时把源码一起塞进扩展列表：源码是几十 KB 的文本，列表每次刷新都带着它，
 * 一个插件中心开两次就把内存撑起来了。按需取、取完即用。
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, normalize, sep } from 'node:path'

import { resolveDataPath } from '../lib/data-dir'

/** 失败原因的分类。`no-client-half` 是**正常情况**（纯宿主插件占多），调用方不应报警。 */
export type ClientBundleFailureCode =
  | 'bad-id'
  | 'no-manifest'
  | 'bad-manifest'
  | 'no-client-half'
  | 'escape'
  | 'missing-file'
  | 'read-failed'

export type ClientBundleReadResult =
  | { ok: true; extensionId: string; entry: string; source: string }
  | { ok: false; extensionId: string; code: ClientBundleFailureCode; reason: string }

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 读一个扩展的浏览器半源码。
 *
 * `entry` 来自清单，而清单可能是**手写的**（`extension/install-from-folder` 那条老路），
 * 所以路径必须落回扩展目录之内：`../../` 这种写法不该因为「清单是我们自己写的」就放行。
 */
export async function readClientBundle(
  extensionId: string,
  extensionsRoot: string = resolveDataPath('extensions')
): Promise<ClientBundleReadResult> {
  if (!/^[a-z0-9_-]{2,64}$/.test(extensionId)) {
    return { ok: false, extensionId, code: 'bad-id', reason: `扩展 id 不合法：${extensionId}` }
  }

  const extensionDir = join(extensionsRoot, extensionId)
  const manifestPath = join(extensionDir, 'extension.json')
  if (!existsSync(manifestPath)) {
    return { ok: false, extensionId, code: 'no-manifest', reason: `没有找到扩展清单：${manifestPath}` }
  }

  let manifest: Record<string, unknown>
  try {
    manifest = asRecord(JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, '')))
  } catch (error) {
    return {
      ok: false,
      extensionId,
      code: 'bad-manifest',
      reason: `扩展清单读不出来：${error instanceof Error ? error.message : String(error)}`
    }
  }

  const entry = typeof manifest.dshClientEntry === 'string' ? manifest.dshClientEntry.trim() : ''
  if (entry === '') {
    return {
      ok: false,
      extensionId,
      code: 'no-client-half',
      reason: '这个插件没有浏览器半（清单里没有 dshClientEntry）'
    }
  }

  const relative = normalize(entry.replace(/^\.\//, ''))
  if (relative.startsWith('..') || relative.includes(`..${sep}`)) {
    return { ok: false, extensionId, code: 'escape', reason: `浏览器半入口越出了扩展目录：${entry}` }
  }

  const file = join(extensionDir, relative)
  if (!existsSync(file)) {
    return { ok: false, extensionId, code: 'missing-file', reason: `清单写了 ${entry}，但文件不存在` }
  }

  try {
    const source = await readFile(file, 'utf8')
    return { ok: true, extensionId, entry, source }
  } catch (error) {
    return {
      ok: false,
      extensionId,
      code: 'read-failed',
      reason: `浏览器半源码读不出来：${error instanceof Error ? error.message : String(error)}`
    }
  }
}

/**
 * T-445：这台扩展有没有**浏览器半**，同步答。
 *
 * 与 `readClientBundle` 同一套口径（清单 `dshClientEntry` 非空、不越界、文件在），
 * 但**不读源码** —— 状态分级是高频调用，为判定「这插件有没有产出」去读几十 KB 体文件不值。
 * 只给「三样全零」那条失败判据用，不把 `readClientBundle` 换掉（那边要真源码）。
 */
export function hasClientHalf(
  extensionDir: string,
  manifest: Record<string, unknown>
): boolean {
  const entry = typeof manifest.dshClientEntry === 'string' ? manifest.dshClientEntry.trim() : ''
  if (entry === '') return false
  const relative = normalize(entry.replace(/^\.\//, ''))
  if (relative.startsWith('..') || relative.includes(`..${sep}`)) return false
  return existsSync(join(extensionDir, relative))
}

/**
 * 方法表：`extension-js/client-bundle`。
 *
 * 和安装那三条同一域（`extension-js:` 前缀整域转发，加方法不用改 Rust）。
 */
export const extensionClientBundleHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
  'extension-js/client-bundle': async (params) => {
    const record = asRecord(params)
    const extensionId = typeof record.extensionId === 'string' ? record.extensionId.trim() : ''
    if (extensionId === '') return { ok: false, extensionId: '', code: 'bad-id', reason: '没给 extensionId' }
    return readClientBundle(extensionId)
  }
}
