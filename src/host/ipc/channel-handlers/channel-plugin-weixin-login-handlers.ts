/**
 * 微信扫码登录的两条 IPC（login-start / login-wait）。
 *
 * 从 channel-plugin-handlers.ts 拆出来的（T-238）。拆的理由：登录是一次性的
 * 有状态会话（拿 qrcode → 轮询等扫码 → 返回 sessionKey），与插件实例的 CRUD
 * 没有任何共享状态；两者混在一起时，改登录超时要在 CRUD 里翻半天。
 */

import {
  registerChannelMessagePackHandler,
  normalizeQrDisplayUrl
} from './channel-handler-utils'
import {
  startWeixinLoginWithQr,
  waitForWeixinLogin,
  DEFAULT_WEIXIN_BASE_URL
} from '../../channels/providers/weixin/weixin-login'

export function registerPluginWeixinLoginHandlers(): void {
  // Weixin QR login
  registerChannelMessagePackHandler<{
    pluginId: string
    baseUrl?: string
    routeTag?: string
    accountId?: string
    force?: boolean
  }>('plugin:weixin:login-start', async (args) => {
    try {
      const result = await startWeixinLoginWithQr({
        accountId: args.accountId,
        apiBaseUrl: args.baseUrl || DEFAULT_WEIXIN_BASE_URL,
        routeTag: args.routeTag,
        force: args.force
      })
      return {
        qrDataUrl: await normalizeQrDisplayUrl(
          result.qrcodeUrl,
          args.baseUrl || DEFAULT_WEIXIN_BASE_URL
        ),
        qrUrl: result.qrcodeUrl,
        message: result.message,
        sessionKey: result.sessionKey
      }
    } catch (err) {
      return {
        message: err instanceof Error ? err.message : String(err),
        sessionKey: args.accountId || ''
      }
    }
  })

  registerChannelMessagePackHandler<{
    pluginId: string
    baseUrl?: string
    routeTag?: string
    sessionKey: string
    timeoutMs?: number
  }>('plugin:weixin:login-wait', async (args) => {
    try {
      return await waitForWeixinLogin({
        sessionKey: args.sessionKey,
        apiBaseUrl: args.baseUrl || DEFAULT_WEIXIN_BASE_URL,
        routeTag: args.routeTag,
        timeoutMs: args.timeoutMs
      })
    } catch (err) {
      return {
        connected: false,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  })
}
