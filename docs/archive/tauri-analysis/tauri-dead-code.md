# T-122 死代码清理与扫描量具

> 跟随主仓清死代码，但**不依赖主仓清单** —— 留下能随时复跑的量具。
> 日期：2026-11-07　｜　对应主仓：S-330 / S-340 / S-341 / S-347

## 0. 结论

- 共删 **35 个零引用文件，5536 行**（第一批 16 个 2367 行、第二批 19 个 3169 行）。
- 每个文件都过了**三重判据**：本仓可达性分析 + 主仓可达性对照 + 删除后模块路径复核。
- 留下 **8 个可复跑量具**，下次不用再靠人工回忆。
- 三套 typecheck 全 exit 0、`npm test` **134/134**。
- **量具本身出过 8 次错**（见 §2），最后一版才可信。**先让量具通过正对照，再相信它的结论。**

## 1. 为什么要自己写量具

主仓的 S-340 / S-347 是一次性人工清理，靠人翻代码找孤儿。这种活每几十个迭代就会积回一批，靠记性不可持续。本仓要能随时复跑，所以写了一整套：

| 脚本 | 作用 | 退出码 |
|---|---|---|
| `scripts/probes/dead-code-scan.mjs` | 建 import 图（BFS 可达性），报零引用文件 | 有零引用文件则 exit 1 |
| `scripts/probes/dead-code-verify.mjs` | 二次复核：把结论拿到**全仓含 Rust/HTML/JSON** 再验 | 有误报则 exit 1 |
| `scripts/probes/dead-code-selfcheck.mjs` | 量具自检：正对照必须命中、负对照必须 0 | 自检不过 exit 1 |
| `scripts/probes/main-repo-reachability.mjs` | 同一套可达性跑**主仓**，对照两边是否同时不可达 | 只报告 |
| `scripts/probes/main-repo-refcheck.mjs` | 在主仓核对具体引用 | 只报告 |
| `scripts/probes/dead-code-postdelete.mjs` | **删除后**验证：模块路径级复核，确认无人 import | 有引用则 exit 1 |
| `scripts/probes/dead-code-diag.mjs` | 单文件 import 解析诊断 | 只报告 |
| `scripts/probes/dead-code-trace.mjs` | 引用链追溯（从入口走到该文件） | 只报告 |

```powershell
node scripts\probes\dead-code-selfcheck.mjs      # 1. 先验量具本身
node scripts\probes\dead-code-scan.mjs --files   # 2. 再扫
node scripts\probes\main-repo-reachability.mjs   # 3. 主仓对照
node scripts\probes\dead-code-postdelete.mjs     # 4. 删后复核
```

## 2. 量具改过 8 次才自洽（记录在案，别再踩）

**这是全篇最重要的一节。** 一个判错的扫描器比没有扫描器更危险 —— 它会给出一份看起来很专业、可以直接据以删代码的假结论。

| # | 错误 | 表现 | 修法 |
|---|---|---|---|
| 1 | `.md` 当引用来源 | 29 个候选全被判活 | `SKIP_DIRS` 加 `scripts`、`docs`；`SCANNED_EXT` 去 `.md` |
| 2 | 没排 `scripts/` | 复核器扫到自己内置的候选清单 | `SKIP_DIRS` 加 `scripts` |
| 3 | 裸子串匹配 | `ChatPage` 吃掉 `FreeChatPage` 41 次 | 标识符边界 `(?<![\w$])token(?![\w$])` |
| 4 | 正则掩注释 | JSX 里的撇号（`don't`）吞掉整段 import，166 个死文件、`MainLayout` 被误判 | 改**状态机** `stripComments()` |
| 5 | `index.ts` 按文件名封根 | barrel 掩盖死代码 | `ROOTS_BY_PATH` + HTML `<script src>` 推导 |
| 6 | import 长度上限 400 字符 | `MessageList/utils.ts:740-746` 那条 411 字符的 import 被漏，`locator-utils.ts` 误判死代码（全仓超 400 字符的 import 有 **37 处**） | 只允许导入子句合法字符、不设长度上限 |
| 7 | `walk` 限 JS 扩展名 | HTML 入口循环空转，主仓根只剩 10、可达 208/1033 | `allFiles` / `jsFiles` 分开 |
| 8 | **删后复核只比文件名** | 7 个 provider 各有 `parse-ws-message.ts`，同名互相顶替 | 按导入方目录解析**绝对路径**再比 |

### 第 9 次差点漏掉的：别名 import

`dead-code-postdelete.mjs` 第一版只认 `./` 开头的相对路径。而 renderer 大量用 `@renderer/components/ui/dialog` 这种 tsconfig 别名 —— **正对照（把必被引用的 `ui/dialog.tsx` 塞进删除清单）第一次跑出 PASS**，等于量具对半个 renderer 睁眼瞎。

修法：从 `tsconfig.web.json` 的 `compilerOptions.paths` 取别名表（`@renderer/*` → `src/renderer/src/*`、`@shared/*` → `src/shared/*`），统一解析成仓库相对路径。

> **这一条必须记住**：正对照没抓到时，不要怀疑「是不是真的没人用」，要怀疑量具。`ui/dialog.tsx` 有几十个 importer，它报 PASS 就是量具坏了。

### 判据的分层（最终版）

| 层级 | 判据 | 可信度 |
|---|---|---|
| 主判据 | **模块路径解析**：spec 解析出的绝对路径 == 被删文件 | 高（正对照验证过） |
| 辅助 | typecheck：真 import 了会报 `Cannot find module` | 高（但抓不到动态引用） |
| **不可作判据** | 导出的**裸标识符**出现次数 | **低 —— 同名碰撞满天飞** |

裸标识符作判据那版，误报 10 个文件：

| 符号 | 假引用来源 |
|---|---|
| `dirname` | `node:path` 自己就有，36 次 |
| `Point` | `main/aux-window-screen.ts` 自己的类型 |
| `ChangeRow` | `change-review-row.tsx` 自己有同名导出 |
| `buildSystemPrompt` | `persona/generator.ts` 自己有定义（`:54`） |
| `Sheet` | XLSX 的 `wb.SheetNames` / `sheet_to_json` 子串 |
| `registerPluginTools` | `tools/index.ts:62` **只是注释**（「They are NOT registered here — see plugin-tools.ts」） |
| `RunChangeReviewCard` / `ChangeReviewSheet` | `SessionTodoPanel.tsx:8-9` 注释 |
| `ToolCallGroup` | `execution-outline.ts:184` 注释 |
| `StaticMessageTranscript` | `session-scoped-agent-state.ts:12` 注释 |
| `buildMemoryContext` | `dynamic-context.ts` re-export（它自己也死了） |

**结论：同名不是引用。判引用必须落到模块路径上。**

## 3. 判「死」的四步，缺一不可

1. **本仓可达性**：`dead-code-scan.mjs` 从真实入口（`index.html` 的 `<script src>`、Rust `include_str!`、每个 `index.ts` 的 `ROOTS_BY_PATH`）BFS。
2. **主仓对照**：`main-repo-reachability.mjs` 对主仓跑同一套。**两边同时不可达 = 共同的孤儿**；只有本仓不可达 = 可能是移植缺口，**不能删**。
3. **导出符号复核**：`dead-code-verify.mjs` 全仓再验一遍。
4. **删后模块路径复核**：`dead-code-postdelete.mjs`，且有**正对照**兜底。

本批 35 个全部满足四步。主仓可达性基线：**1033 个 JS/TS，根 14，可达 999**。

## 4. 第一批：16 个 / 2367 行

主仓同样零引用：

| 行数 | 文件 | 备注 |
|---:|---|---|
| 462 | `components/automation/CronJobFormDialog.tsx` | 定时任务表单，改版后未接回 |
| 344 | `components/chat/ConversationGuideDialog.tsx` | |
| 331 | `components/chat/ImageEditDialog.tsx` | 连带 `lib/image-mask.ts` 一起死 |
| 273 | `components/chat/ProjectBindingSelector.tsx` | 被 `WorkingFolderSelectorDialog` 取代 |
| 228 | `components/terminal/TerminalPanel.tsx` | 被 `BottomTerminalDock` / `LocalTerminal` 取代 |
| 155 | `components/chat/SelectedFileBar.tsx` | |
| 149 | `components/chat/CompressionStatusMessage.tsx` | 职责被 `ContextCompressionMessage.tsx` 接管 |
| 91 | `components/layout/change-item-row.tsx` | 被 `change-review-row.tsx` 取代 |
| 82 | `components/chat/MessageList/ExportView.tsx` | |
| 59 | `components/chat/LoadingIndicator.tsx` | |
| 51 | `components/chat/CompactBoundaryMessage.tsx` | 自己渲染 `dividerLabel` |
| 45 | `components/chat/GitPage/GitDiffContent.tsx` | 注释说「供内联区与弹窗共用」，实际抽取后调用方又改回内联 |
| 39 | `components/chat/OrchestrationStagePills.tsx` | |
| 33 | `lib/api/seedance-video-provider.ts` | |
| 14 | `components/chat/ChatPage.tsx` | 框架在 `components/layout/SessionConversationPane.tsx` |
| 7 | `shared/openai-responses-session.ts` | |

**`GitDiffContent.tsx` 的注释是假话**：自称「从 GitPage.tsx 抽出，供宽松内联区与紧凑态弹窗共用」，但 `GitPage.tsx` 已经不存在，全仓 0 处 import。注释描述的是**曾经**的意图，不是现状。这类「注释比代码活得久」的孤儿最容易骗过人工审查 —— 扫描器不读注释，反而更可靠。

**`ChatPage.tsx` / `CompactBoundaryMessage.tsx` 是第 15、16 个**：它们靠量具第 4 次修正（状态机去注释）后的边界匹配才暴露出来。

## 5. 第二批：19 个 / 3169 行

这一批全是**功能已迁走、旧实现在 renderer 侧悬空**的：

| 行数 | 文件 | 职责现在在哪 |
|---:|---|---|
| 427 | `lib/channel/plugin-tools.ts` | C# `PluginToolProvider.cs` |
| 385 | `lib/agent/visual-context.ts` | C# 侧无等价实现（见 §6） |
| 364 | `components/chat/RunChangeReviewCard.tsx` | `layout/SessionChangeReviewPanel.tsx` |
| 289 | `lib/api/generate-title.ts` | 无等价实现（见 §6） |
| 219 | `components/chat/ChangeReviewSheet.tsx` | `layout/SessionChangeReviewPanel.tsx` |
| 198 | `lib/agent/memory-context-builder.ts` | C# `PromptBuilder.BuildMemoryContext`（`:224`） |
| 179 | `components/chat/ToolCallGroup.tsx` | `ToolCallCard` 内联在调用方 |
| 157 | `lib/image-mask.ts` | 唯一用户 `ImageEditDialog` 已删 |
| 156 | `lib/agent/system-prompt.ts` | C# `PromptBuilder.cs` |
| 138 | `lib/agent/prompt-cache-key.ts` | 唯一用户 `generate-title` 已删 |
| 132 | `components/chat/MessageList/StaticMessageTranscript.tsx` | `useMessageListData` 路径 |
| 127 | `lib/channel/plugin-message-tools.ts` | 唯一用户 `plugin-tools` 已删 |
| 122 | `components/layout/agent-files-utils.ts` | 唯一用户 `change-item-row` 已删 |
| 98 | `lib/agent/dynamic-context.ts` | 唯一用户是 `memory-context-builder` 链 |
| 62 | `main/channels/providers/feishu/parse-ws-message.ts` | 见下方「证据」 |
| 58 | `main/channels/providers/dingtalk/parse-ws-message.ts` | 见下方「证据」 |
| 28 | `components/layout/agent-files-types.ts` | 唯一用户 `agent-files-utils` 已删 |
| 23 | `components/ui/sheet.tsx` | 唯一用户 `ChangeReviewSheet` 已删 |
| 7 | `lib/constants/session-icons.ts` | 唯一用户 `generate-title` 已删 |

### dingtalk / feishu 的确凿证据

`src/main/channels/register-providers.ts` 用动态 `import()` 注册 8 个渠道，**`parse-ws-message` 只加载了 5 个**：

```
:25  telegram/parse-ws-message     ✅
:34  discord/parse-ws-message      ✅
:43  whatsapp/parse-ws-message     ✅
:52  wecom/parse-ws-message        ✅
:61  qq/parse-ws-message           ✅
:13  feishu/feishu-service         ← 只加载 service，不加载 parse-ws-message
:18  dingtalk/dingtalk-service     ← 同上
```

dingtalk / feishu 走的是长连接 + 自带解析，`parse-ws-message` 是照抄其它 5 个 provider 模板时留下的空壳。**这是「有服务没用到」的铁证，不是功能缺失。**

## 6. 两个「能力可能没接上」的记录（已删代码，缺陷另记）

删代码不等于功能没问题。这两个删了之后，**要确认的是「该功能是否还需要」**，不能因为删了就当作已解决：

| 文件 | 现状 | 需要谁决定 |
|---|---|---|
| `lib/api/generate-title.ts`（289 行） | 自动命名整条逻辑（含 provider 调用、`pickFriendlyMessage`、`prompt-cache-key`）无人调用。新建会话标题硬编码 `'New Conversation'`（`chat-store/session-slice.ts:260`），之后全靠用户手动改名 | 主仓也没有 ⇒ 两边都没接。是**产品决定**，不是 bug |
| `lib/agent/visual-context.ts`（385 行） | 「把历史里的图片重新注入给模型」的整条逻辑无人调用。C# 侧 `FileReadTool.cs:419`、`AgentLoop.ImageInput.cs:16`、`ImageInputErrors.cs:7`、`ProviderContentHelpers.cs:266` **四处注释仍指向它**，删完是悬空引用 | 图片显示不受影响 —— 重开会话走 `oc-media://`（`content-renderer.tsx:166`）。丢的是「模型能看见历史图片」这层上下文 |

> 悬空的 C# 注释已在本轮一并改掉，不留「指向不存在文件」的说明。

## 7. 顺带澄清：`terminal:*` / `ssh:*` 不是死代码

清理时发现它们在 renderer 侧确实有调用方，走的是常量形式而不是字面量：

```
LocalTerminal.tsx:97    ipcClient.invoke(IPC.TERMINAL_RESIZE, ...)
LocalTerminal.tsx:141   .invoke(IPC.TERMINAL_INPUT, ...)
use-file-tree.ts:65     ipcClient.invoke(IPC.SSH_FS_LIST_DIR, ...)
use-file-tree-actions.ts:63  sshConnectionId ? IPC.SSH_FS_STAT_PATH : IPC.FS_STAT_PATH
```

**含义**：64 条缺口里 `terminal:*` 5 条 + `ssh:*` 绝大部分，**差的不是「有没有人用」，而是「壳里没实现」**。谁要补缺口，不能拿「没人用」当理由跳过。

这也解释了为什么 `ipc-gap-scan.mjs` 必须认三种调用写法（行内字面量 / 常量映射 / 常量表反查）—— 只认字面量会把整族 `ssh:*` 误报成零调用方。

## 8. 复查命令

```powershell
# 1. 先验量具本身（正对照必须命中，否则后面全作废）
node scripts\probes\dead-code-selfcheck.mjs

# 2. 再扫
node scripts\probes\dead-code-scan.mjs --files

# 3. 主仓对照：两边同时不可达才可删
node scripts\probes\main-repo-reachability.mjs

# 4. 删除后必须验证（模块路径级）
node scripts\probes\dead-code-postdelete.mjs

# 5. 编译 + 测试
npm run typecheck
npm test
```

`dead-code-scan.mjs --exports` 会额外报零调用导出。**只报不删** —— 导出可能是对外 API、可能被动态引用（`window[name]`、反射、测试桩），误删代价远大于保留。

## 9. 与主仓的关系

| 主仓 | 本仓处理 |
|---|---|
| S-330 删 4 具遗骸 | 已跟上 |
| S-339 大小写重名 `error-boundary.tsx` | 已跟上（只剩 `ErrorBoundary.tsx`） |
| S-340 组 A/B/C/D/E | 全部已跟上 |
| S-341 `ProjectTerminalDock` | 已跟上 |
| S-347 三处死代码 | 已跟上（T-113 补删第 3 处 `createPlanModeInlineToolHandlers`） |
| **本轮 35 个** | 主仓**还在**，建议回灌 |

这 35 个文件主仓尚未删除。删不删由主仓决定，本仓不代为清理；但**判据可直接复用**（量具在 `scripts/probes/`）。
