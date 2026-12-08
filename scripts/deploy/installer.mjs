// `installer` 动作：把四条发布资产送上官网下载目录，并清掉旧版本。
//
// 这里是「客户端能不能收到更新」的唯一开关 —— 下载目录就是壳查 latest.yml 的地方。
// 四件必须同目录、成套覆盖。少任何一个，更新或下载都会 404。
//
// 与 1.x 时代的差异（2.0 起，别照着老代码改回来）：
//   ① 包名不拼死。1.x 拼 `wishful-claw-1.0.{N}-setup.exe`；2.0 是
//      `WishfulClaw-2.0.{N}-x64-setup.exe`（大小写、连字符、架构段都变了）。
//      改成「取 release/ 里唯一那个 *-setup.exe」，改名不用回来动脚本。
//   ② 块表必填。缺了不报错，但差分永远不生效 —— 静默降级比报错更费人。
//   ③ 清旧件按「当前版各留一份」，不再沿用 1.x 的「攒最近 5 版块表」：
//      2.0 客户端只请求目标版本的块表，历史块表没有任何人会读。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { PROJECT_ROOT } from './config.mjs'
import { ok, warn, step, log, die, human, ssh, upload, localSha512, remoteSha512, fileSize } from './lib.mjs'

const RELEASE_DIR = join(PROJECT_ROOT, 'release')

/** 读 latest.yml —— 按行解析，不引 YAML 库（全仓唯一的清单真源由 build-tauri 生成）。 */
export function readLatestYml() {
  const path = join(RELEASE_DIR, 'latest.yml')
  if (!existsSync(path)) die(`找不到 ${path} —— 先 npm run build:tauri:bundle`)
  const text = readFileSync(path, 'utf8')
  const version = /^version:\s*(.+)$/m.exec(text)?.[1]?.trim()
  const fileUrl = /^\s+-\s+url:\s*(.+)$/m.exec(text)?.[1]?.trim()
  const sha512 = /^sha512:\s*(.+)$/m.exec(text)?.[1]?.trim()
  const size = Number(/^\s+size:\s*(\d+)$/m.exec(text)?.[1])
  const notes = /^releaseNotesFile:\s*(.+)$/m.exec(text)?.[1]?.trim()
  if (!version) die(`${path} 里没有 version 字段`)
  if (!fileUrl) die(`${path} 里没有 files[0].url`)
  return { version, fileUrl, sha512, size, notesFile: notes }
}

/** release/ 里唯一的那个安装包。多于一个说明上一版没清，直接拦下。 */
export function findInstaller() {
  const found = readdirSync(RELEASE_DIR).filter((f) => f.endsWith('-setup.exe'))
  if (found.length === 0) {
    die(`release/ 里没有 *-setup.exe —— 先 npm run build:tauri:bundle`)
  }
  if (found.length > 1) {
    die(
      `release/ 里有 ${found.length} 个安装包，无法判断该发哪个：\n` +
        found.map((f) => `    ${f}`).join('\n') +
        `\n  按契约 release/ 只留当前版（见 release-workflow 第七节）。`
    )
  }
  return found[0]
}

/** 应用内更新弹窗的正文。可缺 —— 缺了不挡更新，只是弹窗里少一段说明。 */
export function findReleaseNotes(notesFile) {
  if (!notesFile) return null
  const path = join(RELEASE_DIR, notesFile)
  if (!existsSync(path)) {
    warn(`清单指向的更新说明不存在：${notesFile}（弹窗里会少一段，不挡更新）`)
    return null
  }
  return path
}

/** 收齐要上传的件，并逐件核对与清单声明一致。 */
export async function collectArtifacts(cfg) {
  const latest = readLatestYml()
  const installerName = findInstaller()

  // 清单声明的文件名必须就是磁盘上那个 —— 对不上就是拿旧清单配新包，传上去必 404。
  if (installerName !== latest.fileUrl) {
    die(
      `清单里的文件名与磁盘上的安装包对不上：\n` +
        `    清单：${latest.fileUrl}\n` +
        `    磁盘：${installerName}\n` +
        `  latest.yml 是 build:tauri:bundle 生成的，两侧不该分叉；重跑一次出包。`
    )
  }

  const installer = join(RELEASE_DIR, installerName)
  const blockmap = `${installer}.blockmap`
  if (!existsSync(blockmap)) {
    die(
      `缺少块表：${basename(blockmap)}\n` +
        `  2.0 出包必定产它。缺了不报错，但差分永远不生效 —— 所以这里当必填拦下。`
    )
  }

  const notesPath = findReleaseNotes(latest.notesFile)

  const manifest = join(RELEASE_DIR, 'latest.yml')

  // 传之前先自证：清单里的 sha512 / size 必须与磁盘一致。
  // 这一步能抓到「清单是旧的、包是新的」这类最难查的错。
  const actualSha = await localSha512(installer)
  const actualSize = await fileSize(installer)
  if (latest.sha512 && actualSha !== latest.sha512) {
    die(
      `安装包 sha512 与清单不符：\n` +
        `    清单：${latest.sha512}\n` +
        `    磁盘：${actualSha}\n` +
        `  客户端会校验失败。重跑出包。`
    )
  }
  if (latest.size && actualSize !== latest.size) {
    die(`安装包大小与清单不符：清单 ${latest.size} / 磁盘 ${actualSize}`)
  }

  const items = [
    { local: installer, name: installerName, kind: '安装包' },
    { local: blockmap, name: basename(blockmap), kind: '块表' }
  ]
  if (notesPath) items.push({ local: notesPath, name: basename(notesPath), kind: '更新说明' })
  // 清单排最后：它一到位，客户端立刻就会开始按里面的地址拉包。
  items.push({ local: manifest, name: 'latest.yml', kind: '清单' })

  return { latest, items, installerName, blockmapName: basename(blockmap) }
}

/** 主流程：上传 → 远端校验 → 归位 → 清旧件 → 抽查。 */
export async function deployInstaller(cfg, { dry = false } = {}) {
  const { latest, items, installerName, blockmapName } = await collectArtifacts(cfg)
  const remote = cfg.downloadsDir.replace(/\/+$/, '')
  // 要保留的那份更新说明文件名（可能没有，那就全删）。
  const noteName = items.find((i) => i.kind === '更新说明')?.name ?? ''

  step(`发布 ${latest.version} → ${remote}`)
  for (const it of items) {
    const size = await fileSize(it.local)
    log(`    ${it.kind.padEnd(4)} ${it.name}  ${human(size)}`)
  }

  if (dry) {
    warn('--dry：只做本地校验，不连服务器')
    return { version: latest.version, uploaded: 0 }
  }

  // 1) 传到临时区，不直接写目标目录 —— 半途失败不会留下残缺的下载目录。
  const staging = `/tmp/wishfulclaw-deploy-${Date.now()}`
  await ssh(cfg, `mkdir -p "${staging}"`)
  ok(`暂存区就绪 ${staging}`)

  // 2) 逐件上传并核 sha512。串行：发布链上宁可慢，不要四个一起炸了看不出是哪个。
  for (const it of items) {
    await upload(cfg, it.local, `${staging}/${it.name}`)
    const local = await localSha512(it.local)
    const remoteSha = await remoteSha512(cfg, `${staging}/${it.name}`)
    if (local !== remoteSha) {
      die(`上传后校验失败：${it.name}\n    本地：${local}\n    远端：${remoteSha}`)
    }
    ok(`上传并校验 ${it.name}`)
  }

  // 3) 归位。顺序：说明与包先到、清单最后 —— 清单先到会让客户端读到指向尚未就位的 URL。
  //    `sudo` 是必需的：下载目录通常属 root（/data 下 755），登录用户写不进去。
  //    实测教训：漏了 sudo 会在备份那一步以「Permission denied」中断，且是传到一半才炸。
  const SUDO = cfg.sudo ? 'sudo -n ' : ''
  await ssh(
    cfg,
    [
      'set -e',
      `${SUDO}mkdir -p "${remote}"`,
      // 备份旧清单，出事能回滚
      `if [ -f "${remote}/latest.yml" ]; then ${SUDO}cp -f "${remote}/latest.yml" "${remote}/latest.yml.bak-$(date +%Y%m%d%H%M%S)"; fi`,
      // 源侧必须写全路径：这里不做 `cd`，相对路径会落在登录目录，`[ -f ]` 一律为假，
      // 于是每一件都被静默 `continue` 跳过，只剩 latest.yml 到位 —— 2026-12-08 实测
      // 发 2.0.18 就这么把线上弄成了「清单指向 404」。
      `for f in ${items.filter((i) => i.name !== 'latest.yml').map((i) => `"${i.name}"`).join(' ')}; do`,
      `  if [ ! -f "${staging}/$f" ]; then echo "缺件：$f" >&2; exit 1; fi`,
      `  ${SUDO}mv -f "${staging}/$f" "${remote}/$f"`,
      'done',
      `${SUDO}mv -f "${staging}/latest.yml" "${remote}/latest.yml"`,
      `rmdir "${staging}" 2>/dev/null || rm -rf "${staging}"`
    ].join('\n')
  )
  ok('归位完成（清单最后到位）')

  // 4) 清旧件：安装包与块表各留当前版，多出来的都删。
  //    保留份数来自配置，默认 1 —— 2.0 客户端不读历史块表。
  const keepExe = Math.max(1, cfg.retain.keepInstallerVersions)
  const keepBm = Math.max(1, cfg.retain.keepBlockmapVersions)
  const cleanup = await ssh(
    cfg,
    [
      'set -e',
      `cd "${remote}"`,
      `echo "  --- 清理前的安装包 ---"; ls -1t *.exe 2>/dev/null || true`,
      `for f in $(${SUDO}ls -1t *-setup.exe 2>/dev/null | tail -n +${keepExe + 1}); do echo "  删除旧包 $f"; ${SUDO}rm -f "$f"; done`,
      `for f in $(${SUDO}ls -1t *-setup.exe.blockmap 2>/dev/null | tail -n +${keepBm + 1}); do echo "  删除旧块表 $f"; ${SUDO}rm -f "$f"; done`,
      // 更新说明同样只留当前版：旧版说明挂在下载目录里只会让人从目录猜版本，
      // 而需要旧版的人应该去 GitHub Release（存档面）。
      `keep_notes="${noteName || ''}"`,
      `for f in $(ls -1t release-notes-*.md 2>/dev/null); do`,
      '  [ "$f" = "$keep_notes" ] && continue',
      `  echo "  删除旧说明 $f"; ${SUDO}rm -f "$f"`,
      'done',
      // 清单备份串：只留最近一份，否则每发一版就多一个 bak 文件。
      `for f in $(ls -1t latest.yml.bak-* 2>/dev/null | tail -n +2); do echo "  删除旧备份 $f"; ${SUDO}rm -f "$f"; done`,
      'echo "  --- 清理后 ---"; ls -1'
    ].join('\n')
  )
  for (const line of cleanup.stdout.split('\n')) {
    if (line.trim()) log(line.trimEnd())
  }

  // 5) 抽查：清单可读、包可达、块表可达、清单版本是刚发的那个。
  const check = await ssh(
    cfg,
    [
      `cd "${remote}"`,
      'echo "VERSION=$(grep -m1 \'^version:\' latest.yml | cut -d\' \' -f2)"',
      'echo "FILES=$(ls -1 | wc -l)"',
      `echo "SIZE=$(stat -c%s '${installerName}' 2>/dev/null || echo 0)"`,
      `echo "BMAP=$( [ -f '${blockmapName}' ] && echo yes || echo no )"`
    ].join('\n')
  )
  const parsed = Object.fromEntries(
    check.stdout
      .split('\n')
      .map((l) => l.match(/^([A-Z]+)=(.*)$/))
      .filter(Boolean)
      .map((m) => [m[1], m[2].trim()])
  )
  if (parsed.VERSION !== latest.version) {
    die(`远端清单版本是 ${parsed.VERSION}，不是刚发的 ${latest.version}`)
  }
  if (parsed.BMAP !== 'yes') die(`块表没到位：${blockmapName}`)
  ok(`远端清单版本 ${parsed.VERSION}，安装包 ${human(parsed.SIZE)}，块表在场`)

  return { version: latest.version, uploaded: items.length }
}
