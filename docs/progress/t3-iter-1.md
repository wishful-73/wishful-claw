# t3-iter-1：清债 + 同步主仓已交付的观感修复

- 状态：**三刀全部交付，待兄弟验收**
- 分支：`dev/t3-iter-1`（base `6b1631c`；原名 `dev/w3-iter-1`，2026-11-09 改名）
- Plan: `docs/plans/t3-iter-1/plan.md`
- 日期：2026-11-05
- 迭代定位：**本仓第一个正式迭代**。此前 T-001 ~ T-063 都是「跑通期」散点需求；
  从这一轮起走完整六阶段流程。
- 依据：`docs/archive/main-repo/upstream-sync-2026-11-05.md`（T-063 评估结论）

## 范围（三条，全部交付）

| 刀 | 需求 | 来源 | 性质 |
|---|---|---|---|
| 0 | **T-064** 清 T-061 残留补丁 | 本仓自查 | 清技术债（纯删除） |
| 1 | **T-065** 工具折叠抖动 + 空白 thinking | 主仓 S-315 + S-319 | 修 bug（观感） |
| 2 | **T-066** 请求头编辑器两态 | 主仓 S-317 | 修 bug（交互） |

### T-064 清 T-061 残留补丁

T-061 治本之后，前端补丁「声称回滚、实际没撤」。这些补丁现在**不误触发**
（页面收不到小视口了），但也不执行 —— 热路径上的死代码，还挂着 `ResizeObserver`。

删净：`hasRealViewport` / `isPlaceholderViewport` / `frozenScrollTop` 与两段式复位。
全仓零外部引用。

**真机验证**：CDP 起 290 帧采样器，最小化 → 恢复全程曲线只有一条
`vw1440x940 st=3733 sh=7465 ch=690`，**视口从未变成占位尺寸**。
证明 T-061 的原生 `WM_SIZE` 拦截已经把源头堵死，前端两层补丁是纯冗余。

### T-065 工具折叠抖动

**S-315（sealed 判据）**：`deriveToolRunCollapsed` 第三参
`activeCount: number` → `sealed: boolean`。旧判据在连调时 `1 → 0 → 1` 跳，
每个工具开合一次。

`execution-outline.ts` 五处 `closePendingRun()` 全部补上显式 sealed 参数。
**其中子 agent 卡与强制分段两处判 `true`** —— 这是主仓 S-315 的修正，
判反会导致「含失败项的长段跑完也收不起来」。

**S-319（空白 thinking）**：模型「本轮不需要思考」时返回的 `reasoning_content`
是纯空格不是空串（主仓实测 272 个 thinking 里 181 个空白，66.5%）。
渲染层会建一个看不见的 thinking 块，却照样把工具 run 封口。

六处源头判据同时改：

| 侧 | 文件 | 改法 |
|---|---|---|
| .NET | `OpenAIChatProvider.cs` | `IsNullOrEmpty` → `IsNullOrWhiteSpace` |
| .NET | `OpenAIChatProvider.Sse.cs` | 同上 |
| .NET | `AnthropicMessagesEventParser.cs` | `thinking.Length > 0` → `!IsNullOrWhiteSpace` |
| .NET | `OpenAIResponsesEventParser.cs` | `{ Length: > 0 }` → `is { } && !IsNullOrWhiteSpace` |
| 前端 | `chat-message-blocks.ts` | segments 与老格式 fallback 两分支同判据 |
| 前端 | `session-runtime-router.ts` | 第二道闸加 `.trim()` |

**入库链路一个字未改** —— 空白 thinking 压根没有 `encryptedContent`，
源头掐掉后它从未存在；加密思考（`thinking: ''` + `encryptedContent`）走另一条路径，
必须回传入库，源头过滤碰不到它。**按内容过滤入库会误杀需回传的加密思考**，
主仓已否决过这个方案。

### T-066 请求头编辑器两态

`onChange` 同时是**校验路径**和**提交路径** —— 敲一个字符就落库一次；
校验失败时非法行被「跳过」、其余照存，用户以为改错了没生效，**实际一半进去了**。

| 旧 | 新 |
|---|---|
| `commit(next)` 内部既算校验又调 `onChange` | `patchRow` 只 `setRows`；`handleSave` 才 `onChange(draft)` |
| `errors` 用 `useState` 维护 | **派生计算**，无「错误表落后于行」窗口 |
| 每行常驻 `Input` | 默认纯文字；`editingIds` 控两态 |
| 校验失败「跳过非法行、存其余」 | `hasErrors` ⇒ 保存按钮 `disabled`，整组不提交 |

**两处本仓特化（照抄主仓会出问题）**：

1. **hint 文案只写本仓真支持的占位符。** 主仓写四个
   （`{{sessionId}}` / `{{model}}` / `{{organization}}` / `{{project}}`），
   本仓 `ProviderRequestOverrides.ResolveHeaderTemplate` 只实现前两个。
   照抄会让用户以为另两个能用 —— 填进去原样发出去，服务商直接 400。
2. **补 8 个 i18n key**，中英各一份，顺序与主仓对齐。

## 工程收口

- **反向验证做了 3 次**（每次都必须变红才算数）：
  - `sealed` 判据退回 `runCollapseWhenDone` → render-density 立即红，
    `actual: true, expected: false`
  - 空白判据退回 `seg.thinking` → tool-run-folding 立即红，
    `actual: 3, expected: 0`（**精确复现现场那三块**）
- **行数硬线守住**：`execution-outline.ts` 498 行，未超 520 ⇒
  **不拆** `execution-outline.classify.ts`（主仓拆是因为顶穿了）
- **测试**：`render-density` 20 项、`tool-run-folding` 18 项（新增 6 项）、
  `i18n-coverage` 2 项，全绿
- **既有失败与本轮无关**：`npm test` 的 `Goal` 套件在
  `ProviderContentHelpers.cs:537` 报 `Destination is too short`。
  用 `git stash` 对比确认**改动前基线同样失败**（127/128）

## 验证

| 项 | 结果 |
|---|---|
| `npm run typecheck`（node / web / test 三配置） | 0 错误 |
| `npm run test:render-density` | 20/20 |
| `npm run test:tool-run-folding` | 18/18 |
| `npm run test:i18n-coverage` | 2/2 |
| `dotnet build src/runtime/WishfulClaw.Agent` | 0 警告 0 错误 |
| CDP 最小化→恢复曲线（T-064） | 290 帧单一状态，零漂移 |
| CDP 请求头编辑器（T-066） | 零落库 `dbWritesTotal: 0`，五条断言全过 |

## 提交

| commit | 内容 |
|---|---|
| `63d5065` | T-064 清 T-061 残留补丁 + T-065 工具折叠抖动（18 files, +726 −90） |
| `4900c4b` | T-066 请求头编辑器两态（6 files, +361 −100） |

## 遗留

- **T-066 验收 #6 未真机跑**：「只填值不填名称」只在代码路径确认
  （`validate` 第 97-100 行）。触发需先点「添加请求头」，会在兄弟现役配置面板
  留一行残留 —— 代价不值得。代码判据明确，接受以代码审查为准
- **T-066 待决 #1 未实施**：有未保存改动时关面板拦不拦。主仓也没做，跟随主仓
- **`Goal` 套件的 `Destination is too short`** 是本轮之前就存在的失败，
  单独立项
- **S-316 请求头数据化** 依赖本轮 T-066 落地，前置已解除，可排下个迭代
- 明确不做的（见 `changelog.md`）：S-318 授权类整组（私有仓无合规压力）、
  S-321 死代码清理（不占内存）、S-305 插件卡片（等兄弟定要不要插件）
