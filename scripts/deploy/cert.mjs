// `cert` 动作：查证书到期时间。
//
// 单独一动作的理由：证书到期不挡发版，但到期那天整站 TLS 挂掉、客户端更新链一起断。
// 发版时顺手看一眼，比事后排查「为什么客户端连不上」省事得多。
import { step, log, ok, warn, die, capture, ssh } from './lib.mjs'

/** 从 openssl 输出里取到期时间与剩余天数。 */
function parseExpiry(text) {
  const line = text
    .split('\n')
    .find((l) => /notAfter=/i.test(l))
  if (!line) return null
  const raw = line.split('notAfter=')[1].trim()
  const when = new Date(raw)
  if (Number.isNaN(when.getTime())) return null
  const days = Math.floor((when.getTime() - Date.now()) / 86400000)
  return { when, days }
}

export async function certStatus(cfg) {
  step('证书状态')
  const host = (() => {
    try {
      return new URL(cfg.siteUrl || cfg.publicBaseUrl).hostname
    } catch {
      return null
    }
  })()
  if (!host) die('配置里没有可解析的 siteUrl / publicBaseUrl，拿不到主机名')

  // 优先在服务器本地看 —— 不经公网，能区分「证书坏了」与「网络不通」。
  const r = await ssh(
    cfg,
    `echo | openssl s_client -servername ${host} -connect ${host}:443 2>/dev/null | openssl x509 -noout -dates 2>/dev/null || true`,
    { allowFail: true }
  )
  const local = parseExpiry(r.stdout)
  if (local) return report(cfg, host, local)

  // 服务器上没有 openssl，退回本地 curl 探测。
  warn('服务器上取不到证书信息，改用本地探测')
  const probe = capture('curl', [
    '-sI', '-m', '20', '--insecure',
    cfg.siteUrl || cfg.publicBaseUrl
  ])
  if (!/^HTTP\//m.test(probe)) die('连不上站点，无法判断证书状态')
  ok('站点可达（但拿不到到期时间，需在服务器上装 openssl 才能查）')
  return { host, unknown: true }
}

function report(cfg, host, { when, days }) {
  const date = when.toISOString().slice(0, 10)
  log(`    ${host}`)
  log(`    到期 ${date}（还剩 ${days} 天）`)
  if (days < 0) die(`证书已过期 ${Math.abs(days)} 天 —— 站点 TLS 已挂`)
  if (days < 7) warn(`不足 7 天，赶紧续`)
  else if (days < 21) warn(`不足 21 天，记得续`)
  else ok('证书正常')
  return { host, expires: date, days }
}
