#!/usr/bin/env node
/**
 * 官网统计报表（S-182）—— 拉取服务器上的聚合结果并打印。
 *
 * 数据由服务器 cron（`/usr/local/bin/wishfulclaw-stats.sh`）每 5 分钟聚合 nginx 日志写入
 * `/data/stats/`：`baseline.json`（冻结的历史累计）+ `summary.json`（对外累计 = baseline +
 * 最近 3 天；3 天明细内嵌在 `summary.recent`）。**聚合在服务器上做**（日志只在服务器），
 * 本地只负责取回来给人看。
 *
 * 配置与 `scripts/deploy.mjs` 同源（同主机、同密钥）：统一读 `.wishful-claw/deploy.config.json`，
 * 该目录被 `.gitignore` 的 `.wishful-*` 通配挡住，永不入库。
 * 本文件因此可以入库 —— 它自己不含任何服务器信息。
 *
 * 用法：
 *   node scripts/site-stats.mjs               # 累计 + 最近 7 天
 *   node scripts/site-stats.mjs --days 30     # 累计 + 最近 30 天
 *   node scripts/site-stats.mjs --json        # 原样打印 summary.json（喂别的工具用）
 */
import { spawn } from 'node:child_process'
import { loadConfig } from './deploy/config.mjs'

// 统计目录跟在私有配置里。缺省 `/data/stats` 不写在这里 —— 它属于远端路径，
// 属于「运行环境长什么样」，与 deploy 是同一份配置范畴。
const CFG = (() => {
  const c = loadConfig()
  return {
    sshHost: c.sshHost,
    sshUser: c.sshUser,
    sshKey: c.sshKey,
    statsDir: c.statsDir
  }
})()

if (!CFG.statsDir || /^填写/.test(String(CFG.statsDir))) {
  const why = CFG.statsDir ? '还是模板占位值' : '缺 statsDir'
  console.error(
    `\n[stats] 配置${why}（服务器上统计结果的目录，例：/data/stats）。\n` +
      '  文件：.wishful-claw/deploy.config.json\n'
  )
  process.exit(1)
}

const SSH_OPTS = ['-i', CFG.sshKey, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new']

/** 在服务器上跑一段 shell（脚本走 stdin，绕开 Windows 命令行转义） */
function ssh(script) {
  return new Promise((res, rej) => {
    const child = spawn('ssh', [...SSH_OPTS, `${CFG.sshUser}@${CFG.sshHost}`, 'bash -s'])
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => rej(new Error(`ssh 启动失败: ${e.message}`)))
    child.on('close', (code) =>
      code === 0 ? res(out) : rej(new Error(`远端脚本失败(退出码 ${code})${err ? `\n${err.trim()}` : ''}`))
    )
    child.stdin.write(script)
    child.stdin.end()
  })
}

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const daysAt = args.indexOf('--days')
const days = daysAt === -1 ? 7 : Math.max(1, Number(args[daysAt + 1]) || 7)

const num = (value) => (Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN') : '—')

const summaryScript = `
set -euo pipefail
if [ -f '${CFG.statsDir}/summary.json' ]; then
  cat '${CFG.statsDir}/summary.json'
else
  echo '{}'
fi
`

const summaryRaw = await ssh(summaryScript)
if (asJson) {
  process.stdout.write(summaryRaw)
  process.exit(0)
}

let summary
try {
  summary = JSON.parse(summaryRaw)
} catch {
  console.error('✗ summary.json 不是合法 JSON —— 先确认服务器上脚本跑过：sudo /usr/local/bin/wishfulclaw-stats.sh')
  process.exit(1)
}

if (!summary || Object.keys(summary).length === 0) {
  console.log('服务器上还没有统计结果（/data/stats/summary.json 不存在）。')
  console.log('先部署服务器侧并手工跑一次：sudo /usr/local/bin/wishfulclaw-stats.sh')
  process.exit(0)
}

const sources = summary.sources ?? {}
// 累计下载含 100 的历史补偿基线（已注入 baseline.json，见 docs/archive/main-repo/release-workflow.md §4.2.2），
// 报表里标出来，免得「累计 108」与分源明细之和（8）对不上账时让人以为是 bug。
const seeded = Number(summary.seeded_downloads) || 0
console.log('▶ 官网统计（/data/stats/summary.json）')
console.log(`  累计下载   ${num(summary.downloads_total)} 次${seeded ? `（含历史补偿基线 ${num(seeded)}）` : ''}`)
console.log(`  累计访问   ${num(summary.visits_total)} 次`)
console.log(
  `  分源明细   web_click ${num(sources.web_click)} · web_download_local ${num(sources.web_download_local)} · app_update ${num(sources.app_update)}`
)
console.log(
  `  统计天数   ${num(summary.days)} 天（baseline 覆盖至 ${summary.as_of_baseline ?? '—'}；生成于 ${summary.generated_at ?? '—'}）`
)

// 最近 KEEP_DAYS 天的明细内嵌在 summary.recent 里（服务器侧不再存日文件）
const daily = (Array.isArray(summary.recent) ? summary.recent : []).slice(-days)

if (daily.length > 0) {
  console.log(`\n  最近 ${daily.length} 天`)
  for (const day of daily) {
    console.log(
      `  ${day.date}   下载 ${num(day.downloads)}   访问 ${num(day.visits)}` +
        (day.filtered_bots ? `   （已过滤 ${num(day.filtered_bots)} 条机器人）` : '')
    )
  }
} else {
  console.log('\n  暂无逐日明细。')
}
