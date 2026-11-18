/*
 * 「这一串到底要装什么」—— 插件安装的唯一判定处（T-389 刀 1）。
 *
 * 为什么要有它：安装的输入来自三个地方（市场条目的 npm 名 / 市场条目的 repo / 用户手打），
 * 形状有 registry 包名、本地目录、git 仓库、tarball 四种。判定散在渲染端和 host 端两处，
 * 就会出现「面板说能装、安装器说不是这个形状」的分裂。
 *
 * 移植自 `deepseek-harness/packages/boot/plugin-manager/src/install-spec.ts`（dsh 的实现），
 * 去掉 dsh 专有的错误类型与出口，保留全部判定规则与拒绝理由 —— 理由要原样给人看，
 * 因为「拒绝」比「装错了」便宜得多。
 */

import { isAbsolute, basename } from 'node:path'

/** 四种形态，与 pnpm 自己的词汇一致。 */
export type InstallSpecKind = 'registry' | 'path' | 'git' | 'tarball'

/** npm 上的包名（可带 scope），可能有版本范围。 */
export interface RegistryInstallSpec {
  kind: 'registry'
  /** 原样（已 trim）的 spec。 */
  spec: string
  /** 包名（不含版本）。 */
  name: string
  /** `@` 之后的部分；没有版本时为 undefined。 */
  range?: string
}

/** 磁盘上的目录。 */
export interface PathInstallSpec {
  kind: 'path'
  spec: string
  path: string
}

/** 磁盘上或 HTTP 上的 tarball。 */
export interface TarballInstallSpec {
  kind: 'tarball'
  spec: string
  path?: string
  host?: string
}

/** git 仓库：简写、git URL、托管站 URL 都归这一类。 */
export interface GitInstallSpec {
  kind: 'git'
  spec: string
  host: string
}

export type ParsedInstallSpec =
  | RegistryInstallSpec
  | PathInstallSpec
  | TarballInstallSpec
  | GitInstallSpec

/** 一个 pnpm 与 registry 都不接受的 spec。`reason` 是给人看的一句话。 */
export class InvalidInstallSpecError extends Error {
  constructor(
    readonly spec: string,
    readonly reason: string
  ) {
    super(`插件安装：${reason}：${spec}`)
    this.name = 'InvalidInstallSpecError'
  }
}

/** pnpm 认的 git 宿主简写。 */
const GIT_SHORTHAND = /^(?:github|gitlab|bitbucket|gist):/i
/** `git://`、`git+https://`、`git@host:` 三种写法。 */
const GIT_URL = /^git(?:\+[a-z]+)?:\/\/|^git@[^:]+:/i
/** 托管站的仓库页 URL（`https://host/owner/repo[.git][#ref]`）。 */
const HOSTED_REPOSITORY_URL = /^https?:\/\/[^/]+\/[^/]+\/[^/#]+(?:\.git)?(?:#.*)?$/i
/** 简写对应的宿主。 */
const GIT_SHORTHAND_HOSTS: Readonly<Record<string, string>> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
  gist: 'gist.github.com'
}
/** tarball：`.tgz` / `.tar.gz`，可带 `#` 片段。 */
const TARBALL_SPEC = /\.(?:tgz|tar\.gz)(?:#.*)?$/i
/** npm 认的包名：全小写 URL 安全段，可选 scope，不以点或下划线开头。 */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const PACKAGE_NAME_MAX_LENGTH = 214

function invalid(spec: string, reason: string): InvalidInstallSpecError {
  return new InvalidInstallSpecError(spec, reason)
}

/** git spec 的宿主：简写查表、`git@host:` 取 host、URL 取 host（含端口）。 */
function gitHost(spec: string): string {
  const shorthand = /^([a-z]+):/i.exec(spec)?.[1]?.toLowerCase()
  if (shorthand !== undefined && Object.hasOwn(GIT_SHORTHAND_HOSTS, shorthand)) {
    return GIT_SHORTHAND_HOSTS[shorthand] as string
  }
  const scp = /^git@([^:]+):/i.exec(spec)?.[1]
  if (scp !== undefined) return scp.toLowerCase()
  return new URL(spec.replace(/^git\+/i, '')).host
}

/**
 * 把一串输入读成一个 spec。
 *
 * 本地路径必须是**绝对**路径：相对路径会按进程 cwd 解析，而 cwd 与用户想装的那个目录无关，
 * 结果是「装上了但装错了」。宁可拒绝。
 */
export function parseInstallSpec(raw: string): ParsedInstallSpec {
  const spec = raw.trim()
  if (spec === '') throw invalid(spec, '不能为空')

  const path = spec.replace(/^(?:file|link):/, '')
  if (path !== spec || isAbsolute(path)) {
    if (!isAbsolute(path)) throw invalid(spec, '本地路径必须是绝对路径')
    return TARBALL_SPEC.test(path) ? { kind: 'tarball', spec, path } : { kind: 'path', spec, path }
  }
  if (/^\.{1,2}(?:[\\/]|$)/.test(spec)) throw invalid(spec, '本地路径必须是绝对路径')

  const git = GIT_SHORTHAND.test(spec) || GIT_URL.test(spec) || HOSTED_REPOSITORY_URL.test(spec)
  if (git && !TARBALL_SPEC.test(spec)) return { kind: 'git', spec, host: gitHost(spec) }

  if (/^https?:\/\//i.test(spec)) {
    if (TARBALL_SPEC.test(spec)) return { kind: 'tarball', spec, host: new URL(spec).host }
    throw invalid(spec, 'URL 必须指向 git 仓库或 tarball')
  }

  const at = spec.indexOf('@', 1)
  const name = at === -1 ? spec : spec.slice(0, at)
  const range = at === -1 ? undefined : spec.slice(at + 1)
  if (name.length > PACKAGE_NAME_MAX_LENGTH || !PACKAGE_NAME.test(name)) {
    throw invalid(spec, '不是 registry 能接受的包名')
  }
  if (range === '') throw invalid(spec, '`@` 后面不能没有版本')
  return range === undefined ? { kind: 'registry', spec, name } : { kind: 'registry', spec, name, range }
}

/** 目录名与插件 id 里不允许出现的字符，统一折成 `-`。 */
function slug(value: string): string {
  return value
    .replace(/^@/, '')
    .replace(/[/\\]+/g, '-')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .toLowerCase()
}

/**
 * 装进哪个目录（同时也是插件 id）。
 *
 * 同一份 spec 必须永远算出同一个 id —— 否则「重装一次」会变成「装了两个」。
 * git 与 tarball 没有权威包名（要等抓下来才知道），所以先用 spec 的末段做临时 id；
 * 安装器拿到包的真实 `package.json.name` 之后可以改名，但**改动要落在同一次安装里**。
 */
export function extensionIdForSpec(spec: ParsedInstallSpec): string {
  switch (spec.kind) {
    case 'registry':
      return slug(spec.name)
    case 'path':
      return slug(basename(spec.path))
    case 'tarball': {
      const source = spec.path ?? spec.spec
      return slug(basename(source).replace(TARBALL_SPEC, ''))
    }
    case 'git': {
      const tail = spec.spec
        .replace(/^[a-z]+:\/\//i, '')
        .replace(/^git@[^:]+:/i, '')
        .replace(/^[a-z]+:/i, '')
        .replace(/[?#].*$/, '')
        .replace(/\.git$/i, '')
      const parts = tail.split(/[/:]/).filter(Boolean)
      // 托管站的仓库地址末段是仓库名，前一段是 owner；简写 `github:o/r` 同理。
      const last = parts.slice(-2).join('-')
      return slug(last === '' ? tail : last)
    }
  }
}
