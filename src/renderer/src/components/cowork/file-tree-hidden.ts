/**
 * T-362 · 文件树的两条可见性规则（纯函数，无 React，方便单测）
 *
 * 分界线只有一条：**名字是不是以 `.` 开头**。
 *
 *   1. 以 `.` 开头 ⇒ 「隐藏」，由面板顶部的「显示隐藏文件」勾选控制，默认不列。
 *      `.git` / `.vscode` / `.idea` / `.cache` / `.next` … 都走这条，勾上之后可以正常
 *      展开、右键、新建（以前它们被 IGNORED_DIRS 钉死成置灰不可点，点一下还会弹预览）。
 *   2. 不以 `.` 开头但**很贵**的目录（`node_modules` / `target` / `dist` …）⇒ 仍然
 *      留在 `IGNORED_DIRS` 里置灰、不展开。它们不是「隐藏」，是「列了也读不动」。
 *
 * 过滤只发生在渲染层的列表上，不动 `fs:list-dir` / `ssh:fs:list-dir` 的契约 ——
 * `project-archive-helpers.ts` 也在用同一个 IPC，那边要的是完整目录。
 */

export const IGNORED_DIRS = new Set([
  // 非隐藏、但列出来就是几百上千个子项 / 一次 `read_dir` 卡住界面的目录。
  // 注意：这里**只留不以 `.` 开头的名字**，.git 一类交给 `isHiddenName` 管。
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '__pycache__',
  'venv'
])

/** 以 `.` 开头 = 隐藏条目（文件和目录同等对待）。 */
export function isHiddenName(name: string): boolean {
  return name.startsWith('.')
}

/**
 * 按「显示隐藏文件」开关过滤一层目录列表。
 * `showHidden` 为真时原样返回；为假时丢掉所有以 `.` 开头的条目。
 */
export function filterHiddenEntries<T extends { name: string }>(
  entries: T[],
  showHidden: boolean
): T[] {
  if (showHidden) return entries
  return entries.filter((entry) => !isHiddenName(entry.name))
}
