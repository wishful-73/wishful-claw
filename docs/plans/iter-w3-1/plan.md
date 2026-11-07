# w3-iter-1：清债 + 同步主仓已交付的观感修复

> 分支：`dev/w3-iter-1`（base = `6b1631c`，`main`）
> 状态：**三刀全部交付（2026-11-05）**
> 日期：2026-11-05
> 定位：本仓第一个正式迭代。**不碰 Tauri 壳主线**（壳已跑通，T-061 / T-062 收口），
> 转而做两件事：① 清掉 T-061 留下的技术债；② 把主仓两个迭代已交付、本仓缺的观感修复同步过来。
>
> 依据：`docs/upstream-sync-2026-11-05.md`（T-063 评估结论）。

## 一、迭代定位

T-061 治本之后，前端补丁「声称回滚、实际没撤」。这些补丁现在**不误触发**（页面收不到小视口了），
但也不执行 —— 热路径上的死代码，还挂着 `ResizeObserver`。

同时主仓 v3-iter-6 / v3-iter-7 已经交付了一批观感修复，本仓一条都没有。其中最影响日常使用的是
**工具折叠抖动**（每调一个工具，折叠块开合一次）。

所以本迭代两件事：**先清自己的债，再同步别人的成果。**

## 二、范围

### 刀 0：T-064 清 T-061 残留补丁（**必须排第一**）

`useMessageListScroll.ts` 里 T-056 / T-060 的补丁还在，且与刀 1 要改的文件相邻。
不清掉的话刀 1 移植时会撞在同一批文件上，改完分不清哪部分是同步的、哪部分是清债的。

### 刀 1：T-065 工具折叠抖动（S-315 + S-319）

本仓 `render-density.ts:109` 仍是 `activeCount > 0 ? ... : ...`，`compact`（默认档）两值是
`false` / `true` ⇒ 连续调用时 `1 → 0 → 1` 跳，每个工具开合一次。
主仓已改成 `sealed` 判据（`render-density.ts:122`）。

附带 S-319：空白 thinking（`reasoning_content = " "`，纯空格）不该建 thinking 块、不该封口工具链。

### 刀 2：T-066 请求头编辑器两态（S-317）

每敲一个字符就落库、校验失败还「跳过非法行、存其余」。改成「编辑 → 保存」两态。

## 三、明确不在本迭代

| 项 | 原因 |
|---|---|
| S-318 授权类（WorkBuddy 等 5 个 OAuth preset） | **兄弟明确要求剔除**，私有仓无合规压力 |
| S-321 死代码清理（宠物 / 翻译） | 本仓 `lib/pet/` 7 文件还在，但不占内存、不影响跑壳，删了只扩大改动面 |
| S-316 请求头数据化 | 依赖 T-066 落地（编辑器改完才好验证），放下个迭代 |
| S-313 工作流模板 | **2026-11-07 改判**：并入 T-144，见下方刀 3+ |
| S-314 热记忆指针化 | **2026-11-07 改判**：并入 T-142，见下方刀 3+ |
| T-032 截图 base64 多副本 | P0，但属内存专项，与本迭代「观感 + 清债」不同线，下个迭代 |
| 反向反馈主仓（T-040/048/049 → S-322/323/324） | 不占本仓工时，随时可给主仓交实现细节 |

## 三之二、刀 3+：主仓 243 条全量反查清出的 7 条（2026-11-07 晚）

依据 `docs/upstream-bugs-2026-11-06.md` §七。前三刀是「按主仓新增提交追」，
这轮换成「按主仓 243 条需求台账全量反查」，清出 7 条真缺口。
**上面 §三 里原本「不在本迭代」的 S-305 / S-313 / S-314 三条，本轮全部改判纳入。**

| 刀 | 需求 | 内容 | 前置 | 风险 | 状态 |
|---|---|---|---|---|---|
| **3** | **T-141** | 插件卡片渲染通道（S-305）—— 6 行空桩 → 73 行真实现 | 无 | 低（单文件，反向可验） | ✅ 已修（10/10） |
| **4** | **T-142** | 热记忆 scope 收敛 + 记忆指纹（S-314） | 无 | **中**（动提示拼接，需逐字比对行为不变） | ✅ 已修（10/10） |
| **5** | **T-145** | 会话绑定失效回落（S-318 刀 3） | 无 | 低（单分支 + 两字段语义） | ✅ 已修（34 checks） |
| **6** | **T-144** | 工作流模板落盘（S-313a） | 无 | 中（四块联动：资源 + csproj + writer + 提示） | ✅ 已修（25/25） |
| **7** | **T-143** | 工具执行中实时耗时（S-309 §4.3） | 无 | 低（新 hook，隔离性好） | ✅ 已修（逐字节移植） |
| **8** | **T-147** | 清本仓独有 8 处裸 console（S-332 残留） | 无 | 极低（零行为变化） | ✅ 已修（8/8 清零） |
| **9** | **T-146** | AI 提交信息空实现 | 无 | **高**（需先定方案） | ✅ 已修（方案 A，15/15） |

**刀 3+ 全部收口（2026-11-07）**：7 条全部修完并做了反向验证；
`npm test` → **141/141 通过**（TypeScript 98 + C# 39 + 静态守卫），
`npm run typecheck` 三配置 0 错，`check-doc-ids` 37 个编号无缺失。

**刀 8 的豁免边界别搞错**：两仓共有的 9 处（`agent-stream-receiver.ts:129` +
`explorer-slice.ts` ×8）是既定豁免，**不许一起清**。

## 四、刀序与依赖

| 刀 | 需求 | 前置 | 风险 |
|---|---|---|---|
| **0** | T-064 清 T-061 残留补丁 | 无 | 低（纯删除，有曲线验证兜底） |
| **1** | T-065 工具折叠抖动 | 刀 0（同文件相邻） | 低（有 `tool-run-folding` 测试锚点） |
| **2** | T-066 请求头编辑器两态 | 无（独立文件） | 低（组件内自闭环） |

刀 2 与刀 0 / 刀 1 无文件重叠，**可与刀 1 并发**。

## 五、门禁与口径

- 每刀交付跑：`npm run typecheck` + `npm test`（TS 侧相关套件）
- 刀 0 额外做 **T-061 曲线验证**：CDP 高频采样确认最小化→恢复滚动零漂移
- 从主仓搬代码**不整文件覆盖**，按点核（两边已漂移）
- 搬过来的代码把 `S-xxx` 注释**保留原编号**并注明来源，便于回溯
- 新增判据一律做**反向验证**（把判据改回去，确认测试会红）

## 六、完成判据

| 刀 | 判据 |
|---|---|
| T-064 | `useMessageListScroll.ts` 无 `T-056` / `T-060` / `isPlaceholderViewport` 残留；CDP 曲线最小化→恢复零漂移 |
| T-065 | 连续调 3 个工具，折叠块**只开合一次**（不是三次）；空白 thinking 不打断工具链 |
| T-066 | 输入框敲字符不落库；点保存才落库；校验失败时保存按钮禁用且不提交 |

## 七、交付记录

### 刀 0：T-064 已交付（2026-11-05）

删净 `useMessageListScroll.ts` 里 T-056 / T-060 两组补丁（`hasRealViewport`、`isPlaceholderViewport`、
`frozenScrollTop` 与两段式复位）。全仓零外部引用，`typecheck` 三配置 0 错。

**真机验证**：CDP 起 290 帧采样器，最小化 → 恢复全程曲线只有一条
`vw1440x940 st=3733 sh=7465 ch=690`，**视口从未变成占位尺寸**，帧数 290 但只有一种状态 ——
证明 T-061 在原生的 `WM_SIZE` 拦截已经把源头堵死，前端那两层补丁是纯冗余，删了零回归。

### 刀 1：T-065 已交付（2026-11-05）

**S-315（sealed 判据）**：`deriveToolRunCollapsed` 第三参 `activeCount: number` → `sealed: boolean`；
`execution-outline.ts` 五处 `closePendingRun()` 全部补上显式 sealed 参数，其中子 agent 卡与强制分段
两处判 `true`（主仓 S-315 修正，判反会导致「含失败项的长段跑完也收不起来」）。

**S-319（空白 thinking）**：六处源头判据同时改 —— .NET 侧 `OpenAIChatProvider.cs` /
`.Sse.cs`（`IsNullOrEmpty` → `IsNullOrWhiteSpace`）、`AnthropicMessagesEventParser.cs`
（`Length > 0` → `!IsNullOrWhiteSpace`）、`OpenAIResponsesEventParser.cs`
（`{ Length: > 0 }` → `is { } && !IsNullOrWhiteSpace`）；前端 `chat-message-blocks.ts`
（segments 与老格式 fallback 两分支同判据）、`session-runtime-router.ts`（加 `.trim()`）。
**入库链路一个字未改** —— 加密思考（`thinking: ''` + `encryptedContent`）走另一条路径，源头过滤碰不到它。

**测试**：`render-density` 20 项、`tool-run-folding` 18 项（新增 6 项）全绿。
`execution-outline.ts` 498 行，未超 520 硬线，**不拆** `execution-outline.classify.ts`。

**反向验证三次**（验收 #6）：
- 判据退回 `policy.runCollapseWhenDone` → render-density 立即红，`actual: true, expected: false`
- 空白判据退回 `seg.thinking` → tool-run-folding 立即红，`actual: 3, expected: 0`（精确复现现场三块）

**既有失败**：`npm test` 的 `Goal` 套件在 `ProviderContentHelpers.cs:537` 报
`Destination is too short`。已用 `git stash` 对比确认**改动前基线同样失败**（127/128），
与本轮无关，单独立项。

### 刀 2：T-066 已交付（2026-11-05）

`RequestHeadersEditor.tsx` 173 → 310 行整块重写。`commit()` 拆成「`patchRow` 只改本地行」
与「`handleSave` 才 `onChange`」，`errors` 改派生计算，默认态改纯文字（`editingIds` 控两态）。

**两处本仓特化（照抄主仓会出问题）**：

1. **hint 文案只写本仓真支持的占位符**。主仓写四个（含 `{{organization}}` / `{{project}}`），
   本仓 `ProviderRequestOverrides.ResolveHeaderTemplate` 只实现 `{{sessionId}}` 与 `{{model}}`。
   照抄会让用户以为另两个能用 —— 填进去原样发出去，服务商直接 400。
2. **补 8 个 i18n key**，中英各一份；`test:i18n-coverage` 通过。

**真机验收（CDP，全程零落库 `dbWritesTotal: 0`）**：默认态 `inputs: 0` / `textRows: 7`；
双击进编辑态 `inputs: 2` / `textRows: 6`；输入后 `window.api.invoke` **零调用**但 `unsaved: true`；
非法名 ⇒ `saveDisabled: true` 且错误文案显示；取消后回到 7 行纯文字。

**如实记录未验项**：验收 #6「只填值不填名称」只在代码路径确认（`validate` 第 97-100 行），
未在真机跑 —— 要触发得先点「添加请求头」在兄弟现役配置面板留一行残留，代价不值得。
待决 #1（关面板拦不拦）跟随主仓，未实施。
