/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import { useChatStore } from '@renderer/stores/chat-store'
import { useAppPluginStore } from '@renderer/stores/app-plugin-store'
import { BROWSER_PLUGIN_ID } from './types'

export interface BrowserAccessDecision {
  allowed: boolean
  reason?: string
}

/**
 * 显式协议白名单。
 *
 * 为什么不是「长得像 scheme 就当 scheme」：`localhost:5273` 完全符合
 * `^[a-z][a-z0-9+.-]*:` —— 冒号前那截 `localhost` 被当成协议名，于是不补
 * `https://`，`new URL('localhost:5273')` 得到的 `hostname` 是空串，
 * `getBrowserAccessDecision` 就判「非法 URL」。用户看到的是浏览器面板里一张
 * 我们自己画的错误页（`Invalid browser URL: localhost:5273 (-10)`），
 * 而 agent 那边拿到的是一张卡死的截图 —— 这就是 T-410 里一直当成
 * 「端口活着但页面不 finish」的那个「C 类地址」，其实它一次都没发出过导航。
 */
const EXPLICIT_SCHEMES = new Set([
  'http',
  'https',
  'file',
  'about',
  'data',
  'blob',
  'view-source',
  'chrome',
  'edge',
  'ftp',
  'ws',
  'wss'
])

/** 取 URL authority 里的主机名（去 userinfo、去端口、去方括号）。 */
function authorityHost(value: string): string {
  const authority = value.split(/[/?#]/)[0] ?? ''
  const at = authority.lastIndexOf('@')
  const hostPort = at > -1 ? authority.slice(at + 1) : authority
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']')
    return close === -1 ? hostPort.slice(1) : hostPort.slice(1, close)
  }
  return hostPort.split(':')[0] ?? ''
}

/**
 * 本机 / 内网主机。对这些**默认走 http**：`localhost:5273` 是 dev server、
 * `192.168.x.x:8080` 是同事的路由器后台 —— 默认补 `https://` 会直接握手失败，
 * 而浏览器的惯例也是「单段主机名与回环地址用 http」。
 */
function isLocalishHost(host: string): boolean {
  const name = host.toLowerCase()
  if (!name) return false
  if (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local')) return true
  // 单段主机名（`intranet` / `nas` / `build-server`）—— 没有点就不是公网域名
  if (!name.includes('.') && !name.includes(':')) return true
  if (/^127\./.test(name)) return true
  if (name === '0.0.0.0' || name === '::1') return true
  if (/^10\./.test(name)) return true
  if (/^192\.168\./.test(name)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(name)) return true
  return false
}

/**
 * Keep explicit URL schemes intact (including local `file://` resources), and
 * default only scheme-less input to a scheme.
 */
export function normalizeBrowserUrl(value: string): string {
  const url = value.trim()
  if (!url) return ''

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(url)
  const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : null

  // 1) 认识的协议：原样返回（`https://x`、`file:///c:/a.html`、`about:blank`）。
  if (scheme && EXPLICIT_SCHEMES.has(scheme)) return url
  // 2) 不认识但显式写了 `://`：尊重用户（`myapp://open`），不瞎拼。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url

  // 3) 其余全是「没写协议」——包括 `localhost:5273` 这种冒号后是端口的。
  const hostPart = authorityHost(url)
  return `${isLocalishHost(hostPart) ? 'http' : 'https'}://${url}`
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
