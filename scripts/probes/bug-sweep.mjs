// 主仓 bug 类需求在本仓的落地状态 —— 第一轮筛（自动按关键词判据）
//
// 用法: node scripts/probes/bug-sweep.mjs [--full] [--main <主仓根>]
//
// 路径不硬编码：默认主仓 = 本仓的兄弟目录 `../wishful-claw`，
// 可用 --main 或环境变量 MAIN_REPO 覆盖。
//
// 与 bug-audit.mjs 的分工：
//   bug-audit.mjs  11 条手工判据（结论可靠，但覆盖面只有 11/38）
//   bug-sweep.mjs  全量 38 条机械初筛，输出「需要人工看」的短名单
//
// 机械判据只能排除「本仓根本没有这段代码」和「本仓明显已有对应实现」，
// 判不了「实现对了没有」—— 所以输出分三档，中间那档必须人去读代码。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const WORK = resolve(here, '..', '..')

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : null
}

const MAIN = resolve(argValue('--main') ?? process.env.MAIN_REPO ?? join(WORK, '..', 'wishful-claw'))

if (!existsSync(MAIN)) {
  console.error(`主仓目录不存在：${MAIN}`)
  console.error('用 --main <主仓根> 或设置 MAIN_REPO 指定。')
  process.exit(2)
}

const readMain = (p) => {
  try {
    return readFileSync(join(MAIN, p), 'utf8')
  } catch {
    return null
  }
}
const readWork = (p) => {
  try {
    return readFileSync(join(WORK, p), 'utf8')
  } catch {
    return null
  }
}

/** 在 git 里找文件，避免猜路径。 */
function gitGrepMain(pattern, extra = []) {
  try {
    return execFileSync('git', ['grep', '-l', '--', pattern, ...extra], {
      cwd: MAIN,
      encoding: 'utf8'
    })
      .trim()
      .split('\n')
      .filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 每条：主仓编号 / 一句话 / 主仓的关键符号 / 该符号所在的大致域
 *
 * 判据逻辑统一为「关键符号在主仓有没有、在本仓有没有」：
 *   两仓都有  → 可能已同步，需人工确认是否同一份实现
 *   主仓有本仓无 → 真实缺口
 *   两仓都无  → 符号名猜错了，判据失效，需要人工重写这条
 */
const CASES = [
  ['S-108', '模型窗口 384K 未生效，后端按 200K 兜底', 'modelWindowTokens'],
  ['S-137', 'shell 渲染组件「停止进程」点击无反应', 'stopProcess'],
  ['S-142', '回合末尾多渲染一个空思考流', 'batcher'],
  ['S-146', '下载类报错未包装，用户看到原始报文', 'downloadError'],
  ['S-147', '请求日志报错信息支持一键复制', 'copyError'],
  ['S-157', '数据目录名常量收敛残留', 'DATA_DIR'],
  ['S-167', '外部投递消息用全局模型顶掉会话绑定', 'applySessionModelBinding'],
  ['S-175', '应用内更新链路四处缺陷', 'differential'],
  ['S-176', '聊天窗渲染高度只增不回收', 'measuredHeight'],
  ['S-191', '子 Agent 异常退出后卡片永挂「工作中」', 'subAgentStatus'],
  ['S-195', '桌面控制工具调用卡片恒显示失败', 'isErrorResult'],
  ['S-196', '聊天消息耗时显示 481h56m', 'elapsed'],
  ['S-200', 'Grep/Glob/LS 把文件路径当目录', 'isDirectory'],
  ['S-202', '主动取消被按出错收尾', 'cancelled'],
  ['S-233', '聊天窗抖动复发', 'scrollAnchor'],
  ['S-246', '脏 image 块随历史每轮重发', 'sanitizeImageBlocks'],
  ['S-247', '内存占用异常偏高', 'selectSessionScopedAgentState'],
  ['S-253', '文件搜索失败只说没有在运行', 'fileSearch'],
  ['S-259', '右侧面板跨会话串扰', 'rightPanel'],
  ['S-261', '图像块 400 之后自愈缺失', 'imageRetry'],
  ['S-268', 'DesktopScreenshot 的 path 参数无效', 'DesktopScreenshot'],
  ['S-274', '长文本流式渲染涨到 4.3GB', 'scrollTop'],
  ['S-275', '压缩对图片工具结果无效', 'compactionImagePlaceholder'],
  ['S-321', '清理从未接通的死代码（宠物/翻译/通道残留）', 'pet'],
  ['S-331', '文档里 4 处代码路径已失效', ''],
  ['S-345', 'isBrowserToolName 是恒假桩', 'isBrowserToolName'],
  ['S-346', '图片生成重试按钮没反应，resolveImageGenerateRetry 恒 null', 'resolveImageGenerateRetry'],
  ['S-347', 'S-340 漏网死代码', ''],
  ['S-348', 'BrowserSetDevice 卡片显示裸英文', 'buildSummary'],
  ['S-349', '两处注释还在说选择器是桩', 'isStub']
]

const results = []

for (const [id, what, symbol] of CASES) {
  if (!symbol) {
    results.push({ id, what, verdict: '需人工', evidence: '无机械判据' })
    continue
  }

  // 符号出现在两仓的哪些文件里
  const inMain = gitGrepMain(symbol)

  let workFiles = []
  try {
    workFiles = execFileSync('git', ['grep', '-l', '--', symbol], { cwd: WORK, encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean)
  } catch {
    workFiles = []
  }

  if (workFiles.length && inMain.length) {
    results.push({
      id,
      what,
      verdict: '两仓都有',
      evidence: `主仓 ${inMain.length} 文件 / 本仓 ${workFiles.length} 文件`
    })
  } else if (inMain.length && !workFiles.length) {
    results.push({
      id,
      what,
      verdict: '❌ 本仓缺',
      evidence: `主仓 ${inMain.length} 文件：${inMain.slice(0, 2).join(', ')}`
    })
  } else if (!inMain.length && !workFiles.length) {
    results.push({ id, what, verdict: '判据失效', evidence: `符号 ${symbol} 两仓都搜不到` })
  } else {
    results.push({ id, what, verdict: '仅本仓有', evidence: workFiles.slice(0, 2).join(', ') })
  }
}

// 输出
const pad = (s, n) => String(s).padEnd(n)
console.log('主仓 bug 类需求全量初筛（机械判据）\n')
console.log(`${pad('需求', 8)}${pad('判定', 12)}${pad('内容', 44)}证据`)
console.log('-'.repeat(120))
for (const r of results) {
  console.log(`${pad(r.id, 8)}${pad(r.verdict, 12)}${pad(r.what.slice(0, 42), 44)}${r.evidence}`)
}

const gaps = results.filter((r) => r.verdict === '❌ 本仓缺')
const both = results.filter((r) => r.verdict === '两仓都有')
const manual = results.filter((r) => r.verdict === '需人工' || r.verdict === '判据失效')

console.log(`\n汇总：共 ${results.length} 条`)
console.log(`  两仓都有（需确认是否同一实现）: ${both.length}`)
console.log(`  本仓缺（真实缺口候选）        : ${gaps.length}`)
console.log(`  需人工（判据不足）            : ${manual.length}`)
