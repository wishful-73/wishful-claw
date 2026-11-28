/**
 * `blockmap.mjs` 的类型声明。
 *
 * 与 `latest-manifest.d.mts` 同理：脚本是 ESM，TypeScript 不开 `allowJs` 时读不到类型，
 * 放一份相邻声明，`tests/blockmap` 才能在 `tsc --noEmit` 下直接 import 并检查。
 */

export declare const WINDOW: number
export declare const MIN_BLOCK: number
export declare const AVG_BLOCK: number
export declare const MAX_BLOCK: number
export declare const CHECKSUM_ALGORITHM: string

export declare function createTable(): Uint32Array

export declare function splitSizes(buffer: Uint8Array, table?: Uint32Array): number[]

export declare function blockChecksum(chunk: Uint8Array): string

export declare function buildBlockMap(buffer: Uint8Array, name?: string): {
  version: string
  files: Array<{
    name: string
    offset: number
    checksums: string[]
    sizes: number[]
  }>
}

export declare function renderBlockMap(buffer: Uint8Array, name?: string): Buffer
