/*
 * Skill / Extension **真安装**闭环 —— 之前只验过「无效路径被正确拒绝」，
 * 那只能证明校验在跑，证明不了装得进去、查得到、删得掉。
 *
 * ## 两个资产落在完全不同的目录（这点很重要）
 *
 * | 资产 | 落地目录 | 是否按数据目录隔离 |
 * |---|---|---|
 * | Skill | `%USERPROFILE%\.agents\skills\`（`SkillCatalog.SkillsDirectory`） | **否** —— 全局共享 |
 * | Extension | `<数据目录>\extensions\`（`ExtensionManifestHelpers.ExtensionsDirectory`） | 是 |
 *
 * ⇒ skill 探针动的是**兄弟真实的 41 条技能库**，所以装了必须立刻删，
 *   名字带 `__probe_skill_<时间戳>`，并在开跑前先清同名残留。
 *
 * ## 判据
 *
 * 装在磁盘上只是必要条件，还要能**读回内容**（`skills:read` / `extension:read-asset`），
 * 否则「装进去了但加载不了」跟没装一样。
 *
 * 跑法：node scripts/probes/install-roundtrip.mjs [--port 9334]
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'

const stamp = Date.now().toString(36)
const skillName = `__probe_skill_${stamp}`
const extId = `probe-ext-${stamp}`
const workRoot = path.resolve(process.cwd(), '.wishful-claw', 'notes', 'install-probe')
const skillSrc = path.join(workRoot, skillName)
const extSrc = path.join(workRoot, `ext-${stamp}`)

// ── 造源目录 ────────────────────────────────────────────
fs.rmSync(workRoot, { recursive: true, force: true })
fs.mkdirSync(skillSrc, { recursive: true })
fs.writeFileSync(
  path.join(skillSrc, 'SKILL.md'),
  `---\nname: ${skillName}\ndescription: __probe__ 安装闭环探针，可随时删除\n---\n\n# Probe Skill\n\n__probe_skill_body__\n`,
  'utf8'
)
fs.writeFileSync(path.join(skillSrc, 'note.txt'), '__probe_extra_file__\n', 'utf8')

fs.mkdirSync(extSrc, { recursive: true })
fs.writeFileSync(
  path.join(extSrc, 'extension.json'),
  JSON.stringify(
    {
      schemaVersion: 1,
      id: extId,
      name: '__probe__ extension',
      version: '0.0.1',
      description: '__probe__ 安装闭环探针，可随时删除',
      views: [
        { id: 'main', title: '__probe__', entry: 'ui/index.html', nav: { order: 99, label: '__probe__' } }
      ]
    },
    null,
    2
  ),
  'utf8'
)
fs.mkdirSync(path.join(extSrc, 'ui'), { recursive: true })
fs.writeFileSync(path.join(extSrc, 'ui', 'index.html'), '<h1>__probe_ext__</h1>\n', 'utf8')

// ── CDP ────────────────────────────────────────────────
const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) {
  console.error('没找到主窗口')
  process.exit(2)
}
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  const w = waits.get(m.id)
  if (w) {
    waits.delete(m.id)
    w(m)
  }
}
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    waits.set(id, res)
    ws.send(JSON.stringify({ id, method, params }))
  })
await new Promise((r) => (ws.onopen = r))
await send('Runtime.enable')

async function invoke(ch, args) {
  const r = await send('Runtime.evaluate', {
    expression: `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(args ?? null)});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlocklistedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { ok: false, e: ex.exception?.value ?? ex.text }
  return r.result?.result?.value ?? { ok: false, e: '空返回' }
}

let fail = 0
const check = (ok, label, detail = '') => {
  if (!ok) fail++
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`)
}
const slice = (v) => JSON.stringify(v)?.slice(0, 140) ?? ''

const skillRows = async () => {
  const r = await invoke('skills:list', null)
  const v = r?.v
  return Array.isArray(v) ? v : Array.isArray(v?.skills) ? v.skills : []
}
const nameOfSkill = (s) => s?.name ?? s?.id ?? ''

// ═══ Skill ════════════════════════════════════════════
console.log('── Skill 安装闭环 ─────────────────────────────')

// 先清历史残留（探针崩过会留下 __probe_skill_*）
const pre = await skillRows()
for (const s of pre) {
  const n = String(nameOfSkill(s))
  if (n.startsWith('__probe_skill_')) {
    await invoke('skills:delete', { name: n })
    console.log(`  清理残留 skill ${n}`)
  }
}
const skillBefore = (await skillRows()).length
console.log(`  起始 skills:list = ${skillBefore} 条`)

const added = await invoke('skills:add-from-folder', { sourcePath: skillSrc })
check(added?.v?.success === true, 'skills:add-from-folder 成功', slice(added?.v))
check(added?.v?.name === skillName, '返回的 name 是源目录名', slice(added?.v?.name))

const skillAfter = await skillRows()
check(skillAfter.length === skillBefore + 1, 'skills:list 条数 +1', `${skillBefore} → ${skillAfter.length}`)
const mine = skillAfter.find((s) => nameOfSkill(s) === skillName)
check(!!mine, '列表里能找到新装的 skill', nameOfSkill(mine ?? {}))

const readBack = await invoke('skills:read', { name: skillName })
const readText =
  typeof readBack?.v === 'string' ? readBack.v : (readBack?.v?.content ?? readBack?.v?.text ?? '')
check(
  typeof readText === 'string' && readText.includes('__probe_skill_body__'),
  'skills:read 读回正文',
  JSON.stringify(readText)?.slice(0, 80)
)

const files = await invoke('skills:list-files', { name: skillName })
const fileArr = Array.isArray(files?.v) ? files.v : Array.isArray(files?.v?.files) ? files.v.files : []
const fileText = JSON.stringify(fileArr)
check(fileText.includes('note.txt'), 'list-files 含附带文件 note.txt', fileText.slice(0, 100))

const dupAdd = await invoke('skills:add-from-folder', { sourcePath: skillSrc })
check(dupAdd?.v?.success !== true, '同名重复安装被拒', slice(dupAdd?.v))

const del = await invoke('skills:delete', { name: skillName })
check(del?.v?.success === true, 'skills:delete 成功', slice(del?.v))
const skillEnd = (await skillRows()).length
check(skillEnd === skillBefore, 'skills:list 回到起点', `${skillBefore} → ${skillEnd}`)

// ═══ Extension ════════════════════════════════════════
console.log('')
console.log('── Extension 安装闭环 ─────────────────────────')

const extRows = async () => {
  const r = await invoke('extension:list', null)
  const v = r?.v
  return Array.isArray(v) ? v : Array.isArray(v?.extensions) ? v.extensions : []
}
const idOfExt = (e) => e?.id ?? e?.manifest?.id ?? ''

const extPre = await extRows()
for (const e of extPre) {
  const id = String(idOfExt(e))
  if (id.startsWith('probe-ext-')) {
    await invoke('extension:remove', { id })
    console.log(`  清理残留 extension ${id}`)
  }
}
const extBefore = (await extRows()).length
console.log(`  起始 extension:list = ${extBefore} 条`)

const extAdded = await invoke('extension:install-from-folder', { sourcePath: extSrc })
check(extAdded?.v?.success === true, 'extension:install-from-folder 成功', slice(extAdded?.v))

const extAfter = await extRows()
check(extAfter.length === extBefore + 1, 'extension:list 条数 +1', `${extBefore} → ${extAfter.length}`)
const mineExt = extAfter.find((e) => idOfExt(e) === extId)
check(!!mineExt, '列表里能找到新装的 extension', idOfExt(mineExt ?? {}))

const asset = await invoke('extension:read-asset', { id: extId, path: 'ui/index.html' })
const assetText = typeof asset?.v === 'string' ? asset.v : (asset?.v?.content ?? '')
check(assetText.includes('__probe_ext__'), 'read-asset 读回 view 入口文件', String(assetText).slice(0, 80))

const extDup = await invoke('extension:install-from-folder', { sourcePath: extSrc })
check(extDup?.v?.success !== true, '同 id 重复安装被拒', slice(extDup?.v))

const extRemoved = await invoke('extension:remove', { id: extId })
check(extRemoved?.v?.success === true, 'extension:remove 成功', slice(extRemoved?.v))
const extEnd = (await extRows()).length
check(extEnd === extBefore, 'extension:list 回到起点', `${extBefore} → ${extEnd}`)

// ═══ 落盘复查（磁盘上真的清干净了）════════════════════
console.log('')
console.log('── 磁盘残留复查 ──────────────────────────────')
const skillDir = path.join(os.homedir(), '.agents', 'skills', skillName)
check(!fs.existsSync(skillDir), 'skill 目录已从磁盘删除', skillDir)

fs.rmSync(workRoot, { recursive: true, force: true })
check(!fs.existsSync(workRoot), '探针源目录已清理')

console.log('')
console.log(`== 汇总 ==  失败 ${fail} 条`)

ws.close()
process.exitCode = fail ? 1 : 0
