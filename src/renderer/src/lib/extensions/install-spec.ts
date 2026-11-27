/**
 * 「要从哪儿装」的解析 —— 输入框里那一串到底该交给 `npm i` 的哪种形式。
 *
 * 为什么要有这一层：dsh 的插件安装入口是 `pnpm add <spec>`，spec 不只 npm 包名，还包括
 * GitHub 简写 / GitHub URL / SSH / tarball（`deepseek-harness/.agents/notes/implemented/architecture/
 * 2026-09-15-guided-plugin-installation.zh.md:13` 的四分类）。本仓的安装动作仍然交给 agent 跑
 * `npm i`（T-371 §四），所以这里只做两件事：认出这一串是什么、归一化成 npm 认得的写法。
 *
 * 归一化方向统一成 **`github:owner/repo`**：`npm i https://github.com/o/r` 能用，但
 * `github:` 前缀更短、也更贴近 dsh 自己的写法（它认「GitHub 简写」）。
 */

export type InstallSpecKind = 'npm' | 'github' | 'git' | 'tarball' | 'invalid'

/**
 * 解析不出来的原因。**只给码**，文案由调用方决定 —— T-488 之后唯一的使用方是
 * 市场页对 `OFFICIAL_MARKET_SPEC` 的自检（只关心 `invalid`），所以不再有统一文案表。
 */
export type InstallSpecProblem = 'empty' | 'local-path' | 'space' | 'bad'

export interface InstallSpec {
  kind: InstallSpecKind
  /** 交给 `npm i` 的原文（已归一化）。`invalid` 时是去掉首尾空白的原输入。 */
  spec: string
  /** 人看的名字：包名 / `owner/repo` / 压缩包文件名 / 原输入。 */
  label: string
  /** `github` 时可直接打开的仓库地址。 */
  repoUrl?: string
  /** 只有 `invalid` 才有。 */
  problem?: InstallSpecProblem
}

const GITHUB_URL = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/?#]+))?\/?(?:[?#](.*))?$/i
const SSH_GIT = /^git@([\w.-]+):([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/
const TARBALL = /\.(?:tgz|tar\.gz|tar)$/i
/** `@scope/name` 或 `name`，可带 `@version` / `@tag`。 */
const NPM_NAME = /^(?:@[\w.-]+\/)?[\w.-]+(?:@[^\s/]+)?$/

function invalid(raw: string, problem: InstallSpecProblem): InstallSpec {
  return { kind: 'invalid', spec: raw, label: raw, problem }
}

function github(owner: string, repo: string, ref?: string): InstallSpec {
  const slug = `${owner}/${repo}`
  return {
    kind: 'github',
    spec: ref ? `github:${slug}#${ref}` : `github:${slug}`,
    label: slug,
    repoUrl: `https://github.com/${slug}`
  }
}

/**
 * 认出一串 spec。顺序是有意的：先排掉**看起来像路径**的（含空格、盘符、UNC、`./`），
 * 否则 `D:\my plugins\x` 会被当成「带空格的包名」，错误提示就对不上真实原因。
 */
export function parseInstallSpec(input: string): InstallSpec {
  const raw = input.trim()
  if (!raw) return invalid(raw, 'empty')

  // 本地目录：本仓已有「设置 → 插件 → 安装目录」（T-371 之前的入口），不在这里再开一条路
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || /^\.{1,2}[\\/]/.test(raw)) {
    return invalid(raw, 'local-path')
  }
  if (/\s/.test(raw)) return invalid(raw, 'space')

  // GitHub 简写：两段、没有 http/git 前缀。`@scope/pkg` 因首段不允许 `@` 不会落进来。
  if (/^[\w.-]+\/[\w.-]+$/.test(raw)) {
    const [owner, repo] = raw.split('/')
    return github(owner, repo)
  }

  const ghMatch = GITHUB_URL.exec(raw)
  if (ghMatch) {
    const ref = ghMatch[3] || ghMatch[4] || undefined
    return github(ghMatch[1], ghMatch[2], ref)
  }

  const sshMatch = SSH_GIT.exec(raw)
  if (sshMatch && /github\.com$/i.test(sshMatch[1])) {
    const [owner, repo] = sshMatch[2].split('/')
    return github(owner, repo)
  }

  if (/^github:/i.test(raw)) {
    const rest = raw.slice('github:'.length)
    const [slug, ref] = rest.split('#')
    const [owner, repo] = slug.split('/')
    if (owner && repo) return github(owner, repo, ref)
    return invalid(raw, 'bad')
  }

  // tarball 要在「其它 https」之前判：`https://…/x.tgz` 不是 git 地址
  if (/^https?:\/\//i.test(raw)) {
    if (TARBALL.test(raw.replace(/[?#].*$/, ''))) {
      return { kind: 'tarball', spec: raw, label: raw.split('/').pop() ?? raw }
    }
    return { kind: 'git', spec: raw, label: raw }
  }

  if (/^git[+@]|^git:\/\//i.test(raw)) {
    return { kind: 'git', spec: raw, label: raw }
  }

  if (NPM_NAME.test(raw) && raw.length <= 214) {
    return { kind: 'npm', spec: raw, label: raw }
  }

  return invalid(raw, 'bad')
}

/** 这串 spec 交给 `npm i` 的实际命令行（面板里原样展示，用户能核对）。 */
export function installCommand(spec: InstallSpec): string {
  return `npm i ${spec.spec}`
}
