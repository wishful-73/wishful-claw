import { useProviderStore } from '@renderer/stores/provider-store'
import type { AIProvider, OAuthConfig, ProviderOAuthAccount } from '@renderer/lib/api/types'

export const REFRESH_SKEW_MS = 2 * 60 * 1000

export function getProviderById(providerId: string): AIProvider | null {
  const providers = useProviderStore.getState().providers
  return providers.find((p: any) => p.id === providerId) ?? null
}

export function resolveOAuthConfig(provider: AIProvider): OAuthConfig | null {
  if (provider.oauthConfig?.authorizeUrl && provider.oauthConfig?.tokenUrl)
    return provider.oauthConfig
  return provider.oauthConfig ?? null
}

export function setProviderAuth(providerId: string, patch: Partial<AIProvider>): void {
  useProviderStore.getState().updateProvider(providerId, patch)
}

/** Decide if an account should be considered rate-limited right now. Self-heals when resetAt elapses. */
export function isAccountRateLimited(account: ProviderOAuthAccount): boolean {
  if (!account.rateLimit) return false
  if (account.rateLimit.resetAt <= Date.now()) return false
  return true
}

export function getAccountsArray(provider: AIProvider): ProviderOAuthAccount[] {
  return provider.oauthAccounts ?? []
}

export function findAccountById(
  provider: AIProvider,
  accountId: string | undefined
): ProviderOAuthAccount | undefined {
  if (!accountId) return undefined
  return getAccountsArray(provider).find((a) => a.id === accountId)
}

/**
 * Pick the next account to use for a provider.
 *   1. Sweep: remove rateLimit markers whose resetAt has elapsed.
 *   2. Prefer the currently active account if it's usable.
 *   3. Otherwise walk the list in order and return the first non-rate-limited entry.
 *   4. If all are rate-limited, return the one with the earliest resetAt (best-effort retry).
 *   5. If the list is empty, return null.
 *
 * Returns {account, accountsChanged, nextAccounts} so callers can persist the swept state.
 */
export function pickUsableAccount(provider: AIProvider): {
  account: ProviderOAuthAccount | null
  nextAccounts: ProviderOAuthAccount[]
  changed: boolean
} {
  const accounts = getAccountsArray(provider)
  if (accounts.length === 0) {
    return { account: null, nextAccounts: accounts, changed: false }
  }

  const now = Date.now()
  let changed = false
  const swept: ProviderOAuthAccount[] = accounts.map((acc) => {
    if (acc.rateLimit && acc.rateLimit.resetAt <= now) {
      changed = true
      const { rateLimit: _rl, ...rest } = acc
      return rest as ProviderOAuthAccount
    }
    return acc
  })

  const activeId = provider.activeAccountId
  if (activeId) {
    const active = swept.find((a) => a.id === activeId)
    if (active && !isAccountRateLimited(active)) {
      return { account: active, nextAccounts: swept, changed }
    }
  }

  const firstUsable = swept.find((a) => !isAccountRateLimited(a))
  if (firstUsable) {
    return { account: firstUsable, nextAccounts: swept, changed }
  }

  const earliest = [...swept].sort(
    (a, b) => (a.rateLimit?.resetAt ?? 0) - (b.rateLimit?.resetAt ?? 0)
  )[0]
  return { account: earliest ?? null, nextAccounts: swept, changed }
}
