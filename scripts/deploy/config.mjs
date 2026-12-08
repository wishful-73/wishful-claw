// 发布配置加载 —— 本仓唯一知道「服务器在哪」的地方，而它自己什么都不知道。
//
// 为什么不把配置写在这里：本文件要入库。服务器地址、用户名、密钥路径属敏感信息，
// 一旦写进源码就跟着 git 历史一起公开、且删不干净。所以配置整体外置到
// `.wishful-claw/deploy.config.json` —— 那个目录被 `.gitignore` 的 `.wishful-*/` 挡住。
//
// 三条硬规则：
//   1. **不内置任何默认值**。缺项就是缺项，直接报错退出。给个默认值等于把真实地址写进代码。
//   2. **报错要点名缺哪个键**，别让人对着「配置无效」猜。
//   3. 只做「读 + 校验 + 路径展开」，不碰网络。跑起来才发现配置错，白等一轮上传。
//
// 模板见 `deploy.config.example.json`（可入库，无真实值）。
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = resolve(HERE, '..', '..')

// 私有配置的位置。整目录被 .gitignore 的 .wishful-*-通配目录忽略，永不入库。
export const CONFIG_PATH = join(PROJECT_ROOT, '.wishful-claw', 'deploy.config.json')

const REQUIRED = [
  'sshHost',
  'sshUser',
  'sshKey',
  'downloadsDir',
  'publicBaseUrl'
]

// 展开 `~` 与相对路径。密钥路径允许写 `~` 开头的家目录写法，跨机器迁移时不必改。
function expandPath(value) {
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

const HELP = `
发布配置缺失或无效。

  查找位置：${CONFIG_PATH}
  模板位置：${join(PROJECT_ROOT, 'scripts', 'deploy', 'deploy.config.example.json')}

这份配置刻意不入库 —— 里面有服务器地址与密钥路径，进了 git 就跟着历史一起公开。
换机器时手动拷过去。首次使用：

  mkdir -p .wishful-claw
  cp scripts/deploy/deploy.config.example.json .wishful-claw/deploy.config.json
  # 然后把每一项的真实值填上
`.trim()

export function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    console.error(`\n[deploy] ${HELP}\n`)
    process.exit(1)
  }

  let raw
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
  } catch (e) {
    console.error(`\n[deploy] 配置文件不是合法 JSON：${CONFIG_PATH}\n  ${e.message}\n`)
    process.exit(1)
  }

  const missing = REQUIRED.filter((k) => {
    const v = raw[k]
    return v === undefined || v === null || String(v).trim() === ''
  })
  if (missing.length) {
    console.error(
      `\n[deploy] 配置缺项：${missing.join(' / ')}\n  文件：${CONFIG_PATH}\n  照模板补齐再看一次。\n`
    )
    process.exit(1)
  }

  // 模板里的占位文字是中文提示语，照抄没填就该拦下来 —— 否则会拿「填写服务器公网地址」
  // 当主机名去连，报出来的错跟真实原因毫无关系。
  const UNFILLED = /^(填写|填 |_说明)/
  const placeholders = REQUIRED.filter((k) => UNFILLED.test(String(raw[k])))
  if (placeholders.length) {
    console.error(
      `\n[deploy] 配置还是模板占位值：${placeholders.join(' / ')}\n  文件：${CONFIG_PATH}\n`
    )
    process.exit(1)
  }

  const cfg = {
    ...raw,
    // 多数服务器把 /data 下的发布目录给了 root（755），登录用户写不进去。
    // 默认 true（用 sudo -n，不带 -n 会卡在密码提示上等到超时）。
    // 如果目录已 chown 给登录用户，就在配置里关掉。
    sudo: raw.sudo === undefined ? true : Boolean(raw.sudo),
    sshKey: expandPath(String(raw.sshKey)),
    retain: {
      keepInstallerVersions: Number(raw.retain?.keepInstallerVersions) || 1,
      keepBlockmapVersions: Number(raw.retain?.keepBlockmapVersions) || 1
    },
    feedback: raw.feedback ?? {}
  }

  // site 相关是可选块：只跑 installer 的常规发版用不到它们。
  for (const k of ['siteDir', 'siteReleasesDir', 'siteUrl']) {
    if (cfg[k]) cfg[k] = String(cfg[k])
  }

  return cfg
}
