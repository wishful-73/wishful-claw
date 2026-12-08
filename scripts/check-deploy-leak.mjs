// 发布脚本的泄露闸门：`scripts/deploy/**` 与 `scripts/deploy.mjs` 里不许出现任何
// 服务器标识 —— IP、域名、登录用户名、密钥文件名、远端目录。
//
// 为什么要有这个东西：deploy.mjs 历史上正因为「里面写着服务器地址」而不入库，
// 结果它在 .gitignore 白名单之外一待就是几个月，1.x 每次发版都靠手敲 scp。
// 现在把配置整体外置到 `.wishful-claw/deploy.config.json`（该目录被忽略），
// 脚本本身只读 cfg —— 于是它终于能入库、能审查、能回滚。
//
// 但这层保护是**靠结构维持的**，不是靠记得。有人图省事写一行
//   const FALLBACK_HOST = '1.2.3.4'
// 就把它又变回不可公开的文件了，而这种改动在 review 里非常不起眼。
// 所以让机器盯着：命中即失败，并指名文件与行号。
//
// 允许的形状（不算泄露，不拦）：
//   - 变量引用：`${cfg.sshUser}@${cfg.sshHost}`
//   - 通用示例：`example.com`、`user@host` 这类占位写法
//   - 纯路径模板：`/tmp/wishfulclaw-deploy-<ts>` 里的 `/tmp`（暂存区，非私有位置）
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// 受管范围：发布脚本本体。示例配置也在内 —— 它入库，更要干净。
// site-stats.mjs 也在内：它跟发布脚本共用主机与密钥，历史上正因为自包含一份 CFG
// 而把 IP 与密钥名带进了公开仓（已在本轮改成读同一份私有配置）。
const SCOPE = ['scripts/deploy.mjs', 'scripts/deploy/', 'scripts/site-stats.mjs']
const EXT = /\.(mjs|cjs|js|json)$/

const RULES = [
  {
    id: 'ip-literal',
    // 任何形如 1.2.3.4 的四段点分十进制。排除版本号样式（2.0.17 只有三段）。
    pattern: /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
    why: '写死了 IP。主机地址属于私有配置，应从 cfg.sshHost 取'
  },
  {
    id: 'real-domain',
    // 真实业务域名。example.com / example.org 是规范占位符，放过。
    pattern: /\b(?!(?:example|test|invalid|localhost)\b)[a-z0-9-]+\.(?:work|com|cn|net|org|io)\b/i,
    why: '写死了域名。对外地址属于私有配置，应从 cfg.siteUrl / publicBaseUrl 取'
  },
  {
    id: 'ssh-key-name',
    // 私钥路径必须是配置项的字面值。排除示例里的占位写法（`example` 开头的文件名）。
    pattern: /["'`][^"'`]*\.ssh[\\/](?!example)[^"'`]+["'`]/,
    why: '写死了私钥路径。应从 cfg.sshKey 取（配置里允许写 ~ 开头的家目录写法）'
  },
  {
    id: 'remote-abs-path',
    // 远端绝对路径。
    // 只拦「看起来像服务器上真实落点」的：/data/、/var/、/srv/、/home/、/opt/、/etc/、/usr/local/
    // 不拦 URL 路径（/download.html）与设备文件（/dev/null）—— 那两样不是服务器信息。
    pattern: /["'`]\/(?:data|var|srv|home|opt|etc|usr\/local)\//,
    why: '写死了远端目录。下载目录 / 站点目录应从 cfg.downloadsDir / siteDir 取'
  }
]

function tracked(rel) {
  const r = spawnSync('git', ['ls-files', '-z', '--', rel], { cwd: ROOT, encoding: 'utf8' })
  if (r.status !== 0) {
    console.error('[deploy-leak] 失败：取不到 git 跟踪清单')
    process.exit(1)
  }
  return r.stdout.split('\0').filter(Boolean)
}

const files = [...new Set(SCOPE.flatMap((p) => tracked(p)))].filter((f) => EXT.test(f))

if (files.length === 0) {
  console.log('[deploy-leak] 发布脚本尚未入库，跳过')
  process.exit(0)
}

const failures = []
for (const rel of files) {
  const raw = readFileSync(join(ROOT, rel), 'utf8')

  // 注释里的说明文字不拦：那里举例说明「什么算泄露」本身就是文档。
  // 判据是「代码里出现了真值」，注释里的反例不构成泄露。
  //
  // 必须先整体剥完块注释再拆行 —— 不先剥的话，跨多行的 `/** ... */` 头注释
  // 里提一句路径就会被误报（site-stats.mjs 就是这么炸的）。
  // 把注释换成等量空行，行号才能保持与原文对上（报错要能直接跳过去）。
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
    .replace(/^\s*\/\/.*$/gm, '')

  stripped.split(/\r?\n/).forEach((code, i) => {
    if (!code.trim()) return
    for (const rule of RULES) {
      if (!rule.pattern.test(code)) continue
      const original = raw.split(/\r?\n/)[i] ?? code
      failures.push({ where: `${rel}:${i + 1}`, text: original.trim().slice(0, 120), rule })
      break
    }
  })
}

if (failures.length === 0) {
  console.log(`[deploy-leak] 扫了 ${files.length} 个发布脚本，未发现服务器标识（${RULES.length} 条规则）`)
  process.exit(0)
}

console.error(`[deploy-leak] 失败：${failures.length} 处服务器标识写进了发布脚本 ——`)
let last = null
for (const f of failures) {
  if (f.rule.id !== last) {
    console.error(`\n  规则 ${f.rule.id}：${f.rule.why}`)
    last = f.rule.id
  }
  console.error(`    ${f.where}  ${f.text}`)
}
console.error(
  '\n修法：把值挪进 .wishful-claw/deploy.config.json（该目录不入库），' +
    '代码里改成从 cfg 取。\n' +
    '  这不是洁癖 —— 脚本里一旦有真值，它就不能入库，发布链就又退回手工 scp。'
)
process.exit(1)
