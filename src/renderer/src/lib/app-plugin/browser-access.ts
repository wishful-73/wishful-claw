/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import { useChatStore } from '@renderer/stores/chat-store'
import { useAppPluginStore } from '@renderer/stores/app-plugin-store'
import { localPathToFileUrl } from '@renderer/lib/preview/local-target'
import { BROWSER_PLUGIN_ID } from './types'

export interface BrowserAccessDecision {
  allowed: boolean
  reason?: string
}

/**
 * 本地文件路径（磁盘绝对路径 / UNC / 相对路径）。
 *
 * 为什么得在归一化里先挡住：agent 给的「本地静态 html 地址」常是裸路径
 * （`D:\x\a.html`）。旧逻辑只看「像不像协议」，裸路径不匹配任何协议 ⇒ 被拼成
 * `https://D:\x\a.html`，面板直接报错 —— 以前就踩过这个坑。路径必须先变成
 * `file://`，而不是被当成主机名。
 */
const LOCAL_FILE_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\|\.{1,2}[\\/])/

/**
 * 不带 `//` 的本地类协议：`about:blank`、`data:text/html,…`、`file:/c:/a.html`。
 *
 * 只列这几个而不列全部协议：判据是「它真的不是 `host:port`」，
 * 而不是「我认得这个协议名」—— 后者每多一个名字就多一次自己造规则的机会。
 */
const SCHEMELESS_PROTOCOL = /^(?:file|about|data|blob|view-source|chrome|edge):/i

/**
 * `localhost:5273` / `example.com:8080/a` —— 冒号后面是**端口**，不是协议名。
 *
 * 旧判据 `/^[a-z][a-z0-9+.-]*:/` 两者都命中，于是 `localhost` 被当成协议，
 * 不补 scheme，`new URL()` 拿到的 `hostname` 是空串，访问判定就直接判非法。
 */
const HOST_WITH_PORT = /^(\[[^\]]+\]|[^\s/?#:]+):(\d+)(?:[/?#]|$)/

/**
 * 回环地址。只有它们用 `http`；其余沿用旧实现的 `https` 默认（不猜内网、不猜单段主机名）。
 */
function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase()
  return name === 'localhost' || name === '0.0.0.0' || name === '::1' || /^127\./.test(name)
}

/**
 * Keep explicit URL schemes intact (including local `file://` resources),
 * turn local paths into `file://`, and default only scheme-less input to a scheme.
 */
export function normalizeBrowserUrl(value: string): string {
  const url = value.trim()
  if (!url) return ''

  // 1) 显式 `scheme://`：原样（`https://x`、`file:///c:/a.html`、`myapp://open`）。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url
  // 2) 本地路径 → `file://`（复用旧实现既有规则，不在这里另造一套）。
  if (LOCAL_FILE_PATH.test(url)) return localPathToFileUrl(url)
  // 3) 不带 `//` 的本地类协议：原样。
  if (SCHEMELESS_PROTOCOL.test(url)) return url
  // 4) `host:port`：冒号后是端口，不是协议 —— 回环用 http，其余 https。
  const hostWithPort = HOST_WITH_PORT.exec(url)
  if (hostWithPort) {
    const host = hostWithPort[1].replace(/^\[|\]$/g, '')
    return `${isLoopbackHost(host) ? 'http' : 'https'}://${url}`
  }
  // 5) 其余照旧：补 https。
  return `https://${url}`
}

export function normalizeBrowserDomainEntry(value: string): string | null {
  let candidate = value.trim().toLowerCase()
  if (!candidate) return null
  if (candidate.startsWith('*.')) candidate = candidate.slice(2)
  if (candidate.startsWith('.')) candidate = candidate.slice(1)

  try {
    const parsed = new URL(candidate.includes('://') ? candidate : `https://${candidate}`)
    candidate = parsed.hostname
  } catch {
    candidate = candidate.split(/[/?#]/)[0]
  }

  candidate = candidate.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '')
  if (!candidate) return null

  const colonIndex = candidate.indexOf(':')
  if (colonIndex > -1 && candidate.indexOf(':', colonIndex + 1) === -1) {
    candidate = candidate.slice(0, colonIndex)
  }

  return candidate || null
}

export function parseBrowserDomainList(value: string): string[] {
  const seen = new Set<string>()
  const domains: string[] = []

  for (const item of value.split(/[\n,，;；]+/)) {
    const normalized = normalizeBrowserDomainEntry(item)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    domains.push(normalized)
  }

  return domains
}

function getHostname(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
}

function domainMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

export function getBrowserAccessDecision(rawUrl: string): BrowserAccessDecision {
  // 先归一化再判（T-410 续）。
  //
  // 判据用的是 `new URL()` 的 hostname，而 `localhost:5273` 这种写法能解析成
  // 「协议名为 localhost」的 URL、hostname 是空串 —— 旧代码就在这里把用户
  // 真正想访问的地址判成了非法。store 里存着的已提交地址可能是旧值，所以宽容
  // 必须放在**判定入口**，不能只放在输入框那里。
  const url = normalizeBrowserUrl(rawUrl) || rawUrl

  let protocol: string | null = null
  try {
    protocol = new URL(url).protocol
  } catch {
    protocol = null
  }

  // Local resources (file://, about:, data:) have no network host — domain
  // allow/block rules don't apply, so let them through.
  if (protocol === 'file:' || protocol === 'about:' || protocol === 'data:') {
    return { allowed: true }
  }

  const hostname = getHostname(url)
  if (!hostname) {
    return { allowed: false, reason: `Invalid browser URL: ${url}` }
  }

  const activeProjectId = useChatStore.getState().activeProjectId
  const plugin = useAppPluginStore.getState().getPlugin(BROWSER_PLUGIN_ID, activeProjectId)
  const allowedDomains = (plugin?.browserAllowedDomains ?? [])
    .map(normalizeBrowserDomainEntry)
    .filter((domain): domain is string => Boolean(domain))
  const blockedDomains = (plugin?.browserBlockedDomains ?? [])
    .map(normalizeBrowserDomainEntry)
    .filter((domain): domain is string => Boolean(domain))
  const blockedMatch = blockedDomains.find((domain) => domainMatches(hostname, domain))

  if (blockedMatch) {
    return {
      allowed: false,
      reason: `Navigation to ${hostname} is blocked by the browser plugin rule "${blockedMatch}".`
    }
  }

  if (allowedDomains.length > 0) {
    const allowedMatch = allowedDomains.some((domain) => domainMatches(hostname, domain))
    if (!allowedMatch) {
      return {
        allowed: false,
        reason: `Navigation to ${hostname} is not in the browser plugin allow list.`
      }
    }
  }

  return { allowed: true }
}
