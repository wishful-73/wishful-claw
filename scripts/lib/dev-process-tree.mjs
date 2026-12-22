/*
 * dev 进程树清理（T-695）。
 *
 * 旧的 `taskkill /PID <壳> /T /F` 会递归杀掉壳下面的**所有**后代进程。dev 壳下面
 * 除了 worker / sidecar / WebView2，还可能有从壳或终端里拉起的用户程序（现场抓到
 * `Weixin.exe` 就是 dev 壳直属子进程）—— `/T` 会把微信、Chrome 一并退掉。
 *
 * 这里只按「dev 自有」白名单选进程，再按子先父后的顺序逐个 `/PID <pid> /F`（不带 /T）。
 * 认不出来的进程一律不碰。
 *
 * 导出：
 * - readProcessSnapshot / parseProcessSnapshot / normalizeProcessSnapshot：进程快照
 * - collectAncestorPids：祖先链（自保护 / 拒杀自己用）
 * - findDevShellProcesses：只认 `<repo>/src/tauri/target/debug/wishful-claw.exe`
 * - planDevProcessCleanup：纯函数，选 dev 自有进程并排序
 * - killDevProcesses：执行任务，参数可注入（测试不真的杀进程）
 *
 * 只支持 Windows（任务本身是 Tauri Windows 壳的 dev 启停链）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..', '..')
export const DEV_SHELL_EXE = resolve(
  REPO_ROOT,
  'src',
  'tauri',
  'target',
  'debug',
  'wishful-claw.exe'
)

const TERMINAL_SHELL_NAMES = new Set([
  'pwsh.exe',
  'powershell.exe',
  'cmd.exe',
  'wsl.exe',
  'bash.exe'
])

const PS_SNAPSHOT_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress -Depth 3'
].join('\n')

/** 去掉引号、统一斜杠并小写，只用于 Windows 路径比较。 */
function comparablePath(value) {
  let text = String(value ?? '').trim()
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1)
  }
  return text.replace(/\//g, '\\').toLowerCase()
}

function comparableText(value) {
  return String(value ?? '').replace(/\//g, '\\').toLowerCase()
}

function samePath(left, right) {
  const a = comparablePath(left)
  const b = comparablePath(right)
  return Boolean(a) && a === b
}

/** 把 Win32_Process 原始字段或内部行格式统一成 `{ pid, ppid, name, exe, commandLine }`。 */
export function normalizeProcessSnapshot(raw) {
  const list = Array.isArray(raw) ? raw : raw == null ? [] : [raw]
  const rows = []
  const seen = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const pid = Number(item.ProcessId ?? item.pid)
    if (!Number.isFinite(pid) || pid <= 0 || seen.has(pid)) continue
    const ppidRaw = Number(item.ParentProcessId ?? item.ppid ?? 0)
    seen.add(pid)
    rows.push({
      pid,
      ppid: Number.isFinite(ppidRaw) ? ppidRaw : 0,
      name: String(item.Name ?? item.name ?? '').trim(),
      exe: String(item.ExecutablePath ?? item.exe ?? '').trim(),
      commandLine: String(item.CommandLine ?? item.commandLine ?? '').trim()
    })
  }
  return rows
}

export function parseProcessSnapshot(text) {
  const rawText = String(text ?? '').replace(/^\uFEFF/, '').trim()
  if (!rawText) return []
  return normalizeProcessSnapshot(JSON.parse(rawText))
}

/** 一次查询全量 Win32_Process；调用方（stop-dev / dev-tauri）各自只取一次。 */
export function readProcessSnapshot() {
  if (process.platform !== 'win32') return []
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', PS_SNAPSHOT_SCRIPT],
    {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024
    }
  )
  return parseProcessSnapshot(out)
}

function indexRows(rows) {
  const byPid = new Map()
  const childrenByParent = new Map()
  for (const row of rows) byPid.set(row.pid, row)
  for (const row of rows) {
    const kids = childrenByParent.get(row.ppid)
    if (kids) kids.push(row)
    else childrenByParent.set(row.ppid, [row])
  }
  return { byPid, childrenByParent }
}

function numericPids(values) {
  const out = new Set()
  for (const value of values ?? []) {
    const pid = Number(value)
    if (Number.isFinite(pid) && pid > 0) out.add(pid)
  }
  return out
}

function collectSubtreePids(childrenByParent, rootPids) {
  const result = new Set()
  const stack = [...rootPids]
  while (stack.length) {
    const pid = stack.pop()
    if (!Number.isFinite(pid) || result.has(pid)) continue
    result.add(pid)
    for (const child of childrenByParent.get(pid) ?? []) stack.push(child.pid)
  }
  return result
}

/** 从 `pid` 的父节点往上收集祖先（不包含 `pid` 自己）。 */
export function collectAncestorPids(snapshot, pid) {
  const rows = normalizeProcessSnapshot(snapshot)
  const { byPid } = indexRows(rows)
  const result = new Set()
  let cursor = byPid.get(Number(pid))?.ppid
  for (let guard = 0; cursor && guard < 128; guard += 1) {
    if (result.has(cursor)) break
    result.add(cursor)
    cursor = byPid.get(cursor)?.ppid
  }
  return result
}

/**
 * 找 dev 壳（完整路径等于仓库 debug 构建）。
 *
 * `launchRootPids` 给了就只认该启动根的后代，避免 `dev-tauri` 自己的收尾误碰
 * 另一只同时跑着的 dev 壳。
 */
export function findDevShellProcesses(
  snapshot,
  { devExePath = DEV_SHELL_EXE, launchRootPids = [] } = {}
) {
  const rows = normalizeProcessSnapshot(snapshot)
  const { childrenByParent } = indexRows(rows)
  const requestedRoots = numericPids(launchRootPids)
  let scoped = null
  if (requestedRoots.size) {
    const existingRoots = new Set([...requestedRoots].filter((pid) => rows.some((r) => r.pid === pid)))
    scoped = collectSubtreePids(childrenByParent, existingRoots)
  }
  return rows.filter(
    (row) => samePath(row.exe, devExePath) && (!scoped || scoped.has(row.pid))
  )
}

function isDevWorker(row, repoRoot) {
  if (row.name.toLowerCase() !== 'wishful-claw-worker.exe') return false
  const exe = comparablePath(row.exe)
  const binRoot = comparablePath(resolve(repoRoot, 'src', 'runtime', 'WishfulClaw.Worker', 'bin'))
  return exe.startsWith(`${binRoot}\\`)
}

function isDevSidecar(row, repoRoot) {
  if (row.name.toLowerCase() !== 'node.exe') return false
  const cmd = comparableText(row.commandLine)
  const repo = comparablePath(resolve(repoRoot)).replace(/\\+$/, '')
  const direct = `${repo}\\src\\sidecar\\dist\\runtime.mjs`
  const viaTauri = `${repo}\\src\\tauri\\..\\sidecar\\dist\\runtime.mjs`
  return cmd.includes(direct) || cmd.includes(viaTauri)
}

function isDevWebViewRoot(row, devDataDir) {
  if (row.name.toLowerCase() !== 'msedgewebview2.exe') return false
  const dataDir = comparablePath(devDataDir).replace(/\\+$/, '')
  if (!dataDir) return false
  return comparableText(row.commandLine).includes(dataDir)
}

function classifyDevOwned(row, parentKind, ctx) {
  if (samePath(row.exe, ctx.devExePath)) return 'dev-shell'
  if (isDevWorker(row, ctx.repoRoot)) return 'worker'
  if (isDevSidecar(row, ctx.repoRoot)) return 'sidecar'
  if (row.name.toLowerCase() === 'msedgewebview2.exe' && parentKind === 'webview') return 'webview'
  if (isDevWebViewRoot(row, ctx.devDataDir)) return 'webview'
  if (parentKind === 'worker' && TERMINAL_SHELL_NAMES.has(row.name.toLowerCase())) {
    return 'terminal-shell'
  }
  return null
}

/**
 * 产出清理计划：只选 dev 自有进程，顺序是**子先父后**。
 *
 * 白名单：
 * - dev 壳：路径严格等于 `devExePath`；
 * - worker：仓库 `WishfulClaw.Worker/bin` 下的 `wishful-claw-worker.exe`；
 * - sidecar：命令行指向本仓 `sidecar/dist/runtime.mjs` 的 `node.exe`；
 * - WebView2：user-data-dir 命中本仓 dev 数据目录的 `msedgewebview2.exe` 及其 WebView2 子进程；
 * - 终端壳：worker 直属的 pwsh / powershell / cmd / wsl / bash（只杀壳，不连带其用户子进程）；
 * - `launchRootPids` 到 dev 壳的启动链（dev:tauri 的 cmd / cargo）最后再收。
 *
 * 其它一律不选，哪怕它们（如微信 / Chrome）正挂在 dev 壳后代里。
 */
export function planDevProcessCleanup(
  snapshot,
  {
    devExePath = DEV_SHELL_EXE,
    repoRoot = REPO_ROOT,
    devDataDir = '',
    launchRootPids = [],
    protectedPids = [process.pid]
  } = {}
) {
  const rows = normalizeProcessSnapshot(snapshot)
  const { byPid, childrenByParent } = indexRows(rows)
  const protectedSet = numericPids(protectedPids)
  const requestedRoots = numericPids(launchRootPids)
  const existingRoots = new Set([...requestedRoots].filter((pid) => byPid.has(pid)))
  const scoped = requestedRoots.size
    ? collectSubtreePids(childrenByParent, existingRoots)
    : null

  const shells = rows.filter(
    (row) =>
      samePath(row.exe, devExePath) &&
      (!scoped || scoped.has(row.pid))
  )

  const selected = new Map()
  const add = (row, kind) => {
    if (!row || protectedSet.has(row.pid)) return false
    if (!selected.has(row.pid)) {
      selected.set(row.pid, {
        pid: row.pid,
        ppid: row.ppid,
        name: row.name,
        exe: row.exe,
        kind
      })
    }
    return true
  }

  // 显式启动根（dev:tauri 的 cmd）以及它到 dev 壳之间的 cargo 链。
  for (const row of rows) {
    if (existingRoots.has(row.pid) && byPid.has(row.pid)) add(row, 'launcher-chain')
  }
  if (requestedRoots.size) {
    for (const shell of shells) {
      if (protectedSet.has(shell.pid)) continue
      let cursor = byPid.get(shell.ppid)
      for (let guard = 0; cursor && guard < 64; guard += 1) {
        add(cursor, 'launcher-chain')
        if (requestedRoots.has(cursor.pid)) break
        cursor = byPid.get(cursor.ppid)
      }
    }
  }

  const ctx = { devExePath, repoRoot, devDataDir }
  const visited = new Set(shells.map((row) => row.pid))
  for (const shell of shells) {
    if (protectedSet.has(shell.pid)) continue
    add(shell, 'dev-shell')
    const stack = [{ row: shell, kind: 'dev-shell' }]
    while (stack.length) {
      const current = stack.pop()
      for (const child of childrenByParent.get(current.row.pid) ?? []) {
        if (visited.has(child.pid)) continue
        visited.add(child.pid)
        const kind = classifyDevOwned(child, current.kind, ctx)
        if (!kind) continue
        if (protectedSet.has(child.pid)) continue
        add(child, kind)
        if (kind === 'dev-shell' || kind === 'worker' || kind === 'webview') {
          stack.push({ row: child, kind })
        }
      }
    }
  }

  // 子先父后：沿选中集合的父子边做后序 DFS；兄弟按 pid 排序保证结果稳定。
  const ordered = []
  const done = new Set()
  const emit = (pid) => {
    if (done.has(pid)) return
    done.add(pid)
    const item = selected.get(pid)
    if (!item) return
    const childPids = (childrenByParent.get(pid) ?? [])
      .map((child) => child.pid)
      .filter((childPid) => selected.has(childPid))
      .sort((a, b) => a - b)
    for (const childPid of childPids) emit(childPid)
    ordered.push(item)
  }
  const roots = [...selected.values()]
    .filter((item) => !selected.has(item.ppid))
    .sort((a, b) => a.pid - b.pid)
  for (const item of roots) emit(item.pid)
  for (const item of [...selected.values()].sort((a, b) => a.pid - b.pid)) {
    if (!done.has(item.pid)) emit(item.pid)
  }
  return ordered
}

/**
 * 按计划逐个 `taskkill /PID <pid> /F` —— 绝不带 `/T`，顺序全部由 plan 给定。
 * `run` 可注入，单测只检查参数不执行真实命令。
 */
export function killDevProcesses(plan, { run = spawnSync } = {}) {
  const terminated = []
  const failures = []
  for (const item of plan) {
    let result
    try {
      result = run('taskkill', ['/PID', String(item.pid), '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
    } catch (error) {
      failures.push({ ...item, reason: error?.message ?? String(error) })
      continue
    }
    if (result?.error) {
      failures.push({ ...item, reason: result.error.message ?? String(result.error) })
    } else if (result?.status !== 0) {
      failures.push({ ...item, reason: `taskkill 退出码 ${result?.status ?? 'null'}` })
    } else {
      terminated.push(item)
    }
  }
  return { terminated, failures }
}
