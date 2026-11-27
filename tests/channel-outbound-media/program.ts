/*
 * T-261（旧实现 S-355 D-6 / D-7）：出站媒体读源的三道护栏 + 凭据路径黑名单。
 *
 * 为什么这套测试非写不可 —— 出问题的三条路径用户一个都看不见：
 *
 * 1. `ChannelSendFile` 的 `source` 语义是「任意文件」，模型可以塞几百 MB，
 *    旧实现用 `readFileSync` 一次性读进主进程堆，微信侧还会再复制一份；
 * 2. 远端分支 `fetch()` 没有超时，地址不响应就把渠道服务挂着；
 * 3. 渠道会话里这批文件工具**免审批**（渠道弹不出审批框），所以
 *    `ChannelSendImage(source: "~/.ssh/id_rsa")` 会被直接发到群里。
 *
 * 第 3 条最要紧：黑名单**误伤**同样致命 —— 挡住了「把刚生成的图发出去」这个
 * 主场景，功能就废了。所以必拒与不误伤两边都要盯。
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  MAX_OUTBOUND_MEDIA_BYTES,
  assertOutboundSourceAllowed,
  readBinarySource
} from '../../src/host/ipc/channel-handlers/channel-handler-utils'

let checks = 0

function check(condition: boolean, message: string): void {
  checks++
  assert.ok(condition, message)
}

/** 断言调用抛错，并且消息里含指定片段。 */
async function expectError(
  run: () => Promise<unknown> | unknown,
  fragment: string,
  message: string
): Promise<void> {
  let error: unknown
  try {
    await run()
  } catch (caught) {
    error = caught
  }
  checks++
  assert.ok(error instanceof Error, `${message} —— 期望抛错，实际没有抛`)
  assert.ok(
    (error as Error).message.includes(fragment),
    `${message} —— 错误消息应含 "${fragment}"，实际是 "${(error as Error).message}"`
  )
}

/** 这些路径必须被拒：整目录都是凭据容器，或文件本身就是凭据。 */
const MUST_BLOCK = [
  // 目录（任一层命中）
  'C:\\Users\\x\\.ssh\\id_rsa',
  '/home/x/.ssh/config',
  'C:\\Users\\x\\.aws\\credentials',
  'D:\\proj\\.env',
  '/home/x/.gnupg/private-keys-v1.d/x.key',
  '/home/x/.kube/config',
  'C:\\Users\\x\\.docker\\config.json',
  // 大小写 / 分隔符变体
  'C:\\Users\\x\\.SSH\\ID_RSA',
  'C:/Users/x/.SSH/id_ed25519',
  // 文件名
  'C:\\proj\\.env',
  'C:\\proj\\.env.local',
  'C:\\proj\\.env.production',
  'C:\\Users\\x\\.npmrc',
  'C:\\Users\\x\\.netrc',
  'C:\\Users\\x\\.pgpass',
  'C:\\Users\\x\\credentials',
  'C:\\Users\\x\\credentials.json',
  // SSH 私钥名（任意目录）
  '/tmp/id_rsa',
  '/tmp/id_dsa',
  '/tmp/id_ecdsa',
  '/tmp/id_ed25519',
  // 证书 / 密钥容器
  'C:\\proj\\server.pem',
  'C:\\proj\\bundle.p12',
  'C:\\proj\\cert.pfx'
]

/**
 * 这些**不得**误伤。比必拒那半边更要紧 —— 误伤会把「发刚生成的图」这个主场景
 * 一起挡掉，功能直接废掉。
 */
const MUST_ALLOW = [
  'C:\\Users\\x\\Pictures\\shot.png',
  'C:\\Users\\x\\AppData\\Local\\Temp\\生成图-2026-11-11.png',
  'C:\\proj\\dist\\chart.webp',
  '/tmp/id_rsa.pub', // 公钥不是凭据
  'C:\\proj\\.envrc', // 不是 .env，也不是 .env.*
  'C:\\proj\\.environment.md',
  '/home/x/.cache/thumb.png', // 任意点目录不拦（只有清单内的才拦）
  'https://example.com/image.png', // 远端不涉及本机凭据
  'http://example.com/.env' // URL 一律放行，由服务端决定
]

async function main(): Promise<void> {
  // ── 1. 凭据黑名单：必拒 ────────────────────────────────────────────────
  for (const value of MUST_BLOCK) {
    await expectError(
      () => assertOutboundSourceAllowed(value),
      'Refusing to send a credential file',
      `必拒：${value}`
    )
  }

  // ── 2. 凭据黑名单：不得误伤 ────────────────────────────────────────────
  for (const value of MUST_ALLOW) {
    let threw = false
    try {
      assertOutboundSourceAllowed(value)
    } catch {
      threw = true
    }
    check(!threw, `不得误伤：${value}`)
  }

  // ── 3. 拒在 stat 之前：连「文件存不存在」都不透露 ──────────────────────
  // 指向一个**不存在**的凭据路径，若报的是 File not found 就说明先 stat 了。
  await expectError(
    () => readBinarySource(path.join(os.homedir(), '.ssh', 'definitely-not-here'), 'f.bin'),
    'Refusing to send a credential file',
    '凭据路径在不存在的文件上也必须报「拒绝」，不能报「找不到」'
  )

  // ── 4. 本地读取：正常路径可用，事件循环不被阻塞 ────────────────────────
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wishful-media-'))
  try {
    const okFile = path.join(tmpDir, 'hello.txt')
    fs.writeFileSync(okFile, 'hello media')
    const ok = await readBinarySource(okFile, 'fallback.bin')
    check(ok.buffer.toString('utf8') === 'hello media', '本地文件能正常读出来')
    check(ok.fileName === 'hello.txt', '文件名取自路径 basename')

    // ── 5. 上界：stat 阶段就拒，不把 31 MB 读进堆 ────────────────────────
    const bigFile = path.join(tmpDir, 'big.bin')
    fs.writeFileSync(bigFile, Buffer.alloc(MAX_OUTBOUND_MEDIA_BYTES + 1024))
    await expectError(
      () => readBinarySource(bigFile, 'big.bin'),
      'Outbound media too large',
      '超过 30 MB 的文件必须被拒'
    )
    check(MAX_OUTBOUND_MEDIA_BYTES === 30 * 1024 * 1024, '上界是 30 MB（底座护栏，不是平台规则）')

    // ── 6. 目录与空路径 ────────────────────────────────────────────────
    await expectError(() => readBinarySource(tmpDir, 'dir.bin'), 'Not a file', '目录不是可发送的文件')
    await expectError(() => readBinarySource('   ', 'x.bin'), 'File path is empty', '空路径直接拒')
    await expectError(
      () => readBinarySource(path.join(tmpDir, 'nope.txt'), 'x.bin'),
      'File not found',
      '不存在的普通文件报「找不到」'
    )

    // ── 7. 远端：content-length 提前拒 + 正常下载 ───────────────────────
    const realFetch = globalThis.fetch
    try {
      globalThis.fetch = (async () =>
        new Response('x', {
          status: 200,
          headers: { 'content-length': String(MAX_OUTBOUND_MEDIA_BYTES + 1) }
        })) as typeof fetch
      await expectError(
        () => readBinarySource('https://example.com/huge.bin', 'huge.bin'),
        'Outbound media too large',
        '远端声明超过上界 ⇒ 在读 body 之前就拒'
      )

      globalThis.fetch = (async () =>
        new Response('remote-bytes', { status: 200 })) as typeof fetch
      const remote = await readBinarySource('https://example.com/a.png', 'fallback.png')
      check(remote.buffer.toString('utf8') === 'remote-bytes', '远端正常下载可用')
      check(remote.fileName === 'a.png', '远端文件名取自 URL pathname')

      globalThis.fetch = (async () =>
        new Response('nope', { status: 404 })) as typeof fetch
      await expectError(
        () => readBinarySource('https://example.com/gone.png', 'gone.png'),
        'Download URL failed: HTTP 404',
        'HTTP 非 2xx 报状态码'
      )

      // 远端 body 为空 ⇒ 明确报错，不要把空 buffer 当成功发出去
      globalThis.fetch = (async () => new Response('', { status: 200 })) as typeof fetch
      await expectError(
        () => readBinarySource('https://example.com/empty.png', 'empty.png'),
        'empty body',
        '空响应体必须报错'
      )
    } finally {
      globalThis.fetch = realFetch
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  console.log(`channel-outbound-media: ${checks} assertions passed`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
