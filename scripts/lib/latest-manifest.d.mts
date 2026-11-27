/**
 * `latest-manifest.mjs` 的类型声明。
 *
 * 脚本本身是 ESM（`.mjs`），TypeScript 不开 `allowJs` 时读不到它的类型；
 * 放一份相邻的 `.d.mts`，`tests/latest-manifest` 就能在 `tsc --noEmit` 下
 * 直接 import 并做类型检查，不用把 `scripts/` 整个纳入 tsconfig。
 */

export declare function installerDigest(filePath: string): Promise<{
  sha512: string
  size: number
}>

export declare function renderLatestManifest(input: {
  version: string
  url: string
  sha512: string
  size: number
  releaseDate?: string
  releaseNotesFile?: string
}): string
