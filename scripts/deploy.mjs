#!/usr/bin/env node
// 发布到官网。三个动作，互不依赖。
//
//   node scripts/deploy.mjs installer   上传四件到下载目录（日常发版只用这一条）
//   node scripts/deploy.mjs site        发布官网静态站（只在官网内容改动时才跑）
//   node scripts/deploy.mjs cert        看证书到期时间
//
// **本文件与它 import 的所有同目录模块都不含任何服务器信息。**
// 主机、用户、密钥、远端路径全部来自 `.wishful-claw/deploy.config.json`，
// 那个目录被 `.gitignore` 的 `.wishful-*/` 整段挡住，永不入库。
// 模板见 `deploy/deploy.config.example.json`（可入库，因为里面没有真实值）。
//
// 这份代码能进公开仓，靠的不是「记得别写地址」，而是结构上不给写的理由：
// 需要配置的地方一律从 cfg 取，取不到就 die。
//
// 常用参数：
//   --dry         只做本地校验 / 构建，不连服务器
//   --no-api      site 时只发静态文件，不碰反馈服务
import { loadConfig } from './deploy/config.mjs'
import { deployInstaller } from './deploy/installer.mjs'
import { deploySite } from './deploy/site.mjs'
import { certStatus } from './deploy/cert.mjs'

const USAGE = `
用法：node scripts/deploy.mjs <动作> [选项]

  installer     上传安装包 / 块表 / 清单 / 更新说明到下载目录，清掉旧版本
  site          构建并发布官网静态站（整目录原子替换）
  cert          查证书到期时间

选项：
  --dry         只做本地校验或构建，不连服务器
  --no-api      site 时只发静态文件
  --help, -h    显示本帮助

配置：.wishful-claw/deploy.config.json（不入库；模板见 scripts/deploy/deploy.config.example.json）
`.trim()

const argv = process.argv.slice(2)
const action = argv.find((a) => !a.startsWith('-'))
const hasFlag = (name) => argv.includes(name)

async function main() {
  if (!action || hasFlag('--help') || hasFlag('-h')) {
    console.log(USAGE)
    return 0
  }

  if (!['installer', 'site', 'cert'].includes(action)) {
    console.error(`\n[deploy] 不认识的动作：${action}\n`)
    console.log(USAGE)
    return 1
  }

  const cfg = loadConfig()

  if (action === 'installer') {
    const r = await deployInstaller(cfg, { dry: hasFlag('--dry') })
    console.log(`\n[deploy] installer 完成：${r.version}（${r.uploaded} 件）`)
    return 0
  }

  if (action === 'site') {
    const r = await deploySite(cfg, { dry: hasFlag('--dry'), noApi: hasFlag('--no-api') })
    console.log(`\n[deploy] site ${r.deployed ? '完成' : '仅本地构建'}`)
    return 0
  }

  await certStatus(cfg)
  return 0
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((e) => {
    console.error(`\n[deploy] 失败：${e.message}\n`)
    process.exit(1)
  })
