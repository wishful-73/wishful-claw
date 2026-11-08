#!/usr/bin/env node
/**
 * sidecar-feasibility.mjs —— T-150 渠道 sidecar 方案的可行性判据。
 *
 * 结论：`src/main/channels/` 可以脱离 Electron 独立加载，八个渠道工厂全部注册成功。
 *
 * 用法：
 *   node scripts/probes/sidecar-feasibility.mjs
 *
 * 判据（缺一不可）：
 *   1. `channel-manager` / `register-providers` 能直接 import，不需要 Electron 运行时；
 *   2. 用 CommonJS 钩子把 `electron` 替成最小适配层后，上述模块仍能加载；
 *   3. `new ChannelManager()` 能实例化；
 *   4. 八个内置渠道工厂 `hasFactory()` 全部为 true。
 *
 * 已知不可独立加载的两个模块（**这是事实，不是缺陷**）：
 *   - `plugin-command-handlers.ts`
 *   - `auto-reply.ts`
 *   它们 import `../lib/native-worker`，而 `native-worker.ts` 自身链到
 *   `electron` / `window-ipc` / `settings-store`。sidecar 里要用自己的
 *   worker 客户端替掉 —— `getNativeWorker().request(method, params)` 的语义
 *   就是「往 worker 命名管道写一帧 MessagePack、等 id 匹配的回包」，
 *   约 80 行就能实现，不必移植整个 Electron 版客户端。
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const require = createRequire(import.meta.url)
const root = process.cwd()

// ── Electron 最小适配层 ──────────────────────────────────────────
// 全 channels 目录只有 plugin-command-handlers.ts 一处 import 'electron'，
// 且只用 app.isPackaged / app.getAppPath() 两个成员。
const Module = require('node:module')
const origResolve = Module._resolveFilename
Module._resolveFilename = function (request, ...rest) {
  if (request === 'electron') return '__fake_electron__'
  return origResolve.call(this, request, ...rest)
}
require.cache['__fake_electron__'] = {
  id: '__fake_electron__',
  filename: '__fake_electron__',
  loaded: true,
  exports: {
    app: { isPackaged: false, getAppPath: () => root }
  }
}

const base = pathToFileURL(path.join(root, 'src', 'main', 'channels')).href
const out = { steps: [], factories: {}, summary: {} }

async function tryImport(label, spec) {
  try {
    const mod = await import(spec)
    out.steps.push({ label, ok: true, exports: Object.keys(mod).slice(0, 12) })
    return mod
  } catch (e) {
    out.steps.push({
      label,
      ok: false,
      error: String(e && e.message ? e.message : e).slice(0, 300)
    })
    return null
  }
}

const managerMod = await tryImport('channel-manager', `${base}/channel-manager.ts`)
const registryMod = await tryImport('register-providers', `${base}/register-providers.ts`)
// 这两个预期失败，单独标出来，不混进「意外失败」
const handlersMod = await tryImport('plugin-command-handlers(预期失败)', `${base}/plugin-command-handlers.ts`)
const autoReplyMod = await tryImport('auto-reply(预期失败)', `${base}/auto-reply.ts`)

let mgr = null
if (managerMod?.ChannelManager) {
  try {
    mgr = new managerMod.ChannelManager()
    out.steps.push({
      label: 'new ChannelManager()',
      ok: true,
      methods: Object.getOwnPropertyNames(Object.getPrototypeOf(mgr))
    })
  } catch (e) {
    out.steps.push({
      label: 'new ChannelManager()',
      ok: false,
      error: String(e && e.message ? e.message : e).slice(0, 300)
    })
  }
}

// 工厂名以 register-providers.ts 的 registerFactory('…') 实际字面量为准。
// ⚠️ 微信是 `weixin-official`，不是 `weixin-bot` —— 曾因猜错名字误判「未注册」。
const expectedFactories = [
  'feishu-bot',
  'dingtalk-bot',
  'telegram-bot',
  'discord-bot',
  'whatsapp-bot',
  'wecom-bot',
  'weixin-official',
  'qq-bot'
]

if (mgr && registryMod?.registerBuiltInChannelProviders) {
  try {
    registryMod.registerBuiltInChannelProviders(mgr)
    for (const type of expectedFactories) {
      out.factories[type] = mgr.hasFactory(type)
    }
    out.steps.push({ label: 'registerBuiltInChannelProviders', ok: true })
  } catch (e) {
    out.steps.push({
      label: 'registerBuiltInChannelProviders',
      ok: false,
      error: String(e && e.message ? e.message : e).slice(0, 400)
    })
  }
}

const registered = Object.values(out.factories).filter(Boolean).length
out.summary = {
  factoriesExpected: expectedFactories.length,
  factoriesRegistered: registered,
  allRegistered: registered === expectedFactories.length,
  // 这两个是「预期不可独立加载」，写进结论供文档引用
  needsWorkerShim: [
    handlersMod ? null : 'plugin-command-handlers',
    autoReplyMod ? null : 'auto-reply'
  ].filter(Boolean),
  verdict:
    registered === expectedFactories.length
      ? 'PASS —— channels 可脱离 Electron 运行，sidecar 方案可行'
      : 'PARTIAL —— 有工厂未注册，需查 register-providers'
}

console.log(JSON.stringify(out, null, 2))
process.exit(out.summary.allRegistered ? 0 : 1)
