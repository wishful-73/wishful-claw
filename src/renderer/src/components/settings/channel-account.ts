/*
 * The account identifier a channel's collapsed row shows.
 *
 * This is the whole reason the row exists: after the first setup you come back to this
 * page to check "which account is this bound to, and is it running?" — that must be
 * readable without opening anything.
 *
 * Only non-secret fields are eligible. Tokens and secrets are deliberately absent: the
 * collapsed row is visible at a glance and gets screenshotted.
 */

/** Structural type so this stays free of store and React imports. */
export interface ChannelLike {
  type: string
  config: Record<string, string>
}

export function channelAccountLabel(channel: ChannelLike): string | null {
  const cfg = channel.config ?? {}
  const pick = (value: string | undefined): string | null => value?.trim() || null

  // T-602：只剩微信 / QQ / 飞书三个渠道。
  switch (channel.type) {
    case 'feishu-bot':
      return pick(cfg.appId)
    case 'qq-bot':
      return pick(cfg.appId)
    case 'weixin-official':
      return pick(cfg.accountId)
    default:
      return null
  }
}
