/*
 * T-466 回归：宿主代发的内部请求要能被插件的 `connection.requestRejection` 认出来。
 *
 * 病根：`dsh-media-desk` 照 dsh 的写法给每条路由把门 ——
 * `connection.requestRejection({ headers: req.headers })`，过不了就回「未授权」。
 * 上游那道门查两件事：Host/Origin（我们塞了 `host: 127.0.0.1`，能过）和
 * **浏览器登录 cookie**（我们从来不发，永远过不了）。
 *
 * 钉四件事：
 *   1. `dispatchPluginHttp` 合出来的 req 带宿主标记，且渲染层传的同名头盖不过它；
 *   2. 带标记的请求 `requestRejection` 返 undefined（放行）；
 *   3. 不带标记的请求**原样交给上游**（这里用假的连接服务返 401 代替）；
 *   4. 包装是幂等的，且其余属性（含函数 `this`）逐字透传。
 */

import assert from 'node:assert/strict'

import { dispatchPluginHttp, disposePluginHttpRoutes, registerPluginHttpRoute } from '../../src/host/extensions/extension-http'
import { HOST_REQUEST_HEADER, isHostRequest, trustHostRequests } from '../../src/host/extensions/host-request-trust'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

test('宿主代发时盖章，渲染层伪造的同名头被覆盖', async () => {
  const id = 'probe-stamp'
  let seen: unknown
  const off = registerPluginHttpRoute(id, {
    kind: 'exact',
    path: '/probe/stamp',
    handler: (req, res) => {
      seen = req.headers
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    }
  })
  try {
    // 假装渲染层自己塞了一个猜的标记：必须被宿主覆盖掉。
    const result = await dispatchPluginHttp({
      extensionId: id,
      method: 'GET',
      url: '/probe/stamp',
      headers: { [HOST_REQUEST_HEADER]: 'forged', 'x-other': 'kept' },
      timeoutMs: 2000
    })
    assert.equal(result.status, 200)
    const headers = seen as Record<string, string>
    assert.notEqual(headers[HOST_REQUEST_HEADER], 'forged', '渲染层不能自己决定这个标记')
    assert.equal(headers['x-other'], 'kept', '其它头必须原样保留')
    assert.equal(headers['host'], '127.0.0.1')
    assert.equal(isHostRequest(headers), true, '宿主代发的请求必须被认出来')
  } finally {
    off()
    disposePluginHttpRoutes(id)
  }
})

test('带标记 ⇒ requestRejection 放行；不带 ⇒ 原样交给上游', () => {
  let calls = 0
  const upstream = {
    requestRejection(_request?: { headers?: unknown }): 401 | undefined {
      calls += 1
      return 401
    }
  }
  const trusted = trustHostRequests(upstream) as typeof upstream

  assert.equal(trusted.requestRejection({ headers: {} }), 401, '外部/浏览器请求仍走上游那道门')
  assert.equal(calls, 1)

  // 猜的标记不管用：不是本进程那个 token，就仍然交给上游（calls 继续加）。
  const stamped = { headers: { [HOST_REQUEST_HEADER]: 'nope' } }
  assert.equal(trusted.requestRejection(stamped), 401, '猜的标记不管用')
  assert.equal(calls, 2)
})

test('带真实标记时放行，且不把请求再交给上游', () => {
  let calls = 0
  const upstream = {
    requestRejection(_request?: { headers?: unknown }): 401 | undefined {
      calls += 1
      return 401
    }
  }
  const trusted = trustHostRequests(upstream) as typeof upstream
  // 直接从第一支测试拿不到 token（进程内随机、不导出）；用宿主真发一条来取。
  return (async () => {
    const id = 'probe-trust-token'
    let headers: Record<string, string | undefined> = {}
    const off = registerPluginHttpRoute(id, {
      kind: 'exact',
      path: '/probe/token',
      handler: (req, res) => {
        headers = req.headers
        res.writeHead(200)
        res.end()
      }
    })
    try {
      await dispatchPluginHttp({ extensionId: id, method: 'GET', url: '/probe/token', timeoutMs: 2000 })
      assert.equal(trusted.requestRejection({ headers }), undefined, '宿主代发的请求必须放行')
      assert.equal(calls, 0, '放行时不该打扰上游')
      assert.equal(trusted.requestRejection({ headers: {} }), 401)
      assert.equal(calls, 1)
    } finally {
      off()
      disposePluginHttpRoutes(id)
    }
  })()
})

test('幂等，其余属性逐字透传且 this 正确', () => {
  const upstream = {
    marker: 'kept',
    requestRejection: () => 401 as const,
    register(this: { marker: string }): string {
      return this.marker
    }
  }
  const once = trustHostRequests(upstream)
  const twice = trustHostRequests(once)
  assert.equal(once, twice, '同一个实例重复包装必须返回同一个 Proxy')
  const face = once as unknown as typeof upstream
  assert.equal(face.marker, 'kept')
  assert.equal(face.register(), 'kept', '方法必须绑回原实例，不能丢 this')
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

  console.log(`host-request-trust: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

// esbuild 打 cjs 不支持顶层 await：必须包一层。
void main()
