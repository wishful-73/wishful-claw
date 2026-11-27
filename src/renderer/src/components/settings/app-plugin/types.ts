import type { BrowserUserDataSource } from '../../../../../shared/browser-plugin'

export interface BrowserEmulationStatus {
  reuseEnabled: boolean
  browserUserDataSource: BrowserUserDataSource
  browserName: string | null
  browserProfilePath: string | null
  browserProfileDisplayName: string | null
  usingDetectedBrowserProfile: boolean
  userAgent: string
  acceptLanguages: string
  browserSessionStoragePath: string | null
}
