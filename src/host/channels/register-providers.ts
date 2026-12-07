/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import type { ChannelManager } from './channel-manager'

/** Register lazy factories without parsing optional provider SDKs on every app startup. */
export function registerBuiltInChannelProviders(channelManager: ChannelManager): void {
  channelManager.registerFactory('feishu-bot', async (instance, notify) => {
    const { createFeishuService } = await import('./providers/feishu/feishu-service')
    return createFeishuService(instance, notify)
  })

  // T-602：钉钉 / 企业微信 / Telegram / Discord / WhatsApp 的工厂已随 provider 实现一起删除。
  // 描述符（壳侧 `providers.rs` + 本仓 `channel-descriptors.ts`）同步收缩到三条。

  channelManager.registerFactory('qq-bot', async (instance, notify) => {
    const [{ createQQService }, { parseQQWsMessage }] = await Promise.all([
      import('./providers/qq/qq-service'),
      import('./providers/qq/parse-ws-message')
    ])
    channelManager.registerParser('qq-bot', parseQQWsMessage)
    return createQQService(instance, notify)
  })

  channelManager.registerFactory('weixin-official', async (instance, notify) => {
    const { createWeixinService } = await import('./providers/weixin/weixin-service')
    return createWeixinService(instance, notify)
  })
}
