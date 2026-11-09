# 主仓缺陷同步评估（2026-11-06）

> 评估对象：主仓 `D:\claw\wishful-claw`（HEAD `43b4e656`，v3-iter-8 收尾）→ 本仓 `D:\claw\wishful-work`（HEAD `3e5b0e7`）
> 范围：**只评估缺陷（bug），不评估重构 / 死代码清理 / 文档订正**
> 上一份评估：`docs/archive/main-repo/upstream-sync-2026-11-05.md`（覆盖到 S-319 + v3-iter-7）

## 零、结论

本仓是从主仓 **v3-iter-7 发版点之后** 拉出来的（证：renderer `console.log` 8 处、main 59 处，与主仓 S-332 / S-344 的登记数**逐字吻合**）。所以 v3-iter-8 修的缺陷，本仓**一条都没有**。

主仓 v3-iter-8 共 29 条需求（S-321~S-349），其中**性质确实是缺陷的 6 条**：

| 主仓 | 标题 | 本仓复现 | 建议编号 | 优先级 |
|---|---|---|:---:|---|
| **S-345** | `isBrowserToolName` 恒假桩，三处下游全失效 | ✅ 实测复现 | **T-104** | **P0** |
| **S-342** | `selectSessionScopedAgentState` 空实现 + `clearSessionPromptSnapshot` 空实现 | ✅ 实测复现 | **T-105** | **P0** |
| **S-346** | 图片生成「重试」按钮是死 UI（后端无通道） | ✅ 实测复现 | **T-106** | P1 |
| **S-348** | `BrowserSetDevice` 卡片主行显示裸英文 | ✅ 实测复现 | **T-107** | P1 |
| **S-341** | `ProjectTerminalDock` 恒 `return null` 空壳 | ✅ 实测复现 | **T-108** | P2 |
| **S-339** | 大小写重名文件（`error-boundary.tsx` / `ErrorBoundary.tsx`） | ✅ 实测复现 | **T-109** | P2 |

**不纳入**的 23 条（重构 / 清理 / 文档 / 分层收口）见 §六，明确说明为什么不做。

**先说最要紧的一条**：S-345 的 `isBrowserToolName` 恒 `false`，意味着**一整套浏览器工具专属卡片、六个图标、七种中文摘要，从移植进本仓起一次都没渲染过**。这不是「某个功能不好用」，是整类工具的渲染通道是断的。

> **第三轮（2026-11-07 晚）已并把本轮结果追加到 §七**。换了筛法：不再追主仓新增提交，改为按主仓 **243 条需求台账全量反查**。结论从「6 条缺陷」扩到「**7 条真缺口 + 1 条两仓都坏**」= **T-141 ~ T-147**。上面这 6 条（T-104~T-109）**已全部修完并验证**，别重复做。

---

## 一、评估方法与判据

### 1.1 只认「性质 = 缺陷」

主仓每条需求开头都有 `**性质**：` 一行。逐条扫过 29 条，`性质` 里出现「缺陷」的只有 6 条（S-345/346/348 明确写「缺陷」，S-342/341/339 写在状态行里）。

其余是：
- `refactor` / 死代码清理（S-330/340/347/321/329）
- 架构收口（S-328 系列七条、S-327 十五刀）
- 文档订正（S-325/326/331/343/349）
- 日志规范（S-332/344）
- 功能新增（S-322/323/324 三条是 perf，且**本仓早就做完了**，见下）

### 1.2 S-322 / S-323 / S-324 是本仓 → 主仓，不要反向同步

这三条上次评估（`upstream-sync-2026-11-05.md` §四）就写明了：**本仓已经实现，主仓在追**。

| 主仓 | 本仓 | 状态 |
|---|---|---|
| S-322 会话驻留补两条闸 | **T-040** | ✅ 本仓已实现（`SweepIdle` / `MaxRetainedSessions`） |
| S-323 `request_debug` 结构化裁剪 | **T-049** | ✅ 本仓已实现（`RequestDebugBodyTrimmer.cs`） |
| S-324 `StripDataUrlPrefix` span 化 | **T-048** | ✅ 本仓已实现（`StripDataUrlPrefixSpan`） |

**方向搞反会白干一轮。** 主仓现在（`11994318` / `48223ea5` / `ebfdad75`）已经补上了，两边一致，后续不用动。

### 1.3 复现判据：读源码，不猜

每条都在本仓跑了实际搜索，命中的文件路径 + 行号写在各节里。**没跑过的结论不写。**

---

## 二、P0：S-345 → T-104 浏览器工具判据恒假

### 2.1 现象

`src/renderer/src/lib/app-plugin/browser-tool-names.ts` 全文 **3 行**：

```ts
export function isBrowserToolName(_name: string): boolean {
  return false
}
```

**恒返回 `false`**。参数名下划线前缀是「本函数不用这个参数」的标准写法 —— 写的人知道它没实现。

### 2.2 三处下游全部死（本仓实测行号）

| # | 位置 | 后果 |
|---|---|---|
| ① | `components/chat/AssistantMessage/tool-block-renderer.tsx:124-129` | `hasVisualResult` 里那段永不成立 ⇒ **浏览器截图不进图片卡片** |
| ② | `components/chat/AssistantMessage/tool-block-renderer.tsx:279` | `if (isBrowserToolName(...))` 永不进入 ⇒ **`BrowserToolCard` 是死代码** |
| ③ | `components/chat/execution-outline.ts:269` | `return 'browser'` 永不命中 ⇒ 浏览器工具掉进 `attention` / `unknown`，**不参与折叠** |

第 ③ 条跟本仓已修过的 **T-065（工具折叠抖动）** 直接相关：折叠规则对一整类工具不生效。

### 2.3 修法（照主仓 `6da8fe02` 的形状）

**第一层**：`browser-tool-names.ts` 写成 `Set` + `has`，与同目录 `desktop-routing.ts` 完全同形。八个常量**本仓全都有**（`lib/app-plugin/types.ts`，实测已确认）:

`BROWSER_NAVIGATE_TOOL_NAME` / `GET_CONTENT` / `SCREENSHOT` / `SNAPSHOT` / `CLICK` / `TYPE` / `SCROLL` / `SET_DEVICE`

**第二层**：`tool-block-renderer.tsx:127-128` 那个判据本身还有第二个错 —— 它判 `(block.input as { action?: string }).action === 'screenshot'`，但真实工具名是 `BrowserScreenshot`（名字里就写着截图），**根本没有 `action` 字段**。改成 `block.name === BROWSER_SCREENSHOT_TOOL_NAME`。

**不做**：不改 `BrowserToolCard` 内部（它没坏，是完整的）；不动 `visual-context.ts` 的小写归一化（另一套语义）。

### 2.4 验收

| # | 场景 | 期望 |
|---|---|---|
| 1 | 让 agent 用 `BrowserScreenshot` 截一张 | 聊天窗出**浏览器专属卡片**（不是通用卡片），卡片里有图 |
| 2 | 连做 `BrowserNavigate` → `BrowserClick` → `BrowserSnapshot` | 时间轴**折成一个折叠块**，分类是 `browser` 不是「需要关注」 |
| 3 | 时间轴分类函数单测 | `classify(name)` 对八个浏览器工具名都返回 `'browser'` |

### 2.5 关联：T-107（S-348）在同一个卡片里

修 T-104 之后 `BrowserToolCard` 才会真的渲染 —— **`BrowserSetDevice` 的裸英文问题（T-107）会跟着一起暴露出来**。两条要连着做，否则修完 T-104 用户立刻看到一个新毛病。

---

## 三、P0：S-342 → T-105 两个空实现

这条是「接口在 / 调用方在 / 实现是空的」，本仓两处都在。

### 3.1 `selectSessionScopedAgentState` 恒返回空选择

`src/renderer/src/lib/agent/session-scoped-agent-state.ts`：

```ts
// Stub implementation — returns a cached empty selection.
export function selectSessionScopedAgentState(...) {
  ...
  return EMPTY_SESSION_AGENT_SELECTION   // 所有会话共享同一个空对象
}

export function findSubAgentInSelection(...): SubAgentState | null {
  return null
}
```

注释自己写着 `TODO: Replace with full implementation when agent orchestration is built`。

**下游**：`SubAgentCard.tsx:240` 用 `findSubAgentInSelection` 找子 agent ⇒ 恒 `null`；`SubAgentsPanel.tsx` / `SubAgentExecutionDetail.tsx` 等多个面板拿不到实时子 agent 状态。

**注意**：主仓 S-349 登记了「这两处下游注释还写着『选择器是桩』」—— 说明**本仓在修完 T-105 之后，同样要改那两处注释**，否则注释与实现再次脱节。这条并进 T-105 一起做，不单开编号。

### 3.2 `clearSessionPromptSnapshot` 空实现，16 处真实调用

`src/renderer/src/stores/chat-store/session-slice.ts:623-625`：

```ts
clearSessionPromptSnapshot: (_sessionId: string) => {
  // TODO: stub - clear session prompt snapshot
},
```

**16 处调用方**（实测）：`project-send-message.ts`(2) / `session-follow-up-runtime.ts`(1) / `plan-store.ts`(8) / `task-store.ts`(4) / `chat-store/index.ts`(1)。

语义：任务 / 计划 / 消息状态变更后，该会话的 prompt 快照应失效重建。现在是空函数 ⇒ **快照永远不失效**，导致系统提示词里带的任务/计划状态是**旧的**。

### 3.3 修法与验收

照主仓 `6b501efb` 的做法：
- `selectSessionScopedAgentState`：按 `sessionId` 过滤 agent-store 三张表（activeSubAgents / completedSubAgents / subAgentHistory），**按源引用做缓存**（zustand 选择器要求引用稳定，否则无限重渲染 —— 这是主仓踩过的坑），限 32 个会话
- `clearSessionPromptSnapshot`：真的删掉该会话的快照缓存条目

| # | 场景 | 期望 |
|---|---|---|
| 1 | 子 agent 运行时打开 `SubAgentsPanel` | 能看到实时状态（现在恒空） |
| 2 | 同一会话反复选 100 次 | 选择器返回引用稳定，**组件不重渲染循环** |
| 3 | 建任务 / 改任务后发一条消息 | 系统提示词里的任务状态是**新的** |
| 4 | 32 个以上会话各选一次 | 缓存不无限增长 |

---

## 四、P1 / P2：三条较小的

### 4.1 S-346 → T-106 图片生成重试按钮（建议直接删）

本仓 `src/renderer/src/lib/app-plugin/image-tool-retry.ts`：

```ts
export function resolveImageGenerateRetry(_error: string): ImageGenerateRetryState | null {
  return null
}
```

唯一调用点 `components/chat/ImagePluginToolCard.tsx:201`，在一个 `confirm()` 之后调用它。

**主仓定案是「全删」，理由是三层证据**（都已在本仓核对）：
1. `parseRetryState` 读的是 `input._retryState` —— `input` 是**模型入参**，不是后端结果，这个字段永远不存在 ⇒ `retryState` 恒 `null`
2. 全仓 `awaiting_retry` 零命中
3. `AgentRuntimeImageGenerateExecutor.cs` 是一次性 reverse-request，**没有「分批 + 第 N 张失败 + 停下等确认」这个概念**

⇒ 整个重试提示块 + 按钮**永远不渲染**。登记时说的「点了没反应」，实际是「根本点不到」。这套 UI 是抄卡片时带过来的，后端没接。

**处置**：删文件 + 删 `parseRetryState` / `handleRetry` / 提示与按钮块 + 7 个 i18n 键 × 2 语言 + 随之失效的 import。**零可观察变化**。保留 `requestedCount`（卡头「共 N 张」是活的）和 `TriangleAlert`。

> ⚠️ 本仓 `image-tool-retry.ts` 与主仓删前版本一致，但**删之前必须自己再确认一遍 `_retryState` 在本仓也没人写**（主仓结论不能直接套）。已核对：`_retryState` 只在 `ImagePluginToolCard.tsx` 自己解析，没有产出方。
>
> **已执行（2026-11-06）**：确认本仓情况与主仓**完全一致**——`resolveImageGenerateRetry` 就是 `return null` 三行空实现，`_retryState` 全仓只有 `parseRetryState` 在读。删了 `image-tool-retry.ts`、`ImagePluginToolCard` 的 `parseRetryState`(24 行)/`handleRetry`(16 行)/重试提示块(33 行)/`toolUseId` prop 及 `tool-block-renderer.tsx:269` 的传参、7 个 i18n 键 × 2 语言、`Button`/`confirm` 两个失效 import。`typecheck` 0 错，`npm test` 131/131。**零可观察变化**。

### 4.2 S-348 → T-107 `BrowserSetDevice` 主行裸英文

本仓 `components/chat/BrowserToolCard/summary.ts:77-152` 的 `buildSummary` 有 **7 个分支，缺 `BROWSER_SET_DEVICE_TOOL_NAME`**，落到末行 `:151 return name`。

`BrowserToolCard.tsx` 是 `primary: summary || title` ⇒ `summary` 拿到非空的 `"BrowserSetDevice"` ⇒ 短路，中文标题被挤到副行。

**这跟本仓已修过的 S-270 是同一个末行、同一个病根**（当时修的是 `fallbackTitle`，漏了 `buildSummary`）。

**修法治本不只补分支**：末行 `return name` → `return ''`（空串让 `primary` 回落到 `title`，而 `title` 自带「工具 · 原名」兜底，永远不会露裸英文）。下次加第 9 个浏览器工具也不会再漏。

### 4.3 S-341 → T-108 `ProjectTerminalDock` 空壳

`src/renderer/src/components/terminal/ProjectTerminalDock.tsx`：

```tsx
export function ProjectTerminalDock(_props: ProjectTerminalDockProps): React.JSX.Element | null {
  // TODO: implement terminal dock
  return null
}
```

恒 `null`。主仓同时删的还有 `terminalDockOpen` 硬编码 `false` 的死分支 + 零引用的 `project-terminal-context.ts` 桩。**修前先查本仓这两处是否同样存在**，存在就一起删。

### 4.4 S-339 → T-109 大小写重名文件

本仓实测两份都在：

```
src/renderer/src/components/error-boundary.tsx    1466 B
src/renderer/src/components/ErrorBoundary.tsx     1035 B
```

只有 `ErrorBoundary.tsx` 被引用（`App.tsx:9`）；`error-boundary.tsx` **零 import**，导出名仅自用。

**为什么必须清**：两份同名文件同在 git 索引，在 **ext4 / APFS（大小写敏感）** 上检出会直接冲突。本仓虽然在 Windows 上跑，但只要有人 clone 到 Linux/Mac 就炸。删零引用那份。

---

## 五、执行顺序与完成情况

```
T-104（浏览器判据）──┬─→ T-107（SetDevice 裸英文）   同一条链路，必须连着做
                     └─→ T-105（两个空实现）          独立
T-106（死 UI 全删）      独立，最快，纯删代码
T-108（终端空壳）        独立
T-109（同名文件）        独立，一行 git rm
T-110~T-114（死代码）   独立，按批次删，每批过 typecheck
```

**T-104 → T-107 是硬依赖**：T-104 没修，`BrowserToolCard` 根本不渲染，T-107 那个裸英文永远看不到；T-104 修了，裸英文立刻暴露。两条要是一个提交里的前后两刀，或者连着两个提交。

**T-105 风险最高**（zustand 选择器缓存引用，弄错就是无限重渲染），放最后做，且必须有「反复选 100 次不重渲染」的判据。

### 完成情况（2026-11-06）

| 编号 | 主仓 | 状态 | 门禁 |
|---|---|:--:|---|
| T-104 | S-345 | ✅ | typecheck 0 错 |
| T-105 | S-342 | ✅ | typecheck 0 错 |
| T-106 | S-346 | ✅ | typecheck 0 错 / test 131 |
| T-107 | S-348 | ✅ | 专项回归 8/8 |
| T-108 | S-341 | ✅ | typecheck 0 错 |
| T-109 | S-339 | ✅ | typecheck 0 错 |
| T-110 | S-340 | ✅ | 每批 typecheck 0 错 |
| T-111 | S-340 | ✅ | 每批 typecheck 0 错 |
| T-112 | S-321 | ✅ | typecheck 0 错 |
| T-113 | S-347 | ✅ | typecheck 0 错 |
| T-114 | S-321 | ✅ | typecheck + cargo check 0 错 |

**最终门禁**：`npm run typecheck` 三套配置全绿｜`npm test` **132/132**｜`cargo check` 通过（仅 1 条既有 dead_code warning）｜净减 **4461 行 / 46 文件**。

### 5.1 运行时实测（不只是 typecheck 绿）

`typecheck` 通过只证明类型对得上，不证明东西真的能跑。这轮在**运行中的 dev 壳**（CDP 9334）上直接把模块 `import` 进来打了真值：

| 项 | 探针 | 实测结果 |
|---|---|---|
| T-104 | `isBrowserToolName` 打 8 个 `BROWSER_*_TOOL_NAME` | `allTrue: true`，逐个 `=true`；`'Bash'` → `false`；`''` → `false` |
| T-107 | `buildSummary` 打四种入参 | `BrowserSetDevice` + pc → `"Desktop"`（不再是裸名）；custom 375×812 → `"Custom 375 × 812"`；**未知工具 → `""`**；`BrowserNavigate` → `"goto: x.com"` |
| T-106 | 界面上找「重试/retry」按钮 | **0 个**（它本来就没渲染过，删掉零可观察变化，实测印证） |
| 全界面 | `document.title` / body | `Wishful Work`，0 报错，正文 6277 字符正常 |

**为什么必须这么验**：T-104 原来那个桩就是「typecheck 永远绿、功能永远死」的典型——`return false` 类型完全合法。只跑 typecheck 会得出「修好了」的错误结论。

**未知工具返回 `""` 是 T-107 的治本判据**：`BrowserToolCard.tsx:105` 是 `primary: summary || title`，空串才让 `primary` 回落到自带兜底的 `title`。这条验过，才敢说「下次加第 9 个浏览器工具也不会露裸英文」。

---

## 六、死代码清理类（原判「不纳入」，2026-11-06 21:07 改为纳入）

兄弟追加要求：**死代码清理也要跟随主仓**。本节原先把死代码类全部归到「不纳入」，现在改判为纳入，编号 T-110~T-114。架构重构（S-325/326/327、S-328 系列）仍然不纳入，理由不变。

### 6.1 判据演进（这轮踩的坑，下次直接用）

主仓 S-340 的判据是「basename + 三种引入形态 + `-cmatch`」，扫 26 文件判出 28 个可删、2504 行。照抄到本仓**会误删**：

| 版本 | 修正 | 结果 |
|---|---|---|
| `dead-scan.mjs` | 照主仓判据直译 | 28 可删 / 2504 行 |
| `dead-scan5.mjs` | 加 `path.normalize` 对齐分隔符 | 证明 `lib/pet/` 7 文件 + 4 个 pet store + translate 三件套**完全闭环、零外部引用** |
| `dead-rescan.mjs` | **补上 `tests/` 根目录** | 扫 1196 文件后暴露 `stores/provider-preset-upgrade.ts` 被 `tests/provider-presets/upgrade-suite.ts:5` 引用 |

**主仓判据漏了 `tests/`。** 上次按主仓判据删 `provider-preset-upgrade.ts`，`npm run typecheck` 立刻 FAIL，`git checkout` 回滚。

**结论：判据必须覆盖 `src/` + `tests/` + 根目录配置，且路径先 `normalize`。** 少任何一条都会误删。

### 6.2 逐条执行结果

每批删完立刻跑 `npm run typecheck`，FAIL 就回滚该批，不嵌套。

| 编号 | 主仓 | 内容 | 行数 | typecheck |
|---|---|---|---:|---|
| T-110 | S-340 | `lib/agent/` 遗留 10 文件（batch `agent`） | 981 | ✅ EXIT=0 |
| T-110 | S-340 | 4 个对话框组件（batch `dialogs`：`change-diff-dialog` / `commit-dialog` / `branch-dialog` / `commit-branch-dialogs`） | 422 | — |
| T-111 | S-340 | 零引用遗留 9 文件（batch `other`：`changes-panel` / `audio-recorder` / `dev-server-viewer` / `tool-size-budget` / `retry-banner` / `sidecar-approval-registry` / `project-terminal-context` / `settings-route` / `settings-storage`） | — | 首次 FAIL → 回滚 `provider-preset-upgrade` → 通过 |
| T-111 | S-340 | 5 个杂项（batch `misc`：`chat-route.ts` 25 / `utils/export-chat.ts` 27 / `session-window.ts` 15 / `agent/teams/prompts.ts` 112 / `team-native-control.ts` 25） | 204 | ✅ EXIT=0 |
| T-111 | S-340 | `src/main/lib/agent-history-store.ts`（batch `main`） | 269 | ✅ EXIT=0 |
| T-112 | S-321 | 宠物整片（7 个 `lib/pet/*` + 4 个 `stores/pet-*-store.ts`） | 1109 | ✅ EXIT=0 |
| T-112 | S-321 | 翻译整片（`translate-agent-service` / `translate-service` / `stores/translate-store`） | 711 | ✅ EXIT=0 |
| T-113 | S-347 | `PluginPanel.tsx` 的 `ChannelPanel` 死导出（恒 `return null`）+ `use-chat-actions.ts` 的 `sendImplementPlanInNewSession` 空函数 | — | ✅ |
| T-114 | S-321 | 通道白名单 16 条 pet 通道 + 3 条 Rust 事件名 | — | ✅ |

**累计：删除 46 个文件、净减 4461 行（290 插入 / 4751 删除）。**

### 6.3 T-112 的关键发现：两整片死区

`pet` 和 `translate` 不是「几个文件没用」，是**整条功能链从没接进本仓**：

- `lib/pet/` 7 文件 + 4 个 pet store **零外部引用**，靠 `path.normalize` 对齐分隔符后才确认闭环（之前分隔符不一致，`lib/pet\index.ts` 和 `lib/pet/index.ts` 匹配不上，误判成"有引用"）。
- translate 三件套同理。

### 6.4 T-114：通道白名单的连带清理

删了实现文件还不够，**IPC 白名单还留着 16 条 pet 通道**，会让人以为功能存在：

- `messagepack-channel-routing.ts`：14 条 `pet-*` / `pet:*` invoke 通道 + 3 条 pet 事件名。
- `session-window:open` / `session-window:focus-if-open`：对应源文件已在 T-113 删除，通道一并清。
- `ssh-window:open` **有真实功能，保留**。
- Rust `events.rs` 的 `MESSAGEPACK_EVENTS`：删 3 条 pet 事件名。
- 主进程 / C# 侧 pet handler 计数：`Select-String '\bpet'` 只命中 1 条，且是 `AgentRunContextPolicy.cs:67` 的英文注释误报 ⇒ **无真实 handler**。

**判据：删实现文件时必须同步清通道白名单，否则「删了代码但通道还在」比留着代码更危险——它让后续排查以为功能是好的。**

### 6.5 仍然不纳入的

| 主仓 | 内容 | 为什么不纳入 |
|---|---|---|
| S-325 / S-326 / S-327 | 分层章程 / Agent 目录 140 → 24 | **架构重构**，30+ 刀。本仓主线是跑通壳 + 内存，不是整理主仓结构 |
| S-328 系列（S-333~S-338） | 手写 SQL 收口到 `Db*Store`，7 张表 | **架构重构**。零功能变化，动一大片 C# |
| S-331 / S-343 | 文档路径失效 / GBK 混杂 | 修文档 |
| S-332 / S-344 | renderer 8 处 + main 59 处 `console.log` | **日志规范**，不是缺陷。但本仓数字与主仓逐字一致（8 / 59），哪天要清可以照搬 |
| S-349 | 两处注释还写着「选择器是桩」 | **并进 T-105**，修完实现同步改注释，不单开编号 |
| S-322 / S-323 / S-324 | 会话驻留闸 / 请求体裁剪 / span 化 | **本仓已实现**（T-040 / T-049 / T-048），方向是反的，别同步 |

---

## 六之二、第二轮同步（2026-11-07，主仓 S-345~S-350）

主仓又推进了 6 个提交。逐条核对本仓现状，**只有 1 条 + 1 条补充要跟** ——
其余要么本仓早就是修好的版本，要么是架构重构（按 §6.5 判据不纳入）。

### 逐条核对结果

| 主仓 | 内容 | 本仓现状 | 处置 |
|---|---|---|---|
| S-345 | `isBrowserToolName` 恒 `return false` 桩 | **已是真实现**（`browser-tool-names.ts` 8 条工具的 `Set`） | 不用跟（早前同步过） |
| S-346 | 图片生成重试按钮（后端从没产出过该状态） | `image-tool-retry.ts` **已删**；`ImagePluginToolCard` 305 行 vs 主仓 304，搜 `retry` **零命中** | 不用跟 |
| S-347 | 三处死代码 | `ChannelPanel` 已删 ✓ / `team-native-control.ts` 已删 ✓ / **`createPlanModeInlineToolHandlers` 还在** | ← **T-113 漏网** |
| S-348 | 浏览器卡片兜底回显工具名 | **已同步**（`summary.ts:159` 是 `return ''`，`buildDeviceSummary` 在 162 行） | 不用跟 |
| S-349 | 两处注释还写「选择器是桩」 | 并进 T-105 | 不用单开 |
| S-350 | `selectSessionScopedAgentState` 假参数 + 216 行测试 | `_options` 还在，4 处调用传 `{ mode: 'coarse' }` | ← **T-119** |

### T-113 的账要认

T-113 当时写的是「S-347 漏网的三处」，表格里列了 2 处（`ChannelPanel` +
`sendImplementPlanInNewSession`），**`createPlanModeInlineToolHandlers` 从头到尾没做**。
这是登记和实际不符 —— 比漏记更糟，因为它让人以为清完了。

`plan-tool.ts:11` 那个空函数返回 `{}`，全仓命中 1 处即定义处，零调用方。现已删。

### T-119 为什么值得跟（不只是清死代码）

```ts
// 删掉的假参数
export function selectSessionScopedAgentState(
  state: AgentStore,
  sessionId: string | null | undefined,
  _options?: { mode?: string }   // ← 从来没实现过两档粒度
)
```

真正的价值不在这 3 行，在**它旁边的缓存契约**：这个选择器的返回值直接进
`useAgentStore(selector)`，zustand 用 `Object.is` 比对。**缓存里 6 个 `===` 任何一个
写错，订阅方就无限重渲染** —— 正是兄弟反复骂的「聊几轮内存上 G、列表卡死」的机理。

本仓此前对这块**零测试覆盖**。移植主仓那份 216 行 `tests/session-scoped-agent-state/`，
12 条用例：

| 用例 | 钉住什么 |
|---|---|
| 空会话 ⇒ 同一 `EMPTY_SELECTION` 引用 | 空会话不能每次造新对象 |
| 缓存命中 ⇒ 同一引用 | zustand 不重渲染的底线 |
| 只换引用、内容相同 ⇒ **必须**重算 | 不能靠内容猜（immer copy-on-write 产物形态） |
| 超 32 会话清表后值仍正确 | 容量上限不是靠丢数据实现的 |
| `signature` 只在计数/运行状态变化时变 | 下游粗比对的口径 |
| `reset` 后返回新引用 | reset 不能是空操作 |

**判据：清死代码时如果旁边有「不变量」性质的逻辑（缓存/引用/契约），顺手补测试，别只删。**

`npm test` 134/134（原 133 + 新增 1）。

---

## 七、第三轮同步（2026-11-07 晚，主仓 243 条全量重扫）

前两轮是「按主仓新增提交追」，这轮换成**按主仓全量需求台账反查**：主仓 `docs/plans/**/S-*.md`
共 **243 条**，逐条到本仓核当前状态。

> 主仓 HEAD 仍是 `a0bec68f`（11-06 21:16），自第二轮之后**没有新提交**。
> 所以这轮的增量不来自「主仓又修了什么」，而来自「前两轮漏扫的旧条目」。

### 7.1 筛法

```powershell
node scripts/probes/s-index.mjs D:/claw/wishful-claw/docs   # 243 条 -> s-index.tsv
```

243 条里按「状态行 / 性质行出现 缺陷 | bug | 修复」筛出 **27 条**。再逐条到本仓搜真实符号。
其中 **20 条本仓已同步或本仓更强**（前两轮已覆盖），**7 条是真缺口**，另有 **1 条两仓都坏**。

### 7.2 本仓已同步，别再动（20 条，重点几条）

| 主仓 | 本仓现状（实测） | 判据 |
|---|---|---|
| S-315 工具 run 折叠判据 | `execution-outline.ts` **520 行**，`sealed` 已在 L73/L353/L388 | 本仓 T-065，**比主仓 320 行版本更早做** |
| S-319 空白 thinking 断工具链 | `chat-message-blocks.ts` 两仓**同为 116 行**，差异只有注释前缀（本仓写 `T-065（主仓 S-319）`） | 逐行 `Compare-Object` 只出 4 行注释 |
| S-317 请求头编辑/保存两态 | `RequestHeadersEditor.tsx` 本仓 311 / 主仓 312，`editingIds` `saved` `dirty` 齐全 | L88-L167 |
| S-345 `isBrowserToolName` 恒假 | `browser-tool-names.ts` 25 行，L12 是 `new Set<string>([` | T-104 |
| S-346 图片重试死 UI | `resolveImageGenerateRetry` 全仓 **0 命中** | T-106 已删净 |
| S-348 卡片裸英文 | `SET_DEVICE`/`setDevice` 22 处，`summary.ts` 兜底已改空串 | T-107 |
| S-341 `ProjectTerminalDock` 空壳 | 文件**已删** | T-108 |
| S-339 大小写重名 | 小写 `error-boundary.tsx` **已删**，只留 `ErrorBoundary.tsx` | T-109 |
| S-342 两个空实现 | `selectSessionScopedAgentState` 9 处真实调用（`useMessageListData` / `MessageList` / `SubAgentCard`） | T-105 |
| S-322 / S-323 / S-324 | 本仓 T-040 / T-049 / T-048，方向是**本仓 → 主仓** | 见 §1.2 |

S-328 系列（S-333/334/335/336/337/338）全是 **DB 访问收口重构**，性质不是缺陷，按 §6.5 不纳入。
S-336 的 `ListForRestore` 本仓零命中属正常 —— 那是重构产物，不是修 bug。

### 7.3 真缺口 7 条 → T-141 ~ T-147

| 主仓 | 缺陷 | 本仓证据 | 编号 | 优先级 |
|---|---|---|---|:---:|
| **S-305** | 插件卡片渲染通道断：产得出、解析不了 | `extension-result.ts` 本仓 **6 行空桩** vs 主仓 **73 行**；`parseExtensionToolResult()` 恒 `return null` | **T-141** | **P0** |
| **S-314** | 热记忆变更后系统提示不重建，提示里是过期快照 | `MemoryPathResolver.cs` 本仓 **83 行** vs 主仓 114（缺 `ResolveScope`）；`memoryFullInjection` 本仓 **0 处** vs 主仓 6 处 | **T-142** | **P0** |
| **S-309 §4.3** | 工具执行中不显示实时耗时，看不出「在等」还是「卡住」 | `useLiveElapsed` 本仓 **0 处** vs 主仓 7 处；`ToolCallCard/index.tsx` 本仓无 `useLiveElapsed` 引入 | **T-143** | P1 |
| **S-313a** | 新建项目不落工作流规范与模板 | `WorkflowTemplateWriter.cs` 本仓**缺失**，主仓在 `WishfulClaw.Infrastructure/Workflow/` | **T-144** | P1 |
| **S-318 刀 3** | 会话绑定的服务商被移除后不回落全局 ⇒ 发消息拿不到 provider、模型选择器显示空名 | `session-model-resolution.ts` 本仓 **183 行** vs 主仓 199，缺 `const fallback = resolveProviderAndModel(...)` 整块 | **T-145** | P1 |
| （两仓都坏） | AI 生成提交信息恒返回空串，点按钮必报失败 | `generate-commit-message.ts` **两个函数都 `return ''`**，主仓同样 | **T-146** | P2 |
| **S-332 残留** | renderer 裸 `console.log/debug` 未清完 | 本仓独有 **8 处**（主仓独有 0 处）：`agent-bridge-streaming.ts:24`、`agent-bridge.ts:145`、`use-channel-auto-reply.ts:373`、`use-chat-actions.ts:176`、`optimizer.ts:162/215`、`BottomTerminalDock.tsx:103`、`session-slice.ts:218` | **T-147** | P2 |

**两仓共有的 9 处 console 不算缺口**：`agent-stream-receiver.ts:129` + `explorer-slice.ts` ×8，主仓也有，属 S-332 的已知豁免范围，别当欠账。

### 7.4 排在前面的理由

**T-141（S-305）放 P0 不是因为「卡片不好看」**：C# 侧
`ExtensionHttpToolExecutor.Http.cs:90` 的 `EncodeExtensionToolResult` **一直在产出**
`__wishfulClawExtensionResult` 标记，渲染侧 `parseExtensionToolResult()` 恒返回 `null`
⇒ 插件每次都白跑一遍，用户只看得到一段裸 JSON。**这是「功能整类不存在」，不是样式问题。**

**T-142（S-314）放 P0 是因为它污染 AI 的判断**：`BuildMemoryContext` 拼提示时算 scope、
算 cacheKey，两处一旦分叉，缓存键就和提示内容脱钩 —— 表现是**改过的记忆永远读不到**，
AI 一直按过期快照干活。本仓 `PromptBuilder.cs:238` 是内联写法（主仓已收进 `MemoryPathResolver.ResolveScope`）。

### 7.5 这轮的判据教训

**别用「文件名:行号」做跨仓对比。** 第一遍我拿 `Compare-Object` 比
`Select-String` 输出，七份文件全被判成「仅主仓有」—— 因为行号偏移几位就整行不同。
改成**先比文件是否存在 → 再比行数 → 再逐行 diff**，误判消失。

```powershell
# 正确姿势
$a = Get-Content $local -Encoding UTF8
$b = Get-Content $upstream -Encoding UTF8
Compare-Object $a $b | ForEach-Object { "$($_.SideIndicator) $($_.InputObject.Trim())" }
```

**另一个坑**：PowerShell 读无 BOM 的中文脚本会乱码报 `字符串缺少终止符`，
用 `powershell -NoProfile -File` 跑存盘脚本时，**含中文一律存 UTF8 with BOM**，或干脆写纯 ASCII 脚本。

---

## 八、下次评估怎么查（可复跑）

```powershell
# 1) 主仓新增了哪些需求
cd D:\claw\wishful-claw
Get-ChildItem docs\plans\iter-v3-*\requirements -Filter "S-*.md" | Sort-Object Name | Select-Object -Last 30

# 2) 只看性质是缺陷的（本文件的筛法）
foreach ($f in Get-ChildItem docs\plans\iter-v3-8\requirements -Filter "S-*.md") {
  $c = Get-Content $f -Raw -Encoding UTF8
  if ($c -match '\*\*性质\*\*[：:]\s*([^\r\n|]+)') { "$($f.BaseName)`t$($matches[1].Trim())" }
}
# 没写「性质」行的，读状态行里有没有「缺陷」

# 3) 到本仓核复现（判据：搜真实符号，不搜注释）
cd D:\claw\wishful-work
Select-String -Path (Get-ChildItem src -Recurse -Include *.ts,*.tsx) -Pattern "<符号名>"
```

**判据纪律**：主仓的「已修复」不等于本仓「需要修」，也不等于本仓「不需要修」。每一条都要在本仓跑一次搜索，看真实符号的当前状态。上面六条都是这么核实出来的 —— 六个全部复现。
