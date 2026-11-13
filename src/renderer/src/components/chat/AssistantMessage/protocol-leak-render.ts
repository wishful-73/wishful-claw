// T-312 第二刀：历史脏数据的渲染兜底。
//
// worker 侧已经能拦住**新**数据（`ProtocolLeakParser` 剥标签 + 救回真调用），
// 但已经落库的脏消息改不回来 —— 这些消息的 `content` 里原样存着
//
//   我继续等打包结果。
//   <行动名称=read_terminal>
//   <invoke name="Terminal">
//   <parameter name="action">read</parameter>
//   </invoke>
//
// 摊在正文里的后果不只是难看：尖括号会被 markdown 当成 HTML 标签吞掉一部分，
// 剩下的碎片看上去像是软件渲染坏了 —— 用户第一反应是「这软件有 bug」，
// 而真相是模型把工具调用写成了正文、那一轮工具根本没执行。
//
// 处置口径（2026-11-13 修订）：**摘掉就不留档**。
// 上一版把原文收进 ```text 代码块「保留可查性」，实测界面上就是一大坨 XML
// 框在气泡里，比原来的脏数据还丑，而且没有任何查的价值 —— 这些调用本来
// 就没执行，参数值不是答案。现在只留一句斜体提示交代「这一轮没执行」。
//
// 判据：不崩、不乱布局、不出现任何协议标签、不留可折叠的原始 XML。

/**
 * 标签名前的可选全角分隔符 —— 与 worker 侧 `ProtocolLeakParser.DsmlPrefix` 同构。
 *
 * DeepSeek 的原生协议没被上游剥干净时，每个标签都被它整个包住：
 * `<｜｜DSML｜｜ invoke name="Bash">`。按 `<invoke` 写的正则一个都匹配不到，
 * 于是这种脏数据会原样摊在正文里。
 */
const DSML_PREFIX = String.raw`(?:[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*)?`

/** 与 worker 侧 `ProtocolLeakParser.InvokeBlock` 同构。 */
const INVOKE_BLOCK = new RegExp(
  String.raw`<${DSML_PREFIX}invoke\s+name\s*=\s*["']?([A-Za-z0-9_\-.]+)["']?\s*>[\s\S]*?</${DSML_PREFIX}invoke\s*>`,
  'gi'
)

/** 模型自造的中文前缀，跟真工具名无关，只删不解析。 */
const ACTION_NAME_MARKER = /<行动名称\s*=[^>\r\n]*>/g

/** 孤立残留标记（调用块被摘掉后剩的壳，含 DSML 的 `calls` 外壳）。 */
const STRAY_MARKER = new RegExp(
  String.raw`</?${DSML_PREFIX}(?:invoke|parameter|function_calls?|calls)\b[^>\r\n]*>|</?antml:[a-z_]+\s*>|｜｜DSML｜｜|<\|DSML\|>`,
  'gi'
)

/** 正文尾部多余空行的收口。 */
const TRAILING_BLANK = /[ \t]*\n(?:[ \t]*\n)+\s*$/

export interface ProtocolLeakRenderResult {
  /** 替换后的可渲染 Markdown。 */
  text: string
  /** 到底改没改过 —— 供诊断用，渲染层不依赖它。 */
  leaked: boolean
}

/**
 * 把正文里的协议标签块摘干净，只在末尾留一句说明。
 *
 * 纯函数，无副作用；绝大多数消息不含 `<`，走快速通道直接原样返回。
 */
export function softenProtocolLeak(text: string): ProtocolLeakRenderResult {
  if (!text || !text.includes('<')) {
    return { text, leaked: false }
  }

  let calls = 0
  const withoutBlocks = text.replace(INVOKE_BLOCK, () => {
    calls++
    return ''
  })

  const cleaned = withoutBlocks
    .replace(ACTION_NAME_MARKER, '')
    .replace(STRAY_MARKER, '')
    .replace(TRAILING_BLANK, '\n')
    .trimEnd()

  // 既没有调用块、壳也没删动：说明尖括号只是正常文本（数学比较之类），别碰。
  if (calls === 0 && cleaned === text) {
    return { text, leaked: false }
  }

  const notice =
    calls > 0
      ? `本轮有 ${calls} 处工具调用未执行（模型把它们写成了正文）。`
      : '本轮有残缺的工具调用标记，那一轮工具没有执行。'

  return {
    text: cleaned ? `${cleaned}\n\n*${notice}*` : `*${notice}*`,
    leaked: true
  }
}
