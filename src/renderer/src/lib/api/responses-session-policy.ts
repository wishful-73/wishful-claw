/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import type { ProviderConfig } from './types'

export const RESPONSES_SESSION_SCOPE_SIDECAR_TEXT_REQUEST = 'sidecar-text-request'

export function withAuxiliaryResponsesRequestPolicy(
  config: ProviderConfig,
  scope: string
): ProviderConfig {
  if (config.type !== 'openai-responses') {
    return config
  }

  return {
    ...config,
    responsesSessionScope: scope,
    websocketMode: 'disabled'
  }
}
