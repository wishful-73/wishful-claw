/*
 * 进程存活探测（T-635 §4.D）。
 *
 * `stop-dev.mjs` 与 `dev-tauri.mjs` 各有一份逐字相同的实现，收敛到这里 ——
 * 判据只有一条，两处漂移会让「锁是不是孤儿」的判断在一边成立、另一边不成立。
 */

/** `process.kill(pid, 0)`：ESRCH = 没了；EPERM = 在，但没权限探它。 */
export function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}
