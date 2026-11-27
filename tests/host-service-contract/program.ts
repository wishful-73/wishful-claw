/*
 * T-491 刀 4：宿主服务契约自检。
 *
 * ## 治什么
 *
 * 之前每个「插件装了不能用」的坑都是同一个形状：插件 `inject` 某个服务，宿主没有 ——
 * cordis 不报错，只让 fiber 停在 pending，外观和「这插件本来就没功能」一模一样。
 * 然后我们撞一个补一个（webServer 的 `tapIndex` 撞了五个迭代六次）。
 *
 * 这里把账钉死，三类偏差各自可红：
 *
 *   1. 宿主声称提供的服务，必须属于三本账之一（不许有黑户）；
 *   2. 「挂官方包」那本里的名字，必须在官方实测快照里（防止我们记错 / 官方改名后仍以为挂着）；
 *   3. 「手写镜像」那本里的名字，也必须真的在官方快照里（否则它其实是我们自造，账记错了）；
 *   4. 「只有宿主有」那本里的名字，必须**不**在官方快照里 —— 官方有了还自己写，就是违反铁律。
 *
 * 快照没覆盖到的官方服务（112 个里的大部分）是「我们不提供」，不在断言范围：
 * 那些属于壳自己的 agent 内核，插件 inject 会停在 pending，这是已知且可接受的边界。
 */

import assert from 'node:assert/strict'

import { HOST_PROVIDED_SERVICES } from '../../src/host/extensions/extension-service-stubs'
import {
  HOST_MIRRORED_OFFICIAL_SERVICES,
  HOST_ONLY_SERVICES,
  OFFICIAL_IMPLEMENTED_SERVICES,
  VENDOR_SERVICES_SNAPSHOT
} from '../../src/host/extensions/vendor-service-catalog'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

const snapshot = new Set(VENDOR_SERVICES_SNAPSHOT)
const mirrored = HOST_MIRRORED_OFFICIAL_SERVICES.map((s) => s.name)
const hostOnly = HOST_ONLY_SERVICES.map((s) => s.name)

test('快照本身干净：无重复、已排序、没有空名', () => {
  assert.equal(snapshot.size, VENDOR_SERVICES_SNAPSHOT.length, '快照里有重复服务名')
  const sorted = [...VENDOR_SERVICES_SNAPSHOT].sort()
  assert.deepEqual([...VENDOR_SERVICES_SNAPSHOT], sorted, '快照没排序，diff 会很难读')
  for (const name of VENDOR_SERVICES_SNAPSHOT) {
    assert.ok(/^[A-Za-z][A-Za-z0-9]*$/.test(name), `不是合法的服务名：${JSON.stringify(name)}`)
  }
})

test('宿主提供的服务不许有黑户：每条都得在三本账里', () => {
  const accounted = new Set([...OFFICIAL_IMPLEMENTED_SERVICES, ...mirrored, ...hostOnly])
  for (const name of HOST_PROVIDED_SERVICES) {
    assert.ok(accounted.has(name), `HOST_PROVIDED_SERVICES 里的 ${name} 没进三本账`)
  }
})

test('三本账也不许多报：账上有、实际不提供的名字同样是假账', () => {
  const provided = new Set([...HOST_PROVIDED_SERVICES, ...OFFICIAL_IMPLEMENTED_SERVICES])
  for (const name of [...mirrored, ...hostOnly]) {
    assert.ok(provided.has(name), `账上记了 ${name}，但宿主实际没提供`)
  }
})

test('「挂官方包」的服务，官方快照里必须真的有', () => {
  for (const name of OFFICIAL_IMPLEMENTED_SERVICES) {
    assert.ok(snapshot.has(name), `声称挂官方包，但官方快照里没有 ${name}`)
  }
})

test('「手写镜像」的服务，官方快照里也必须有 —— 否则它不是镜像，是自造', () => {
  for (const name of mirrored) {
    assert.ok(snapshot.has(name), `记成「官方有、我们手写」，但官方快照里没有 ${name}`)
  }
})

test('「只有宿主有」的服务，官方快照里必须没有 —— 官方有了还自己写就违反铁律', () => {
  for (const name of hostOnly) {
    assert.equal(snapshot.has(name), false, `官方已经有了 ${name}，应该换成挂官方包，而不是自己写`)
  }
})

test('每条已登记偏差都写了理由与官方出处（审计看的就是这两列）', () => {
  for (const entry of HOST_MIRRORED_OFFICIAL_SERVICES) {
    assert.ok(entry.official.trim().length > 0, `${entry.name} 没写官方出处`)
    assert.ok(entry.note.trim().length >= 12, `${entry.name} 的理由太短，等于没写`)
  }
  for (const entry of HOST_ONLY_SERVICES) {
    assert.ok(entry.reason.trim().length >= 12, `${entry.name} 没写为什么得由宿主补`)
  }
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log(`host-service-contract: ${tests.length - failed}/${tests.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
