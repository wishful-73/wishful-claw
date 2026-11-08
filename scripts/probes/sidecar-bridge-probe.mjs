/**
 * T-150 步骤 1：sidecar 转发桥端到端验收。
 *
 * 走 CDP 打渲染层，逐条验：
 *
 *   1. `sidecar:status`  **不**触发启动（懒启动的第一条硬约束）
 *   2. `sidecar:ping`    壳 → sidecar → 壳（纯侧向）
 *   3. 同一条 ping 里的 `workerEcho`：sidecar → 壳 → worker → 壳 → sidecar
 *                        （这是转发桥的全部价值所在，也是唯一能证明
 *                         「sidecar 能拿到 worker 数据」的证据）
 *   4. 杀掉 sidecar 进程 ⇒ `status` 立刻变 `running:false`，**不会**自己重启
 *                        （崩溃后靠下一次调用懒重启，不是后台轮询）
 *   5. 再打一次 ping ⇒ 新 pid，且 `workerEcho` 仍然打到同一个 worker
 *                        （证明重启换的是 sidecar，worker 连接没被带走）
 *
 * 为什么第 5 步要单独验：`LocalIpcWorkerServer.cs:62` 只允许一个连接、
 * `:89` 客户端一断 worker 就退。sidecar 若自己连 worker，重启必然把 worker 带崩。
 * 这条通过就证明「sidecar 不直连」这个设计决策确实落地了。
 *
 * 用法：
 *   node scripts/probes/sidecar-bridge-probe.mjs [port]
 *
 * 默认 port 9334（本仓 dev 壳）。**不会**碰主仓 9333 —— 那上面跑的是正式版。
 */

import { execFileSync } from 'node:child_process'

const PORT = Number(process.argv[2] ?? 9334)
const TIMEOUT_MS = 45_000

let failures = 0

function check(name, ok, detail) {
  const mark = ok ? 'PASS' : 'FAIL'
  if (!ok) failures++
  console.log(`${mark}  ${name}${detail ? `  ${detail}` : ''}`)
}

/** 连上 CDP，执行一段 JS（自动包 async IIFE），返回解析后的值。 */
async function evaluate(page, source) {
  const ws = new WebSocket(page.webSocketDebuggerUrl)

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {}
      reject(new Error('CDP 求值超时'))
    }, TIMEOUT_MS)

    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: {
            expression: `(async () => { ${source} })()`,
            returnByValue: true,
            awaitPromise: true
          }
        })
      )
    })

    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== 1) return

      clearTimeout(timer)
      try {
        ws.close()
      } catch {}

      const result = message.result
      if (result?.exceptionDetails) {
        reject(new Error(JSON.stringify(result.exceptionDetails)))
        return
      }
      const value = result?.result?.value
      try {
        resolve(JSON.parse(value))
      } catch {
        reject(new Error(`返回值不是 JSON: ${value}`))
      }
    })
  })
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
  const page = targets.find((t) => t.type === 'page')
  if (!page) {
    console.error(`CDP :${PORT} 上没找到 page 目标`)
    process.exit(3)
  }
  console.log(`CDP :${PORT} → ${page.url}\n`)

  // ── 1. 只读状态不触发启动 ──
  const before = await evaluate(page, `return JSON.stringify(await window.api.invoke('sidecar:status'))`)
  check('sidecar/status 可读', typeof before === 'object', JSON.stringify(before))
  check(
    'diagnostics 之前不常驻 sidecar（懒启动）',
    before.running === false && before.pid === 0,
    `running=${before.running} pid=${before.pid}`
  )
  check('已解析到 sidecar 入口', Boolean(before.entry), before.entry ?? '(无)')

  // ── 2/3. 全链 ping ──
  const ping = await evaluate(page, `return JSON.stringify(await window.api.invoke('sidecar:ping'))`)
  check('sidecar:ping 整体成功', ping.ok === true, JSON.stringify(ping.error ?? ''))
  check('壳 → sidecar 通', ping.ping?.Ok?.ok === true, `sidecar pid=${ping.pid}`)

  const echo = ping.workerEcho?.Ok
  check('sidecar → 壳 → worker 通', echo?.ok === true, `forwarded=${echo?.forwarded}`)
  const workerPid = echo?.result?.pid
  check('worker 真的应答了（拿到 pid）', typeof workerPid === 'number' && workerPid > 0, `worker pid=${workerPid}`)

  // ── 4. 杀掉 sidecar ⇒ 状态归零，不自动重启 ──
  const sidecarPid = ping.pid
  try {
    execFileSync('taskkill', ['/PID', String(sidecarPid), '/F'], { stdio: 'ignore' })
  } catch (error) {
    console.log(`WARN  杀 sidecar 失败：${error.message}`)
  }

  await new Promise((resolve) => setTimeout(resolve, 2000))

  const afterKill = await evaluate(page, `return JSON.stringify(await window.api.invoke('sidecar:status'))`)
  check(
    '杀掉后状态变 running=false',
    afterKill.running === false,
    `pid=${afterKill.pid}`
  )

  // ── 5. 再打 ping ⇒ 懒重启，worker 不被带走 ──
  const revived = await evaluate(page, `return JSON.stringify(await window.api.invoke('sidecar:ping'))`)
  check('崩溃后自动拉起', revived.ok === true && revived.pid !== sidecarPid, `旧=${sidecarPid} 新=${revived.pid}`)
  check(
    '重启后 worker 连接仍在（未连带 worker）',
    revived.workerEcho?.Ok?.result?.pid === workerPid,
    `worker pid=${revived.workerEcho?.Ok?.result?.pid}（应与上文 ${workerPid} 一致）`
  )

  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} 项失败`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('探针异常：', error.message)
  process.exit(4)
})
