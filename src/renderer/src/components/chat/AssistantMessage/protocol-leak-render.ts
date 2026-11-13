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
// 处置口径：**不篡改历史，只换一种展示**。正文换成一句说明，原文收进代码块
// 保留可查性。判据是「不崩、不乱布局、不把原始 XML 直接摊在正文里」。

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

/** 一条正文里最多展示几个折叠块，防止病态数据把气泡撑爆。 */
const MAX_COLLAPSED_BLOCKS = 3

export interface ProtocolLeakRenderResult {
  /** 替换后的可渲染 Markdown。 */
  text: string
  /** 到底改没改过 —— 供诊断用，渲染层不依赖它。 */
  leaked: boolean
}

/**
 * 把正文里的协议标签块换成「一句说明 + 原文代码块」。
 *
 * 纯函数，无副作用；绝大多数消息不含 `<`，走快速通道直接原样返回。
 */
export function softenProtocolLeak(text: string): ProtocolLeakRenderResult {
  if (!text || !text.includes('<')) {
    return { text, leaked: false }
  }

  const blocks: string[] = []
  let dropped = 0

  const withoutBlocks = text.replace(INVOKE_BLOCK, (whole) => {
    if (blocks.length < MAX_COLLAPSED_BLOCKS) {
      blocks.push(whole)
    } else {
      dropped++
    }
    return ''
  })

  // 完全没有调用块，只有孤立标记：说明模型写到一半断了（或者库里存的就是残缺片段）。
  // 这种情况没有值得折叠的原文，直接把壳删掉。
  const cleaned = withoutBlocks
    .replace(ACTION_NAME_MARKER, '')
    .replace(STRAY_MARKER, '')
    .replace(/[ \t]*\n(?:[ \t]*\n)+\s*$/, '\n')
    .trimEnd()

  if (blocks.length === 0 && cleaned === text) {
    return { text, leaked: false }
  }

  if (blocks.length === 0) {
    return {
      text: appendNotice(cleaned, '本轮模型输出了残缺的工具调用标记，那一轮工具没有执行。'),
      leaked: true
    }
  }

  const collapsed = blocks.map((block) => '```text\n' + block.trim() + '\n```').join('\n\n')
  const suffix = dropped > 0 ? `\n\n（另有 ${dropped} 段未展示）` : ''
  const notice = cleaned
    ? `${cleaned}\n\n${LEAK_NOTICE}`
    : LEAK_NOTICE

  return {
    text: `${notice}${suffix}\n\n${collapsed}`,
    leaked: true
  }
}

const LEAK_NOTICE =
  '> ⚠️ 这一轮的工具调用被模型写成了正文，没有真正执行。下面的原文已折叠为代码块，仅作留档。'

function appendNotice(text: string, notice: string): string {
  return text ? `${text}\n\n> ⚠️ ${notice}` : `> ⚠️ ${notice}`
}
