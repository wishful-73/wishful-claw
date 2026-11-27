// 远程图片抓取探针（T-208）。
//
// 用法: node scripts/probes/image-fetch-check.mjs [port]
//       port 缺省 9334（dev 壳的 remote-debugging 端口）
//
// 验什么：`window.api.fetchImageBase64` / `downloadImage` 这条链在壳里能通。
// 这两个方法在主仓只是 `preload/index.d.ts` 里的一行类型声明，`api` 对象里从来没有 ——
// 主仓 Electron 版里 `ImagePreview.tsx:206` 一直是 `TypeError`。
//
// 自包含：探针自己起一个 127.0.0.1 的图片服务，再通过 CDP 让页面去抓它。
// 不依赖外网（GitHub raw 之类随时可能 403 或被墙，探针不该靠运气）。
//
// 退出码：0 全过 / 1 有失败 / 3 连不上壳

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'

const port = Number(process.argv[2] ?? 9334)
const IMAGE_PORT = 8791

// 1×1 红点 PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

const server = createServer((req, res) => {
  if (req.url === '/a.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG_1X1.length })
    return res.end(PNG_1X1)
  }
  // 同字节，但把类型声明成通用二进制 —— 验壳侧按魔数嗅探
  if (req.url === '/octet.png') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    return res.end(PNG_1X1)
  }
  if (req.url === '/404') {
    res.writeHead(404)
    return res.end('nope')
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' })
  res.end('hello')
})

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json().catch(() => null)
if (!targets) {
  console.error(`连不上 CDP :${port}（壳没起？端口被别的实例占了？）`)
  process.exit(3)
}

await new Promise((resolve) => server.listen(IMAGE_PORT, '127.0.0.1', resolve))

const base = `http://127.0.0.1:${IMAGE_PORT}`
const expr = `(async () => {
  const out = {}

  const ok = await window.api.fetchImageBase64({ url: '${base}/a.png' })
  out.png = {
    error: ok.error ?? null,
    mimeType: ok.mimeType ?? null,
    dataLen: ok.data ? ok.data.length : 0,
    pngMagic: typeof ok.data === 'string' && ok.data.startsWith('iVBORw0KGgo')
  }

  const octet = await window.api.fetchImageBase64({ url: '${base}/octet.png' })
  out.octet = { error: octet.error ?? null, mimeType: octet.mimeType ?? null }

  const bare = await window.api.fetchImageBase64('${base}/a.png')
  out.bareString = { error: bare.error ?? null, dataLen: bare.data ? bare.data.length : 0 }

  const notFound = await window.api.fetchImageBase64({ url: '${base}/404' })
  out.notFound = { error: notFound.error ?? null }

  const fileScheme = await window.api.fetchImageBase64({ url: 'file:///C:/Windows/win.ini' })
  out.fileScheme = { error: fileScheme.error ?? null }

  // downloadImage 的失败分支：抓取失败就该直接回 { error }，不弹出保存对话框
  const dl = await window.api.downloadImage({ url: '${base}/404', defaultName: 'probe.png' })
  out.downloadFails = { error: dl.error ?? null }

  return JSON.stringify(out)
})()`

const child = spawn(
  process.execPath,
  ['scripts/probes/cdp-eval.mjs', '--port', String(port), '--timeout', '60000', '--expr', expr],
  { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'inherit'] }
)

let buf = ''
child.stdout.on('data', (c) => (buf += c.toString()))

const done = (code, lines) => {
  server.close()
  if (lines) lines.forEach((l) => console.log(l))
  process.exit(code)
}

child.on('exit', (code) => {
  if (code !== 0) return done(code ?? 1, [buf.trim()])

  let r
  try {
    r = JSON.parse(buf.trim())
  } catch {
    return done(1, ['返回不是 JSON：', buf.trim()])
  }

  const checks = [
    ['抓取 PNG', !r.png.error && r.png.dataLen > 0 && r.png.pngMagic, JSON.stringify(r.png)],
    ['Content-Type 为 image/png', r.png.mimeType === 'image/png', r.png.mimeType],
    [
      'application/octet-stream 按魔数嗅探',
      r.octet.mimeType === 'image/png',
      `拿到 ${r.octet.mimeType}`
    ],
    ['裸字符串载荷', !r.bareString.error && r.bareString.dataLen > 0, JSON.stringify(r.bareString)],
    ['404 回 error 而不抛', typeof r.notFound.error === 'string', r.notFound.error],
    [
      'file:// 被拒',
      typeof r.fileScheme.error === 'string',
      r.fileScheme.error ?? '（没有报错，安全底线破了）'
    ],
    [
      'downloadImage 抓取失败直接回 error',
      typeof r.downloadFails.error === 'string',
      r.downloadFails.error
    ]
  ]

  let failed = 0
  const lines = checks.map(([label, ok, detail]) => {
    if (!ok) failed += 1
    return `${ok ? '✅' : '❌'} ${label.padEnd(32)} ${detail}`
  })

  lines.push('')
  lines.push(failed === 0 ? `${checks.length}/${checks.length} 全过` : `${checks.length - failed}/${checks.length} 通过，${failed} 失败`)
  done(failed === 0 ? 0 : 1, lines)
})
