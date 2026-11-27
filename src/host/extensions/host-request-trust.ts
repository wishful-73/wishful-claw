/**
 * T-466：把「宿主代发的内部请求」与「浏览器打过来的请求」分开。
 *
 * ## 问题
 *
 * 插件的 host 半普遍照 dsh 的写法给每条 Web 路由自己把门：
 *
 * ```js
 * const rejection = connection.requestRejection({ headers: req.headers })
 * if (rejection) return json(res, rejection, { error: '未授权' })
 * ```
 *
 * 上游那道门查两件事：Host/Origin（防 DNS rebinding / 跨站）和**浏览器登录凭证**
 * （`browser-auth.ts`：只认本进程激活时签发的、未过期的 cookie）。
 *
 * 我们的请求不是浏览器发的 —— 渲染层 `fetch('/dsh-media-desk/…')` 经
 * `extension-js/http` 走到 `dispatchPluginHttp`，由宿主进程**代发**并合成 req。
 * `host` 我们硬塞成 `127.0.0.1`，第一道门能过；第二道门必然过不了 ——
 * 我们从没签发过浏览器 cookie，也没打算让插件路由对**局域网 / 任意网页**开放。
 *
 * 结果就是面板上一句「工作台加载失败：未授权」，而请求本身是我们的内部调用。
 *
 * ## 做法
 *
 * 宿主代发时盖一个只有本进程知道的 header（随机 token，只活在 sidecar 内存里），
 * 再给插件的 `connection` 套一层只改这一个方法的 Proxy：带标记 ⇒ 放行（返回
 * `undefined`），不带 ⇒ **原样交给上游判**。
 *
 * 两件事都不能省：
 * - 标记必须在本进程内随机生成，外部网页猜不到，也就伪造不出来；
 * - 不带标记的请求仍走上游那道门，插件将来真起 HTTP 监听、把路由暴露给浏览器时，
 *   防线还在。
 */

import { randomBytes } from 'node:crypto'

/** 宿主内部请求标记的 header 名。小写：插件与 `node:http` 都按小写读。 */
export const HOST_REQUEST_HEADER = 'x-wishful-host-request'

let token: string | undefined

/** 进程级 token，首次用到时生成。重启即换，不落盘。 */
function hostToken(): string {
  if (token === undefined) token = randomBytes(24).toString('base64url')
  return token
}

/**
 * 给一条宿主代发的请求盖标记。
 *
 * 标记**最后**写：调用方（渲染层）传什么同名 header 都盖不过它，否则插件前端
 * 自己带一个猜的标记就能绕过门。
 */
export function stampHostRequest(headers: Record<string, string> | undefined): Record<string, string> {
  return { ...(headers ?? {}), [HOST_REQUEST_HEADER]: hostToken() }
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  if (typeof headers !== 'object' || headers === null) return undefined
  const value = (headers as Record<string, unknown>)[name]
  if (typeof value === 'string') return value
  // `node:http` 给的是 `string[]`；只看第一项，语义与上游 `header()` 一致。
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

/** 这条请求是不是宿主自己代发的。 */
export function isHostRequest(headers: unknown): boolean {
  return readHeader(headers, HOST_REQUEST_HEADER) === hostToken()
}

const TRUST_KEYS = ['requestRejection'] as const
/** 打过补丁的实例。 */
const wrappedOnce = new WeakSet<object>()

/**
 * 把 `connection.requestRejection` 换成「带宿主标记就放行」的版本。
 *
 * ## 为什么是**就地补丁**，不是 Proxy
 *
 * 第一版用 Proxy 包了一层再 `ctx.provide('connection', proxy)`，真机仍回 401 ——
 * cordis 的服务表里那个名字不是我们说了算（vendor 包自己也 provide 同名服务），
 * 插件 `ctx.get('connection')` 拿到的仍是原实例，包了等于没包。
 *
 * 补丁打在实例自己身上就没这个问题：全进程就这么一份 connection（T-442），
 * 谁拿到它都读到同一个 `requestRejection`。拿不到写权限（冻结 / 只读）时退回 Proxy，
 * 并把这个实例记下，下次也改走 Proxy。
 *
 * 幂等：同一个实例只补一次。
 */
export function trustHostRequests<T>(connection: T): T {
  if (typeof connection !== 'object' || connection === null) return connection
  const target = connection as unknown as Record<string, unknown>
  const original = target.requestRejection
  if (typeof original !== 'function') return connection
  if (wrappedOnce.has(connection as object)) return connection

  const rejection = (...args: unknown[]): unknown => {
    const request = args[0] as { headers?: unknown } | undefined
    if (isHostRequest(request?.headers)) return undefined
    return (original as (...inner: unknown[]) => unknown).apply(connection, args)
  }

  try {
    target[TRUST_KEYS[0]] = rejection
    wrappedOnce.add(connection as object)
    return connection
  } catch {
    // 冻结 / 只读属性：只能在外层套一层，调用方必须用**返回值**去 provide。
  }

  const wrapper = new Proxy(connection as object, {
    get(obj, property, receiver) {
      if (property === TRUST_KEYS[0]) return rejection
      const value = Reflect.get(obj, property, receiver)
      return typeof value === 'function' ? (value as (...inner: unknown[]) => unknown).bind(obj) : value
    }
  })
  wrappedOnce.add(wrapper)
  return wrapper as T
}
