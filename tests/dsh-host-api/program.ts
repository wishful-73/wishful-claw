/*
 * T-392 期 3 刀 1 回归：`/api/agent-plugins/suite`（点开一张套件卡的详情）。
 *
 * 钉四件事：
 *   1. 目录里有的套件 → 200，且 `sourceId / suiteId / name` 与目录一致；
 *   2. 装没装、启没启用看已装清单，**不许猜**；
 *   3. 内容块（skills / commands / agents / mcpServers …）一律空 —— 我们没扫过，就不许编条目；
 *      形状必须是数组/对象本身（面板直接 `.map`/`.length`，给 null 就是当场崩）；
 *   4. 缺 `suiteId` → 400，目录里没有 → 404，目录拉不到 → 502：三种话分开说。
 */

import assert from 'node:assert/strict'

import {
  createDshHostHandlers,
  type DshHostApiDeps
} from '../../src/renderer/src/lib/plugins/dsh-host-api'

const tests: Array<[string, () => Promise<void>]> = []

function test(name: string, run: () => Promise<void>): void {
  tests.push([name, run])
}

function deps(overrides: Partial<DshHostApiDeps> = {}): DshHostApiDeps {
  return {
    catalog: async () => ({
      items: [
        { id: 'dsh-tool-fs', name: '文件系统工具', description: '读写文件', npm: '@deepseek-ai/dsh-tool-fs' },
        { id: 'dsh-skin-550c', name: '550C 皮肤', npm: 'dsh-skin-550c' }
      ]
    }),
    installed: () => [{ id: 'dsh-tool-fs', name: 'dsh-tool-fs', enabled: true }],
    ...overrides
  }
}

async function call(path: string, source: DshHostApiDeps = deps()): Promise<Response> {
  for (const handler of createDshHostHandlers(source)) {
    const response = await handler({ url: new URL(`http://localhost${path}`) })
    if (response) return response
  }
  throw new Error(`没有 handler 认领 ${path}`)
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

test('目录里有的套件：200，身份字段与目录一致', async () => {
  const response = await call('/api/agent-plugins/suite?sourceId=dsh-market&suiteId=dsh-tool-fs')
  assert.equal(response.status, 200)
  const body = await jsonOf(response)
  assert.equal(body.sourceId, 'dsh-market')
  assert.equal(body.suiteId, 'dsh-tool-fs')
  assert.equal(body.name, '文件系统工具')
  assert.equal(body.description, '读写文件')
})

test('装没装看已装清单：装了的是 installed+enabled，没装的是 not installed', async () => {
  const installed = await jsonOf(await call('/api/agent-plugins/suite?suiteId=dsh-tool-fs'))
  assert.equal(installed.installed, true)
  assert.equal(installed.enabled, true)

  const missing = await jsonOf(await call('/api/agent-plugins/suite?suiteId=dsh-skin-550c'))
  assert.equal(missing.installed, false)
  assert.equal(missing.enabled, false)
})

test('版本与落地路径：`version` 必须是 null，缺字段面板会画出「vundefined」', async () => {
  const body = await jsonOf(await call('/api/agent-plugins/suite?suiteId=dsh-tool-fs'))
  // 190行附近的客户端判据是 `detail.version === null ? null : Tag('v' + detail.version)`：
  // 只有 null 才不渲染。目录里没有版本号，就不许编一个，也不许漏字段。
  assert.equal(body.version, null)
  assert.equal(typeof body.root, 'string')
})

test('内容块是空集合而不是 null：面板直接 .map/.length，给 null 就崩', async () => {
  const body = await jsonOf(await call('/api/agent-plugins/suite?suiteId=dsh-tool-fs'))
  // 数组：面板用 .length / .map
  for (const key of ['skills', 'commands', 'agents', 'mcpServers', 'mcpErrors', 'errors']) {
    assert.ok(Array.isArray(body[key]), `${key} 必须是数组`)
    assert.equal((body[key] as unknown[]).length, 0, `${key} 不许编条目`)
  }
  // 对象：hooks 读 .count/.entries，lsp 读 .servers/.raw
  assert.deepEqual(body.hooks, { count: 0, entries: [] })
  assert.deepEqual(body.lsp, { servers: [], raw: [] })
  assert.deepEqual(body.mcpOverrides, {})
})

test('三种失败分开说：缺 suiteId=400 / 目录没有=404 / 目录拉不到=502', async () => {
  assert.equal((await call('/api/agent-plugins/suite')).status, 400)
  assert.equal((await call('/api/agent-plugins/suite?suiteId=  ')).status, 400)
  assert.equal((await call('/api/agent-plugins/suite?suiteId=nope')).status, 404)

  const broken = deps({
    catalog: async () => {
      throw new Error('网络断了')
    }
  })
  const response = await call('/api/agent-plugins/suite?suiteId=dsh-tool-fs', broken)
  assert.equal(response.status, 502)
  assert.match(String((await jsonOf(response)).error), /网络断了/)
})

test('overview 与 suite 用同一份已装口径（同一条目录数据，不许一边说装了一边说没装）', async () => {
  const overview = await jsonOf(await call('/api/agent-plugins/overview'))
  const suites = overview.suites as Array<{ suiteId: string; installed: boolean }>
  const detail = await jsonOf(await call('/api/agent-plugins/suite?suiteId=dsh-tool-fs'))
  const card = suites.find((entry) => entry.suiteId === 'dsh-tool-fs')
  assert.ok(card, 'overview 里应该有这个套件')
  assert.equal(card.installed, detail.installed)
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

  console.log(`dsh-host-api: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
