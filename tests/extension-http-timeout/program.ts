/*
 * T-449 回归：插件路由的超时按方法分档。
 *
 * 病根：`extension-http.ts` 原来一个 `HANDLER_TIMEOUT_MS = 5000` 打天下，
 * 注释理由是「插件的 handler 是同步读盘的活」。读是，写不是：
 * `dshmarket` 的 `/dsh-market/install` 跑完 pnpm 才 `end()`，一次几分钟。
 * 5 秒必然 504 ⇒ 市场显示失败，而包已经装上了 ⇒ 用户重试 ⇒ 两个 npm 抢一个目录。
 *
 * 钉四件事：
 *   1. GET / HEAD 仍是 5 秒；
 *   2. POST / PUT / PATCH / DELETE 都是 10 分钟；
 *   3. GET 超时仍然 504 + `error: 'timeout'`（不静默、不假装成功）；
 *   4. 同样的短超时下 POST 不被掐断 —— 这条就是「安装不该 5 秒被判死」的最小复现。
 */

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import {
  dispatchPluginHttp,
  disposePluginHttpRoutes,
  handlerTimeoutMs,
  registerPluginHttpRoute
} from '../../src/host/extensions/extension-http'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

test('GET / HEAD 的上限还是 5 秒', () => {
  assert.equal(handlerTimeoutMs('GET'), 5000)
  assert.equal(handlerTimeoutMs('HEAD'), 5000)
  assert.equal(handlerTimeoutMs('get'), 5000, '大小写不该改变分档')
})

test('四个写方法都是 10 分钟', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
    assert.equal(handlerTimeoutMs(method), 600_000, `${method} 应按写操作给 10 分钟`)
  }
})

test('GET 超时仍回 504，并写明是超时', async () => {
  const id = 'probe-get-timeout'
  const off = registerPluginHttpRoute(id, {
    path: '/probe/slow',
    // 永不 resolve 的 handler：模拟「插件卡住」。
    handler: () => new Promise<void>(() => {})
  })
  try {
    const result = await dispatchPluginHttp({
      extensionId: id,
      method: 'GET',
      url: '/probe/slow',
      timeoutMs: 30
    })
    assert.equal(result.status, 504)
    assert.equal(result.error, 'timeout')
    assert.match(result.body, /30ms|超过 0 秒|没有回应/)
    assert.equal(result.route, '/probe/slow')
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('同样的短超时下 POST 不被掐断（安装的最小复现）', async () => {
  const id = 'probe-post-long'
  const off = registerPluginHttpRoute(id, {
    path: '/probe/install',
    handler: async (_req, res) => {
      // 比 GET 的 5 秒还慢，但仍远在写操作的 10 分钟内。
      await new Promise((resolve) => setTimeout(resolve, 120))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, installed: 'demo' }))
    }
  })
  try {
    const result = await dispatchPluginHttp({
      extensionId: id,
      method: 'POST',
      url: '/probe/install',
      body: JSON.stringify({ url: 'https://github.com/example/demo' }),
      // 不传 timeoutMs：走真实分档 —— POST 应该拿到 10 分钟，120ms 远在其内。
      timeoutMs: undefined
    })
    assert.equal(result.status, 200)
    assert.equal(result.body, JSON.stringify({ ok: true, installed: 'demo' }))
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('写操作超时的文案说清「可能仍在后台」', async () => {
  const id = 'probe-post-timeout'
  const off = registerPluginHttpRoute(id, {
    path: '/probe/slow-install',
    handler: () => new Promise<void>(() => {})
  })
  try {
    const result = await dispatchPluginHttp({
      extensionId: id,
      method: 'POST',
      url: '/probe/slow-install',
      timeoutMs: 20
    })
    assert.equal(result.status, 504)
    assert.match(result.body, /仍在后台/)
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('二进制响应走 bodyBase64，不被 UTF-8 解码弄坏（T-472）', async () => {
  const id = 'probe-binary'
  // 一段 JPEG 头 + 非法 UTF-8 字节：以前 `res.body += chunk` 会把它变成 U+FFFD。
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const off = registerPluginHttpRoute(id, {
    path: '/probe/cover',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      res.end(jpeg)
    }
  })
  try {
    const result = await dispatchPluginHttp({ extensionId: id, method: 'GET', url: '/probe/cover' })
    assert.equal(result.status, 200)
    // 文本位留空：不拿乱码冒充正文（调用方靠 bodyBase64 判二进制）。
    assert.equal(result.body, '')
    assert.ok(result.bodyBase64, '二进制响应必须给 bodyBase64')
    assert.deepEqual(Buffer.from(result.bodyBase64, 'base64'), jpeg, '字节必须与插件写出的完全一致')
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('文本响应仍然走 body，且不额外给 bodyBase64', async () => {
  const id = 'probe-text'
  const off = registerPluginHttpRoute(id, {
    path: '/probe/json',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    }
  })
  try {
    const result = await dispatchPluginHttp({ extensionId: id, method: 'GET', url: '/probe/json' })
    assert.equal(result.body, JSON.stringify({ ok: true }))
    assert.equal(result.bodyBase64, undefined, '文本不该走 base64（插件读到的是 JSON 不是 base64）')
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('本机 HTTP 出口真的把字节发给 WebView（T-472 的 `<base>` 落点）', async () => {
  const id = 'probe-http-binary'
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const off = registerPluginHttpRoute(id, {
    path: '/probe/http-cover',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      res.end(jpeg)
    }
  })
  // `.mjs` 没有类型声明；运行时由 esbuild 内联成同一份模块实例（路由表才是同一张）。
  // @ts-ignore
  const { startPluginHttpServer } = await import('../../src/sidecar/runtime/plugin-http-server.mjs')
  try {
    const origin = await startPluginHttpServer()
    assert.ok(origin, '出口必须绑得上端口')
    const response = await fetch(`${origin}probe/http-cover`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/jpeg')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(
      Buffer.from(await response.arrayBuffer()),
      jpeg,
      '`<img>` 拿到的必须是原字节，不是 UTF-8 解码后的乱码'
    )
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('本机出口按官方语义服务：写操作只到插件自己声明过的路由（T-515）', async () => {
  const id = 'probe-http-guard'
  let reached = 0
  const off = registerPluginHttpRoute(id, {
    // 真实威胁面就是插件的写入口（trae 的签到、市场的 install 都是这个形状）：
    // 出口必须让它们到得了自己的 handler —— T-472 的「写方法一律 405」正是
    // 「签到点了没反应」的根因（T-515）。
    path: '/probe/secret',
    handler: (_req, res) => {
      reached += 1
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('reached')
    }
  })
  // @ts-ignore
  const { startPluginHttpServer } = await import('../../src/sidecar/runtime/plugin-http-server.mjs')
  try {
    const origin = await startPluginHttpServer()
    assert.ok(origin, '出口必须绑得上端口')

    // pathname 必须是 `/`：市场的 `api()` 靠它拼 `/dsh-market/…`（见 T-472 §七 11-24）。
    const url = new URL(origin)
    assert.equal(url.pathname, '/', `出口的 pathname 必须是 /，实际 ${url.pathname}`)

    // 预检：不过这一关，插件的 POST 连发都发不出来（浏览器直接 ERR_FAILED）。
    const preflight = await fetch(`${origin}probe/secret`, {
      method: 'OPTIONS',
      headers: {
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type'
      }
    })
    assert.equal(preflight.status, 204, 'OPTIONS 必须回 204')
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
    assert.ok(
      /POST/.test(preflight.headers.get('access-control-allow-methods') ?? ''),
      'allow-methods 必须含 POST'
    )
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'content-type')

    // 写操作真的能到插件自己的 handler。
    const posted = await fetch(`${origin}probe/secret`, { method: 'POST', body: '{}' })
    assert.equal(posted.status, 200, 'POST 必须到得了插件自己声明的路由')
    assert.equal(reached, 1)

    // 但没路由的写操作仍然是 404：出口不放行「什么路径都执行」。
    const stray = await fetch(`${origin}probe/nothing`, { method: 'POST', body: '{}' })
    assert.equal(stray.status, 404, '未命中的写操作必须 404')

    // 绑定在环回上，不对外网开放。
    assert.ok(origin.startsWith('http://127.0.0.1:'), `必须只绑 127.0.0.1，实际 ${origin}`)
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('插件 `stream.pipe(res)` 的图片要等流写完才取字节（T-472）', async () => {
  const id = 'probe-pipe'
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
  const off = registerPluginHttpRoute(id, {
    path: '/probe/piped',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      // 真插件的 `sendFile` 就是这样发的：`createReadStream(file).pipe(res)`。
      // 故意 20ms 后才给数据 —— 同步快照拿到的必然是空 body。
      const source = new Readable({ read() {} })
      setTimeout(() => {
        source.push(jpeg)
        source.push(null)
      }, 20)
      return source.pipe(res as never)
    }
  })
  try {
    const result = await dispatchPluginHttp({ extensionId: id, method: 'GET', url: '/probe/piped' })
    assert.equal(result.status, 200)
    assert.ok(result.bodyBase64, '图片必须走 bodyBase64')
    assert.deepEqual(Buffer.from(result.bodyBase64, 'base64'), jpeg, 'pipe 的字节一个都不能少')
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('插件用 `req.on(\'data\'|\'end\')` 读体（T-474 壁纸引擎的设置面板）', async () => {
  const id = 'probe-stream-events'
  const payload = JSON.stringify({ glassAlpha: 70, 备注: '中文也要原样过去' })
  let ended = false
  const off = registerPluginHttpRoute(id, {
    path: '/probe/settings',
    handler: (req, res) => {
      // `dsh-plugin-wallpaper-engine/lib/routes/settings.js:119` 就是这样写的：
      // `armBodyIdleTimeout(req, …)` → `req.on('data', …)` → `req.on('end', …)`。
      // 旧实现只给了 `[Symbol.asyncIterator]`，这里第一行就是 TypeError。
      assert.equal(typeof (req as never as { on?: unknown }).on, 'function', '`req.on` 必须存在')
      assert.equal(req.complete, true)
      const chunks: Buffer[] = []
      ;(req as never as Readable).on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      ;(req as never as Readable).on('end', () => {
        ended = true
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ got: Buffer.concat(chunks).toString('utf8') }))
      })
    }
  })
  try {
    const result = await dispatchPluginHttp({
      extensionId: id,
      method: 'PUT',
      url: '/probe/settings',
      body: payload
    })
    assert.equal(result.status, 200)
    assert.equal(ended, true, '`end` 必须真的发出来')
    assert.equal(JSON.parse(result.body).got, payload, '事件方式读到的体必须一字不差')
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('handler 在 `await` 之后才挂监听也能拿到体（T-474）', async () => {
  const id = 'probe-stream-late'
  const payload = 'late-listener'
  const off = registerPluginHttpRoute(id, {
    path: '/probe/late',
    handler: async (req, res) => {
      // 先 await 一拍再挂监听 —— 微任务时机的实现会在这里落空。
      await new Promise((resolve) => setTimeout(resolve, 5))
      const chunks: Buffer[] = []
      ;(req as never as Readable).on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      ;(req as never as Readable).on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(Buffer.concat(chunks).toString('utf8'))
      })
    }
  })
  try {
    const result = await dispatchPluginHttp({
      extensionId: id,
      method: 'PUT',
      url: '/probe/late',
      body: payload
    })
    assert.equal(result.status, 200)
    assert.equal(result.body, payload, '晚会听的 `data` + `end` 也必须收到')
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(`       ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.log(`extension-http-timeout: ${tests.length - failed}/${tests.length} 通过`)
  // 本机 HTTP 出口是常驻监听，不关掉进程就不退（keep-alive 连接会一直 hold）。
  // @ts-ignore
  const { stopPluginHttpServer } = await import('../../src/sidecar/runtime/plugin-http-server.mjs')
  await stopPluginHttpServer()
  if (failed > 0) process.exitCode = 1
}

// esbuild 打 cjs 不支持顶层 await：必须包一层。
void main()
