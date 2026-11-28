/*
 * 组装 `latest.yml` —— 发版清单。
 *
 * 为什么是 `latest.yml` 而不是 Tauri 的 `latest.json`
 * ------------------------------------------------
 * `latest.json` 是 minisign 清单，只有 `tauri-plugin-updater` 认；本仓的发布产物要
 * 同时喂给三个地方：壳侧的更新检查（`src/tauri/src/updater/manifest.rs`）、官网
 * 下载目录（人肉和脚本都会读）、以及将来任何想核对「这个包是不是官方那个」的工具。
 * `electron-builder` 的 `latest.yml` 形状把这三种读者的需求都满足了 ——
 * 文件名、`sha512`、字节数写在一处，纯文本，一行一个键。
 *
 * 为什么这里不做 `.blockmap`
 * --------------------------
 * 块表确实要产（刀 8 起），但**不在这个文件里产**：它是对安装包字节做内容定义分块得来的，
 * 需要完整读一遍那个几十 MB 的文件，而这里只拿到 `sha512` 与 `size`。两件事拆开：
 * `scripts/lib/blockmap.mjs` 负责块表（`build-tauri.mjs` 在归集段直接调），本文件只管清单。
 *
 * 两者共同的硬约束：**在 `release/` 里必须同版本、同一次构建产**。块表总长与清单里的
 * `size` 不等时，客户端会直接判失败并退回全量。
 *
 * 形状（字段顺序即 electron-builder 的顺序，方便与旧产物 diff）：
 *
 *   version: 2.0.7
 *   files:
 *     - url: WishfulClaw-2.0.7-x64-setup.exe
 *       sha512: <base64>
 *       size: 132456789
 *   path: WishfulClaw-2.0.7-x64-setup.exe
 *   sha512: <base64>
 *   releaseDate: '2026-11-27T11:00:00.000Z'
 *   releaseNotesFile: release-notes-2.0.7.md        （可选）
 *
 * `path` / 顶层 `sha512` 与 `files[0]` 重复，是 electron-builder 的历史形状：
 * 老工具读顶层，新工具读 `files`。两份都写，两种读者都不会读空。
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

/**
 * 算安装包的 `base64(SHA-512)` 与字节数。
 *
 * 流式：安装包 70~130 MB，`readFileSync` 一次读完会让 node 常驻内存多背一份副本。
 */
export async function installerDigest(filePath) {
  const hash = createHash('sha512')
  let size = 0
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => {
      size += chunk.length
      hash.update(chunk)
    })
    stream.on('end', resolve)
    stream.on('error', reject)
  })
  return { sha512: hash.digest('base64'), size }
}

/**
 * YAML 标量要不要加引号。
 *
 * 只处理「我们自己产的值」会遇到的情形：文件名里有空格、`#`、`:` 这类字符时
 * 裸写会被 YAML 当成注释或键值分隔符，读出来是半个文件名。安装包名正常不会
 * 踩到，但改名的人不会记得这条，所以判据写成通用的。
 */
function scalar(value) {
  const text = String(value)
  if (text === '' || /[:#\s'"\\]/.test(text) || /^[-?&*!|>%@`]/.test(text)) {
    return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return text
}

/**
 * 渲染清单文本。
 *
 * @param {object} input
 * @param {string} input.version           版本号，与 `tauri.conf.json` 同值
 * @param {string} input.url               安装包下载地址：相对名或绝对 URL
 * @param {string} input.sha512            base64(SHA-512)
 * @param {number} input.size              字节数
 * @param {string} [input.releaseDate]     ISO 时间，缺省取当前时刻
 * @param {string} [input.releaseNotesFile] 外置更新说明的文件名（相对清单目录）
 */
export function renderLatestManifest({
  version,
  url,
  sha512,
  size,
  releaseDate,
  releaseNotesFile
}) {
  if (!version) throw new Error('latest.yml 需要 version')
  if (!url) throw new Error('latest.yml 需要安装包地址')
  if (!sha512) throw new Error('latest.yml 需要 sha512 —— 没有它客户端拒绝安装')
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`latest.yml 的 size 必须是正数，实得 ${size}`)
  }

  const date = releaseDate ?? new Date().toISOString()
  const lines = [
    `version: ${scalar(version)}`,
    'files:',
    `  - url: ${scalar(url)}`,
    `    sha512: ${scalar(sha512)}`,
    `    size: ${size}`,
    `path: ${scalar(url)}`,
    `sha512: ${scalar(sha512)}`,
    `releaseDate: '${date}'`
  ]
  if (releaseNotesFile) {
    lines.push(`releaseNotesFile: ${scalar(releaseNotesFile)}`)
  }
  return `${lines.join('\n')}\n`
}
