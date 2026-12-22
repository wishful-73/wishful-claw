import { getProviderById, setProviderAuth, REFRESH_SKEW_MS } from './provider-auth-utils'
import type { AIProvider, ProviderOAuthAccount, OAuthToken } from '@renderer/lib/api/types'
import { clearCopilotQuota, isCopilotProvider, resolveCopilotApiKey, syncCopilotQuota, exchangeCopilotToken } from './copilot'

export function buildOAuthProviderPatch(provider: AIProvider, token: OAuthToken): Partial<AIProvider> {
  const apiKey = getProviderApiKey(provider, token)
  const patch: Partial<AIProvider> = {
    authMode: 'oauth',
    oauth: token,
    apiKey
  }
  if (isCopilotProvider(provider) && token.copilotApiUrl) {
    patch.baseUrl = token.copilotApiUrl
  }
  return patch
}

/**
 * Build a provider patch that: replaces the accounts array, updates activeAccountId,
 * and projects the active account's token into the top-level oauth/apiKey/baseUrl fields
 * so provider consumers see the current account transparently.
 */
export function buildAccountProjectionPatch(
  provider: AIProvider,
  accounts: ProviderOAuthAccount[],
  activeAccountId: string
): Partial<AIProvider> {
  const active = accounts.find((a) => a.id === activeAccountId)
  const patch: Partial<AIProvider> = {
    authMode: 'oauth',
    oauthAccounts: accounts,
    activeAccountId
  }
  if (active) {
    patch.oauth = active.oauth
    patch.apiKey = getProviderApiKey(provider, active.oauth)
    if (isCopilotProvider(provider) && active.oauth.copilotApiUrl) {
      patch.baseUrl = active.oauth.copilotApiUrl
    }
  } else {
    patch.oauth = undefined
    patch.apiKey = ''
  }
  return patch
}

export function upsertAccountInList(
  accounts: ProviderOAuthAccount[],
  account: ProviderOAuthAccount
): ProviderOAuthAccount[] {
  const idx = accounts.findIndex((a) => a.id === account.id)
  if (idx >= 0) {
    const next = accounts.slice()
    next[idx] = account
    return next
  }
  return [...accounts, account]
}

function getProviderApiKey(provider: AIProvider, token: OAuthToken): string {
  return isCopilotProvider(provider) ? resolveCopilotApiKey(token) : token.accessToken
}

export async function finalizeOAuthToken(provider: AIProvider, token: OAuthToken): Promise<OAuthToken> {
  if (!isCopilotProvider(provider)) {
    return token
  }
  const next =
    token.copilotAccessToken &&
    token.copilotExpiresAt &&
    token.copilotExpiresAt - Date.now() > REFRESH_SKEW_MS
      ? token
      : await exchangeCopilotToken(provider, token)
  syncCopilotQuota(provider, next)
  return next
}

/** Disconnect ALL OAuth accounts for this provider (legacy "disconnect OAuth" button). */
export function disconnectProviderOAuth(providerId: string): void {
  const provider = getProviderById(providerId)
  if (provider && isCopilotProvider(provider)) {
    clearCopilotQuota(provider)
  }
  setProviderAuth(providerId, {
    oauth: undefined,
    apiKey: '',
    oauthAccounts: [],
    activeAccountId: undefined
  })
}


// Import/export account functions extracted to provider-auth-accounts.ts
export {
  refreshProviderOAuth,
  ensureProviderAuthReady,
} from './provider-auth-accounts'
