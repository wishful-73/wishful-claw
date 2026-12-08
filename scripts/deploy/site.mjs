// `site` 动作：发布官网静态站（需要 siteDir / siteReleasesDir 两项配置）。
//
// 关键约束：官网静态发布是**整体替换站点目录** —— 先把线上目录 mv 走，再 mv 新的进来。
// 因此下载目录（downloadsDir）与统计目录必须放在站点目录**之外**，否则一发官网就被清空。
// 这也是 installer 与 site 分开的原因：日常发版只跑 installer，根本不碰站点。
//
// 站点前端是运行时读 `./downloads/latest.yml`（S-175），所以换安装包不需要重建站点。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT } from './config.mjs'
import { ok, warn, step, log, die, capture, human, ssh, upload, fileSize } from './lib.mjs'

const WEBSITE_DIR = join(PROJECT_ROOT, 'site', 'website')
const DIST_DIR = join(WEBSITE_DIR, 'dist')

/** 构建站点。产物落 site/website/dist。 */
function buildSite() {
  step('构建官网静态站')
  if (!existsSync(join(WEBSITE_DIR, 'package.json'))) {
    die(`找不到 ${WEBSITE_DIR}/package.json —— site/ 是否完整？`)
  }
  capture('npm', ['run', 'build'], { cwd: WEBSITE_DIR })
  if (!existsSync(DIST_DIR)) die(`构建完仍没有 ${DIST_DIR}`)
  ok('构建完成')
}

/** 把 dist 打成 tar 传上去，再在服务器侧解到暂存区。比逐个 scp 快得多。 */
async function uploadDist(cfg, staging) {
  step('打包并上传')
  const tar = join(PROJECT_ROOT, 'release', 'site-dist.tar.gz')
  capture('tar', ['-czf', tar, '-C', DIST_DIR, '.'])
  const size = await fileSize(tar)
  log(`    site-dist.tar.gz  ${human(size)}`)
  await upload(cfg, tar, `${staging}/site-dist.tar.gz`)
  ok('上传完成')
  return tar
}

/** 远端原子替换：解到新目录 → mv 旧的走 → mv 新的进来。 */
async function swapSite(cfg, staging) {
  step('服务器侧原子替换')
  const { siteDir, siteReleasesDir } = cfg
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const fresh = `${siteReleasesDir}/${stamp}`

  const r = await ssh(
    cfg,
    [
      'set -e',
      `mkdir -p "${fresh}"`,
      `tar -xzf "${staging}/site-dist.tar.gz" -C "${fresh}"`,
      // 旧目录移进 releases 区留档，不是直接删 —— 回滚只要再 mv 回来。
      `if [ -d "${siteDir}" ]; then mv "${siteDir}" "${siteReleasesDir}/prev-${stamp}"; fi`,
      `mv "${fresh}" "${siteDir}"`,
      `rm -f "${staging}/site-dist.tar.gz"`,
      `echo "OK"`,
      `ls -1 "${siteDir}" | head -20`
    ].join('\n'),
    { allowFail: true }
  )
  if (r.code !== 0) {
    die(`站点替换失败（退出码 ${r.code}）\n${(r.stderr || r.stdout).trim()}`)
  }
  for (const line of r.stdout.split('\n')) {
    if (line.trim() && line.trim() !== 'OK') log(`    ${line.trimEnd()}`)
  }
  ok(`站点已切换，旧版留在 ${siteReleasesDir}/prev-${stamp}`)
}

/** 抽查五条路径。任何一条不通，就等于站点对访客是坏的。 */
async function verifyLive(cfg) {
  step('抽查线上路径')
  const base = (cfg.siteUrl || '').replace(/\/+$/, '')
  if (!base) {
    warn('没配 siteUrl，跳过线上抽查')
    return
  }
  const paths = ['/', '/download.html', '/guide.html', '/downloads/latest.yml']
  let bad = 0
  for (const p of paths) {
    const url = `${base}${p}`
    const code = capture('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-m', '20', url])
    const good = code === '200'
    log(`    ${good ? '✓' : '✗'} ${String(code).padEnd(3)} ${url}`)
    if (!good) bad += 1
  }
  if (bad > 0) die(`${bad} 条路径不可达 —— 站点可能已坏，先查 nginx`)
  ok(`${paths.length} 条路径全部 200`)
}

export async function deploySite(cfg, { dry = false, noApi = false } = {}) {
  if (!cfg.siteDir || !cfg.siteReleasesDir) {
    die(
      '配置里缺 siteDir / siteReleasesDir，无法发布站点。\n' +
        '  只发安装包用 `installer`，不需要这两项。'
    )
  }

  buildSite()

  if (dry) {
    warn('--dry：构建完成，不连服务器')
    return { deployed: false }
  }

  const staging = `/tmp/wishfulclaw-site-${Date.now()}`
  await ssh(cfg, `mkdir -p "${staging}"`)
  await uploadDist(cfg, staging)
  await swapSite(cfg, staging)

  if (!noApi) {
    // 反馈服务的代码同步与重启不在这里做 —— 见 site/feedback/deploy/install.md。
    // 早先的实现会把服务端代码一起推，但那段配置（管理口令、systemd 路径）同样敏感，
    // 现已移到私有配置；没配就明确跳过，不假装做过。
    if (cfg.feedback?.remoteAppDir && cfg.feedback?.serviceName) {
      warn('反馈服务同步未实现，跳过（需要时按 site/feedback/deploy/install.md 手工做）')
    } else {
      warn('配置里没有反馈服务参数，跳过服务端同步')
    }
  }

  await verifyLive(cfg)
  return { deployed: true }
}
