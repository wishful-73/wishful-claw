// deploy 的基础设施：日志、命令执行、ssh、上传、sha512 比对。
//
// 这一层不含任何配置 —— 主机、用户、密钥全由调用方从 config.mjs 传进来。
// 保持这个边界：这一层是唯一会执行外部命令的地方，先审它就够。
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'

export const log = (msg) => console.log(msg)
export const step = (msg) => console.log(`\n▶ ${msg}`)
export const ok = (msg) => console.log(`  ✓ ${msg}`)
export const warn = (msg) => console.log(`  ! ${msg}`)

export function die(msg) {
  console.error(`\n[deploy] ${msg}\n`)
  process.exit(1)
}

/** 人类可读字节数。发布日志里报体积，比报一串数字有用。 */
export function human(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n)) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`
}

/** 同步执行，拿完整输出。失败即退出 —— 发布链上不该有「失败了但继续」的步骤。 */
export function capture(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts })
  if (r.error) die(`${cmd} 启动失败：${r.error.message}`)
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || '').trim()
    die(`${cmd} ${args.join(' ')} 失败（退出码 ${r.status}）\n${detail}`)
  }
  return (r.stdout ?? '').trim()
}

/** 在服务器上跑一段 shell。脚本走 stdin，绕开 Windows 命令行的引号转义地狱。 */
export function ssh(cfg, script, { allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-i', cfg.sshKey,
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=20',
      `${cfg.sshUser}@${cfg.sshHost}`,
      'bash -s'
    ]
    const child = spawn('ssh', args)
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => reject(new Error(`ssh 启动失败：${e.message}`)))
    child.on('close', (code) => {
      if (code === 0 || allowFail) return resolve({ code, stdout: out, stderr: err })
      reject(new Error(`远端命令失败（退出码 ${code}）\n${(err || out).trim()}`))
    })
    child.stdin.end(script)
  })
}

/** scp 上传单件。返回 Promise，调用方自己决定并行还是串行。 */
export function upload(cfg, localPath, remotePath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-i', cfg.sshKey,
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=20',
      localPath,
      `${cfg.sshUser}@${cfg.sshHost}:${remotePath}`
    ]
    const child = spawn('scp', args)
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => reject(new Error(`scp 启动失败：${e.message}`)))
    child.on('close', (code) => {
      if (code === 0) return resolve()
      reject(new Error(`scp 失败（退出码 ${code}）：${localPath}\n${err.trim()}`))
    })
  })
}

/** 本地文件的 sha512（base64）—— 与 latest.yml 里那个 sha512 同一口径。 */
export function localSha512(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512')
    const stream = createReadStream(path)
    stream.on('data', (c) => hash.update(c))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('base64')))
  })
}

/** 远端文件的 sha512（base64）。服务器上通常只有 sha512sum（hex），故统一转 base64 再比。 */
export async function remoteSha512(cfg, remotePath) {
  const r = await ssh(cfg, `sha512sum "${remotePath}" | cut -d' ' -f1`)
  const hex = r.stdout.trim().split(/\s+/)[0]
  if (!/^[0-9a-f]{128}$/i.test(hex)) {
    throw new Error(`拿不到远端 sha512：${remotePath}\n${r.stdout.trim() || r.stderr.trim()}`)
  }
  return Buffer.from(hex, 'hex').toString('base64')
}

/** 文件字节数。 */
export async function fileSize(path) {
  const s = await stat(path)
  return s.size
}
