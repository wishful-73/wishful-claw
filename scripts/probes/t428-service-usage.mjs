/*
 * T-428：从「使用方」侧抓每个服务被调用的成员。
 *
 * 比读实现更能回答「桩要提供什么」：插件真正伸手的地方就是桩的最小面。
 * 只抓 `<alias>.<service>.<member>` 这种点号链（`ctx` / `scope` / `this.ctx` 都算），
 * 后面的 `(` 和属性访问不区分 —— 都能说明「有人伸手」。
 *
 * 用法: node t428-service-usage.mjs <root> [out.json]
 */
import fs from 'node:fs'
import path from 'node:path'

const SERVICES = [
  'slots',
  'locale',
  'remote',
  'sessions',
  'configForms',
  'sidebarRight',
  'sidebarRightTabs',
  'uiConversation',
  'conversation',
  'shortcuts',
  'uiWorkspace',
  'uiSession',
  'layout',
  'commandUi',
  'resources',
  'theme',
  'inputTriggers',
  'workspaces',
  'settingsSchema',
  'invariants',
  'modules',
  'connection',
  'fileUpload',
  'jobs',
  'fs',
  'sandboxPolicy',
  'workspaceFiles',
  'workspaceChanges',
  'systemPrompt',
  'sessionQuery',
  'sessionController',
  'webTerminals',
  'credentials'
]

const root = process.argv[2]
const out = process.argv[3]

const files = []
const stack = [root]
while (stack.length) {
  const cur = stack.pop()
  for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
    const p = path.join(cur, e.name)
    if (e.isDirectory()) {
      if (e.name === 'tests' || e.name === 'node_modules' || e.name === 'test') continue
      stack.push(p)
      continue
    }
    if (!/\.(ts|tsx|js|mjs)$/.test(e.name)) continue
    if (/\.spec\.|\.d\.ts$/.test(e.name)) continue
    files.push(p)
  }
}

const usage = new Map()
for (const svc of SERVICES) usage.set(svc, new Map())

const re = new RegExp(`\\.(${SERVICES.join('|')})\\.([A-Za-z_$][\\w$]*)`, 'g')
for (const file of files) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    continue
  }
  let m
  while ((m = re.exec(text)) !== null) {
    const [, svc, member] = m
    const table = usage.get(svc)
    const set = table.get(member) ?? new Set()
    set.add(path.basename(file))
    table.set(member, set)
  }
}

const result = {}
for (const [svc, table] of usage) {
  if (table.size === 0) continue
  result[svc] = [...table.entries()]
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .map(([member, where]) => ({ member, files: where.size }))
}

const text = JSON.stringify({ files: files.length, result }, null, 2)
if (out) fs.writeFileSync(out, text, 'utf8')
else console.log(text)
