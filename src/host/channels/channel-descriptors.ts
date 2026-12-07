/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import type { ChannelProviderDescriptor } from './channel-types'

// T-602 之后只留三个渠道，`wsRelayField`（给「没有原生 WS 的平台」用的中继地址）随之无人使用，已删。

const COMMON_PLUGIN_TOOLS = [
  'ChannelSendImage',
  'ChannelSendFile',
  'PluginSendMessage',
  'PluginReplyMessage',
  'PluginGetGroupMessages',
  'PluginListGroups',
  'PluginSummarizeGroup',
  'PluginGetCurrentChatMessages'
]

const FEISHU_PLUGIN_TOOLS = [
  ...COMMON_PLUGIN_TOOLS,
  'FeishuSendImage',
  'FeishuSendFile',
  'FeishuListChatMembers',
  'FeishuAtMember',
  'FeishuSendUrgent',
  'FeishuBitableListApps',
  'FeishuBitableListTables',
  'FeishuBitableListFields',
  'FeishuBitableGetRecords',
  'FeishuBitableCreateRecords',
  'FeishuBitableUpdateRecords',
  'FeishuBitableDeleteRecords'
]

const WEIXIN_PLUGIN_TOOLS = [...COMMON_PLUGIN_TOOLS, 'WeixinSendImage', 'WeixinSendFile']

/** Built-in channel provider descriptors */
export const CHANNEL_PROVIDERS: ChannelProviderDescriptor[] = [
  // ── China ──
  {
    type: 'weixin-official',
    displayName: '微信',
    description: 'channel.provider.weixin.desc',
    icon: 'wechat',
    builtin: true,
    tools: WEIXIN_PLUGIN_TOOLS,
    configSchema: [
      {
        key: 'baseUrl',
        label: 'channel.weixin.baseUrl',
        type: 'text',
        required: false,
        placeholder: 'https://ilinkai.weixin.qq.com'
      },
      {
        key: 'routeTag',
        label: 'channel.weixin.routeTag',
        type: 'text',
        required: false,
        placeholder: 'channel.weixin.routeTagPlaceholder'
      },
      {
        key: 'token',
        label: 'channel.weixin.token',
        type: 'secret',
        required: false
      },
      {
        key: 'accountId',
        label: 'channel.weixin.accountId',
        type: 'text',
        required: false
      },
      {
        key: 'userId',
        label: 'channel.weixin.userId',
        type: 'text',
        required: false
      }
    ]
  },
  {
    type: 'feishu-bot',
    displayName: '飞书',
    description: 'channel.provider.feishu.desc',
    icon: 'feishu',
    builtin: true,
    tools: FEISHU_PLUGIN_TOOLS,
    configSchema: [
      {
        key: 'appId',
        label: 'channel.feishu.appId',
        type: 'text',
        required: true,
        placeholder: 'cli_xxxxx'
      },
      {
        key: 'appSecret',
        label: 'channel.feishu.appSecret',
        type: 'secret',
        required: true
      }
    ]
  },
  {
    type: 'qq-bot',
    displayName: 'QQ 机器人',
    description: 'channel.provider.qq.desc',
    icon: 'qq',
    builtin: true,
    tools: COMMON_PLUGIN_TOOLS,
    configSchema: [
      {
        key: 'appId',
        label: 'channel.qq.appId',
        type: 'text',
        required: true
      },
      {
        key: 'clientSecret',
        label: 'channel.qq.clientSecret',
        type: 'secret',
        required: true
      },
      {
        key: 'useSandbox',
        label: 'channel.qq.useSandbox',
        type: 'text',
        placeholder: 'true / false'
      },
      {
        key: 'markdownSupport',
        label: 'channel.qq.markdownSupport',
        type: 'text',
        placeholder: 'true / false'
      }
    ]
  },
]

// T-602：钉钉 / 企业微信 / Telegram / Discord / WhatsApp 已整体下线（连 provider 实现一起删），
// 只保留微信、QQ、飞书。壳侧 `src/tauri/src/channel/providers.rs` 是同一份元数据的副本，必须同步。
