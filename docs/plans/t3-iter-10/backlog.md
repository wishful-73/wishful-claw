# t3-iter-10 欠账登记台账（2026-11-21 立）

> 用途：本迭代「不接新功能，只销账」。这份台账是**「还有哪些没做」的单一入口**，
> 逐条带代码坐标、严重度与当前归属。做掉一条就把该行状态改掉，并补 commit / 证据。
>
> 登记纪律：**登记 ≠ 开工**。老大没点单的条目一律不动手（AGENTS「迭代范围必须先与老大确认」）。
> 老大 2026-11-21 09:40 口径：**b 不处理**（重复投递那事已处理过，说的是别的情况）；
> **d 先核实能不能兼容**；**其余先梳理登记**。

## 一、老大已拍板 —— 不在待办里

| # | 项 | 拍板口径 | 核实结论（2026-11-21） |
|---|---|---|---|
| b | 微信渠道重复投递 | **不处理** —— 老大原话「之前说的重复投递是其它的情况，已经处理过的」 | 知识库 `bugs.md` 该条本身已标「🟡 已修复，待更新软件后实测确认」；本条不再跟踪。旧坐标 `src/hatch/…` 在本仓不存在，实际在 `src/host/channels/providers/weixin/weixin-service.ts`（`handleIncomingMessage`） |
| d | 插件「压缩会话」是 no-op | **先核实能不能兼容；不能就退化成文本输出** | **本仓已无这条链路，没有可兼容的对象** —— 见 §2.1 |

### 2.1 d 条核实：链路已被 S-292 删除，不是「no-op」而是「不存在」

知识库 `bugs.md` 那条（2026-10-30）指的是一次历史缺陷：渠道插件命令 `/compress` →
`db/messages-compact-session` → `DbMessageCompactTools.CompactSession`，
而 `TryCompactMessageContent` 只认 `content` 是 JSON Array，S-285 之后 `content` 是纯文本 ⇒
全部跳过 ⇒ `compacted = 0` ⇒ 回假话「Context is already compact.」

**那个修法在主仓 v3-iter-6 已经落地了（S-292，2026-11-02），决策是「删命令」**：
删 `handleCompress` + 命令注册 + `messages-compact-session` 端点 + `CompactSession` 与三个
compaction 辅助，`DbMessageCompactTools.cs` 只留 `UsageStats`。本仓代码基线已含这次删除。

**本仓实测（2026-11-21）**：

| 检查 | 结果 |
|---|---|
| `src/runtime/WishfulClaw.Infrastructure/Db/DbMessageCompactTools.cs` | 全文 142 行，只有 `UsageStats`，无 `CompactSession` / `TryCompactMessageContent` |
| 全 `src` 搜 `messages-compact-session` / `CompactSession` / `TryCompactMessageContent` | **0 命中**（只在 `docs/archive/main-repo/` 的历史文档里） |
| `src/host/channels/*.ts` 搜 `compress` / `compact` | **0 命中** |
| 界面「压缩会话」主路径 | ✅ 完好：`src/renderer/src/hooks/use-chat-actions.ts:593 compressSessionContext` → worker `agent/compress-context` |
| dsh 插件宿主侧（`src/host/extensions/*.ts`）搜 `compress` / `compact` | **0 命中** —— 宿主没有向插件开放压缩能力 |

⇒ **结论**：这条在 WishfulClaw 里已经没有对应代码，谈不上兼容或退化。
若老大指的是**某个具体插件**上的压缩按钮点不动，请点名插件名 + 入口，再单独立单（用下一个可用号）。
（原写「再单独立单（T-453）」是笔误：T-453 已给了 f 条门面误判，别拿它顶这个坑。）

**「退化成文本输出」这条口径存档备用（且已有现成落点）**：将来若要恢复渠道压缩，因 provider payload 的唯一真源在
渲染层（`resolveSendModel` + `buildProviderPayload`），main 侧无法真压；届时只允许回**纯文本**，
**不得**再出现「Context is already compact.」这类假话（留假话比没有这个命令更糟）。

现成机制：`src/host/channels/plugin-commands.ts:83-100` 的 `CommandResult.rewriteContent` ——
命令可以把消息**改写成自然语言后交给 agent loop**（`return result.rewriteContent`），而不是自己在 main 里干活。
所以「兼容」最省事的一条路是：`/compress` → 返回 `rewriteContent: '压缩当前会话上下文'` → 由 agent 用它自己的
压缩工具真压，main 侧一行 provider payload 代码都不用碰。若 agent 侧没有对应工具，就只回一句纯文本说明。
**这仍是一条新功能（要重新注册命令），不在本迭代「只销账」的范围内 —— 等老大点名再动。**

### 2.2 两条校验顺便把坐标钉死了

| 文件 | 现状 |
|---|---|
| `src/host/channels/plugin-commands.ts` | 注册命令只有 `help` / `new` / `init` / `status` / `stats` 五个，**无 `compress`** |
| `src/host/channels/plugin-command-handlers.ts` | 搜 `compress` / `compact` **0 命中** |

## 二、真 bug（已立需求单，待老大点单）

| # | 单号 | 项 | 坐标（2026-11-21 已核存在） | 严重度 |
|---|---|---|---|---|
| a | ~~无~~ | ~~宿主路由没兜住插件的 `/api` 子路径~~ —— **已由 T-444 关闭** | `client-plugin-routes.ts:204`（`createConnectionRouteHandler`）+ `client-plugin-boot.ts:197-200`（挂在 `/api/*` 最后一遭）；T-444 真机三判据全过（2026-11-20） | 已阴 |
| c | [**T-454**](requirements/T-454.md) | 全局任务没有单一事实源 —— **四刀全部实施**（`2d7ceda` 分页 / `f840e82` artifacts 列 / `6e61525` `get_project_status` / `4cb0097` 压缩快照），**待真机验收** | `DbGlobalTaskDispatchTools.cs`、`DbGlobalTaskTools.cs:120`、`DbProjectStatusTools.cs`（新）、`ProjectProgressSnapshot.cs`（新） | P2 |
| e | [**T-455**](requirements/T-455.md) | `DbCronTools.List` 偶发 `ObjectDisposed_Generic` —— **已取证 + 诊断点落地**（`5cc585e`），根因未定位，降级为观察项 | `DbCronTools.cs:15`、`DbService.cs:11-57`、`DbClient.cs:88/98-111` | P3（观察） |
| f | [**T-453**](requirements/T-453.md) | `uiConversation` 桩被门面误判成 Cordis Context —— **已实施**（`6aa00fc`），人眼判据 2026-11-22 实测无命中，待老大确认 | `guard.ts:129-148`、`dsh-ui-conversation.ts:30-47` | P3 |
| g | [**T-456**](requirements/T-456.md) | client 半缺服务照样装载 → 渲染期整屏 `useSession is not a function`（host 半已正确判不可用，client 半不认这结论）—— **已实施**（按「插件 × 座位」收敛崩溃兜底：`crashedSeats` 账本 + 红条带计数 + 日志只说一次），待真机验收。「按 inject 不装载」方案已实测否决（会连能用的插件一起拦） | `slot-outlet.tsx`、`dsh-slot-names.ts`、`ErrorBoundary.tsx`、`client-host.ts`、`sidebar-plugin-items.tsx` | P2 |
| h | [**T-457**](requirements/T-457.md) | 磁盘有目录、`extensions.json` 无条目的插件被补成「已启用」⇒ 没装过的插件也占座、还关不掉（`changed` 判断写在 `GetOrCreateState` 之后，永远不落盘）—— **已实施**（`346a6ed`，反转 T-448 口径），待真机验收 | `ExtensionStateStore.cs`、`ExtensionManifestStore.cs`、`extension-enablement.ts` | **P1** |
| i | [**T-458**](requirements/T-458.md) | DSH 市场弹窗透明 —— **已实施**（`5e60f11`）：CDP 取证表明 dev 浅色下不复现（弹窗根 `rgb(244,247,251)` 不透明，906 张卡 55 painted / 145 transparent），按「补 token + 宿主兜底不透明」收口，待正式包真机看 | `tokens.css`、`plugin-center-dialog.tsx`、`plugin-center-market-host.tsx`、`style-registry.ts` | P2 |
| j | [**T-459**](requirements/T-459.md) | 插件装完没有更新通道：不记来源、无版本比对、无更新入口 —— 市场本体也只能卸了重装。**三刀已实施**：`source` 透传 / `update-check.ts`（+30 项单测）/ 面板按钮复用安装管线 | `ExtensionManifestNormalizer.cs`、`extension-types.ts`、`ExtensionPanel.tsx`、`lib/extensions/update-check.ts` | P2 |
| k | [**T-460**](requirements/T-460.md) | 卸载不清 T-438 的投影 ⇒ 悬空 junction + 幽灵依赖（市场读门面读到的是尸体）—— **已实施**：卸载前撤投影 + 每进程对账；受控实验：清掉悬空两条、真实目录一条未动 | `ExtensionProfileProjection.cs`（新）、`ExtensionManifestStore.cs` | P2 |
| l | [**T-461**](requirements/T-461.md) | 市场点「停止」停不掉：entry 没有 `update`、`fiber` 是构造时的死快照 ⇒ 市场账面 `ok=true`、宿主一动不动 —— **已实施**（`5258e81` + `b875947`），待真机验收 | `extension-service-stubs.ts`、`extension-enablement.ts`、`extension-js-runtime.ts`、`client-plugin-boot.ts` | **P1** |
| m | [**T-462**](requirements/T-462.md) | 市场「已安装」页空着：市场只认门面 `extensions/package.json` + `node_modules/<pkg>`，而 T-438 只在安装那一刻补投影，老插件从来没登记过 —— **已实施**（`afa4a17`）：worker 启动对账补 `dependencies`，TS 侧 `profile-links.ts` 补 junction | `ExtensionProfileProjection.cs`、`profile-links.ts`（新）、`extension-js-runtime.ts` | P2 |
| o | [**T-464**](requirements/T-464.md) | 侧栏同一个市场两扇门：内置「DSH市场」（弹窗容器）+ 市场插件自己注册的「插件市场」（全页），互不知情 ⇒ 内置项改为**运行时判据**让位（座位里市场那条在且没崩才隐藏），市场没装/没起来/崩了时内置入口自己回来 —— **已实施**，dev 壳实测侧栏只剩 1 条 | `components/layout/WorkspaceSidebar.tsx:78-86,245-262` | P2 |
| p | [**T-465**](requirements/T-465.md) | 市场两个现场问题：① 卡片「…」菜单**透明**（我们 vendor 的 primitives 少了 6 条**组件级** token，`--dsw-menu-surface-fill` 等算出来是空）；② 已安装页点**卸载没反应**（壳契约 `desktopPnpm` 认 `remove` 却从来没实现，只回一句人话判 1）—— **已实施**：token 一次补齐 + `remove` 真接 worker `extension/remove`（盘上判据 + 广播 `extension:state-changed`），卸载单测 4 条新增 | `vendor/dsh-primitives/tokens.css`、`src/host/extensions/desktop-pnpm.ts`、`tests/desktop-pnpm/program.ts` | **P1** |
| n | [**T-463**](requirements/T-463.md) | 市场「任务」页说「composer-plus 设置面板读不到配置」—— 两件事：① 我们确实没提供 `configForms` 服务（官方 `dsh-client-locale` 与 composer-plus 都 `inject` 它）**已实施**；② 那行提示本身是市场的静态判据（拿 `configForms.get('locale')` 比 **loader 条目 id**），我们壳里没那套条目 ⇒ **补服务也消不掉，不做伪造** | `lib/plugins/dsh-client-runtime.ts`、`lib/plugins/dsh-config-forms.ts`（新）、`tests/dsh-config-forms/program.ts`（新） | P2 |
| q | [**T-466**](requirements/T-466.md) | 「自媒体工作台」面板一句「工作台加载失败：未授权」—— 插件照 dsh 契约自己把门（`connection.requestRejection`），上游那道门后半截查**浏览器登录 cookie**，而我们的请求是渲染层经 IPC 代发的、永远拿不到 ⇒ **已实施**：宿主代发时盖进程级随机 token（`x-wishful-host-request`），在 connection 实例上就地补丁只改 `requestRejection`，带标记放行、其余照上游判；单测 4 条 | `src/host/extensions/host-request-trust.ts`（新）、`extension-http.ts`、`extension-vendor-services.ts`、`tests/host-request-trust/program.ts`（新） | **P1** |
| r | [**T-467**](requirements/T-467.md) | 侧栏「插件市场」要排第一 —— 原来 `resolveList` 按插件自己声明的 `priority` 排，位置归插件说了算 ⇒ **已实施**：官方市场条目在宿主侧固定提到最前（稳定排序，其余不动），认市场的尺子复用 `isOfficialMarketId`；单测 +5 | `lib/extensions/sidebar-order.ts`（新）、`components/layout/sidebar-plugin-items.tsx`、`tests/dsh-market-entry/program.ts` | P2 |
| s | [**T-468**](requirements/T-468.md) | 插件读不到宿主的模型列表：`dsh-media-desk` 的助手模型选择器读 `ctx.get('llm').listProviders()/listModels()`、`ctx.get('agentDefaultModel').currentSelection()`，而我们**一个都没提供**（服务名单里没 `llm`）⇒ **已实施**：挂 vendor `LlmRuntime` + 注册一个宿主 adapter（目录读 `ai-provider`，HTTP 那一跳交给 Worker `provider/complete`），provider 变了就 `replace()` 换表；单测 6 条 | `src/host/extensions/host-llm-service.ts`（新）、`host-llm-mount.ts`（新）、`extension-js-runtime.ts`、`extension-service-stubs.ts`、`tests/host-llm-adapter/program.ts`（新） | **P1** |

> **2026-11-22 19:46 口径变更（老大原话登记）**：
> 「未启用的插件怎么也占用了插槽，只有安装并且启用的插件才可以」⇒ 立 h（T-457），
> **反转 T-448 的「缺条目 = 启用」**；
> 「dsh市场弹窗怎么变成透明了？」⇒ 立 i（T-458）；
> 「市场本身怎么更新」⇒ 立 j（T-459）。
> 三单的刀序：**h → i → j**（j 内部再分三刀）。
>
> **2026-11-22 20:37 口径补充**：「侧栏还显示未启用的生图工坊」与「市场里两个已启用插件停不了」
> ⇒ 立 l（T-461）。这两句看着是两个问题，查下去是**同一个**：市场停用走 loader entry，
> 而我们的 entry 是只读的，它改不动宿主那本账。
>
> **2026-11-23 10:0x 口径补充**：老大转述市场提示「composer-plus 设置面板读不到配置…插件客户端应该改成读那个」
> ⇒ 立 n（T-463）。查下去是**我们这边缺服务**：`configForms` 从来没提供过，官方 locale 插件自己也读它。
> 10:5x 补：市场升到 1.80.0 后找到那句话的出处（`lib/verify.js:847`）；它量的是 loader 条目 id，
> 不是服务 —— 服务照补，提示照亮，两件事分开记。

> **2026-11-23 11:0x 口径补充**：老大截图「左侧本身DSH市场就是插件市场，现在又放出来插件市场。这就两份了」
> ⇒ 立 o（T-464）。查下去不是两个市场，是**一个市场的两扇门**：内置项是 T-432 的容器入口，
> 市场插件装好后自己在 `sidebar.item` 又注册了一条。修法用运行时座位判据让位，兜底不丢。

> **2026-11-23 11:2x 口径补充**：老大截图市场「更多」菜单透明 + 报「已安装里面点击卸载，卸载不掉失败了」
> ⇒ 立 p（T-465）。查下去两件事毫无关系：前者是我们少喂 6 条组件级 token，后者是壳契约里 `remove` 这个词
> 一直没实现（市场只看得见 `exitCode`，所以表现成「点了没反应」而不是报错）。

> **2026-11-23 11:47 口径补充**：老大截图「自媒体工作台」面板红字「工作台加载失败：未授权」，问「这个是我们的问题还是，插件本身的问题」
> ⇒ 立 q（T-466）。**是我们的问题**：插件按上游契约自己把门，我们给它的 `connection` 缺了「宿主内部请求」这一档身份，
> 它只能把 IPC 代发的请求当浏览器请求判，于是永远缺那个 cookie。

> **2026-11-23 12:05 口径补充**：老大「插件市场我希望排序在第一」⇒ 立 r（T-467）。
> 查下去不是市场插件写错 `order` 的问题，而是**侧栏位置一直归插件说了算** —— 我们的导航区不该这样。

> **2026-11-23 13:52 口径补充**：老大「现在还是提供的不足，我看到插件自媒体工作台需要获取模型列表，然后拿不到我们的模型列表」⇒ 立 s（T-468）。
> 同 T-466 一类：插件没写错，是我们少给了一整面服务（`llm` / `agentDefaultModel`）。
> 边界当场划清：**不桥工具调用、不桥图片、不做真流式**，`provider/complete` 回多少就是多少。

> **2026-11-23 14:14 口径补充（这一轮的转向）**：老大「`D:\claw\deepseek-harness` 多看源码，
> 包括需要更新最新源码，我们相当于是自定义的 dsh 客户端了」⇒ 立 t（T-469）、u（T-470）、v（T-471）。
> 不再「来一个插件查一次」，先把上游基线落到盘上（[`docs/upstream-baseline.md`](../../../docs/upstream-baseline.md)：
> 基线 commit、依赖版本、vendor 映射、座位/token/服务面差异、同步流程、4 个可重跑探针）。

| # | 单号 | 项 | 坐标 | 状态 |
|---|---|---|---|---|
| t | [**T-469**](requirements/T-469.md) | 上游基线缺失：副本落后 8689 提交、依赖 0.2.2-rc.5 无对照 | `docs/upstream-baseline.md`（新）、`.wishful-work/notes/probe-slot-parity.mjs` 等 4 个探针 | ✅ 已实施（上游 `4b399c39a6`） |
| u | [**T-470**](requirements/T-470.md) | `--dsw-*` 缺口无分母：上游 237 / 我们 70；真缺口是已装插件引用的 22 个 / 120 次 | `vendor/dsh-primitives/tokens.css` | 🔧 已实施（70 → 92，探针 `missing: 0`），待真机 |
| v | [**T-471**](requirements/T-471.md) | 座位名 1 个自造（`conversation`）；上游 `conversation.*` 52 个我们只覆盖 3 个 | `lib/slots/registry.ts`、`lib/slots/dsh-slot-names.ts` | 🔧 刀 1 已实施；刃 2（按需补座位）待定范围 |
| w | [**T-472**](requirements/T-472.md) | 插件里的图/视频全破图：私有路由只挂在插件闭包 fetch 上，`<img>` 打到页面 origin 的静态兜底（Vite / `tauri.localhost`，200 `text/html`）；`PluginHttpResponse.body` 只收 string，二进制也过不去；合成 `res` 不是流 | `sidecar/runtime/plugin-http-server.mjs`、`lib/extensions/client-plugin-boot.ts`、`extensions/extension-http.ts`、`extensions/extension-js-handlers.ts`、`lib/extensions/client-plugin-routes.ts` | ✅ 已实施（4.1 二进制通道 + 4.2 本机出口/<base> + 真 Writable，10/10 单测）；dev 看板 25/25 封面有像素 |
| x | [**T-473**](requirements/T-473.md) | T-472 的残余缺口：插件用以 `/` 开头的绝对路径引资源时 `<base>` 盖不住（页面 origin ≠ 资源 origin）；真解要页面同源 | ——（等现场证据再选方案） | 📋 已登记 |
| y | [**T-477**](requirements/T-477.md) | 宿主只发 `theme/change` 一个客户端事件 —— 市场订的 `command/executed` 永远不响（日志 6 次 WARN） | ——（取证后确认无需改代码） | ❌ **不做**（2026-11-24 取证改判）：`commands.register` 空壳 ⇒ 无事件事实源；代价见 §五 |
| z | [**T-478**](requirements/T-478.md) | 壁纸引擎右侧栏 tab 出不来：缺 `sidebarRightTabs` / `sidebarRight` / `shortcuts` 三服务 + `sidebar.right.pane.tab` 一座位（日志 3 次） | 渲染侧服务图（T-435 刀 A 之后）、座位渲染端 | 📋 已登记，P1，必须排 T-475 之后 |
| zz | [**T-475**](requirements/T-475.md) | `cordis.patch.yml` 补丁行从不装载 ⇒ 子包 8 行整族缺失（壁纸库永远 404） | `host/extensions/extension-patch-rows.ts`（新）、`extension-patch-loader.ts`（新）、`extension-js-runtime.ts` | ✅ 刀 1+2 已实施（路由 9→52，`/inventory` 200，9 行全绿）；刀 3 拆 T-479 |
| zzz | [**T-479**](requirements/T-479.md) | 行级启停：单独关掉一个 patch 行（持久化 + IPC + UI），当前无消费方 | ——（`extension-patch-loader.ts` 延伸） | 📋 已登记（P2，T-475 刀 3 拆出） |
> **a 这条的经验值得留给下一轮**：plan 里写「待开单」不代表真的还没修。
> 登记前查一眼同主题的历史单（a → T-444），比重新改一遍代码便宜得多。
> b（微信重复投递）与 d（插件压缩会话）已出局，见 §一。

## 三、验收债（代码已改，只差真人按过）

> 单据留在 `docs/plans/t3-iter-8/requirements/`，不搬（沿用 t3-iter-7 §2.1 口径）。
> 「真机」含 dev 壳；只有安装器行为必须用正式包。**「这条算通过」由老大定，agent 不许自己写已通过。**

| 批次 | 单据 | 一句话 |
|---|---|---|
| 装包与启动 | T-372 T-377 T-397 T-399 T-401 T-404 | 欢迎页/进度页、安装目录口径、工具审计、片头时序、设置页导航、免费对话标题色 |
| 进程与 sidecar | T-378 T-379 T-380 T-381 T-408 | 断线标死与重连对账、收尾日志、空闲回收不连坐 pty、日志等级、签到调度 |
| 插件体系 | T-383 T-385 T-386 T-387 T-389 T-390 T-417 T-418 T-419 | 主题运行时、客户端宿主流水线、座位注册、市场可用性徽标、安装流水线、ctx 门面、设备栏层级、设置页卡片单位、扩展执行器 cwd |
| 编辑与终端 | T-367 T-368 T-373 T-376 T-398 T-409 | 编辑工具参数边界、检索、快捷键注册可见、面板、候选弹层、快捷键迁移 |
| 面板像素与焦点 | T-402 T-403 T-410 | 免费对话独立窗、设置页卡片宽度、内置浏览器截图回执 |

外加迭代 9 移交的三条判据：

| 项 | 卡在哪 |
|---|---|
| T-426 判据 2/3/4 | 5/6 只有单测；市场端到端老大已确认，单项勾选待补 |
| T-443 判据 4 | 环境缺 550C，验不了 |
| T-447 判据 3 | 交 UI 实测；市场已跑通，勾选待补 |

**合计 28 + 3 = 31 条**。一条未销，整批留存本迭代。

## 四、待决策（老大未答，agent 不得代决）

> 现状取证 + 选项成本 + 我的倾向已整理成 [`decisions.md`](decisions.md)，这里只留索引。

| # | 问题 | 影响 | 我的倾向（可一句话否掉） |
|---|---|---|---|
| 1 | 自制市场页（`plugin-center-market.tsx` + `dsh-market.ts`）是否退役 | 留着 = 两套市场并存，入口/状态容易打架 | 先降级成「简易安装」兜底，退役等官方市场稳定后再谈 |
| 2 | T-423 `entries()` 返回哪些条目：全部已装扩展，还是只返回「能被市场管」的 | 返回少了显示不全；返回多了它会去管我们内置的插件 | 维持「全部已装」`fiber` 区分挂没挂 —— 现状即答案，写进口径不再翻 |
| 3 | primitives 的视觉语言要不要往我们自己的 UI 渗透 | 现在只挂在平台表上给插件用，我们自己的组件不碰 | 本迭代不动（token 越薄越好，T-458 就是缺 token 的教训） |

## 五、已知不支持（口径已定，别再翻 —— 老大点头前不改）

| 项 | 口径 |
|---|---|
| `dsh-composer-plus` 的 host 半要 `sessionQuery` / `sessionController`（背后是 dsh 整套会话引擎） | **不接**；状态如实显示 `waiting` |
| `dsh-chubby-whale` 缺本机 Python + `edge_tts` | **不内置 Python、不自动 pip install**；插件自己的降级链路照跑 |
| 代官方 `dshmarket` 实现市场协议 | 不做；市场是用户自装的上游插件，不跟着改 |
| 市场「聊天里的 `/find-plugin`」 / 插件命令通道（T-477） | **不做**（2026-11-24 取证改判）：宿主 `commands.register` 是空壳（T-413 §五），命令从不执行，`command/executed` 无事实源。找插件请走市场搜索框。真要做需另开「插件命令通道」单（注册表 + `/` 菜单 + 执行 + commandview 座位），**本迭代不做** |
| `agents` 服务（dshmarket 要「可派活的 agent 注册表」） | **不做**（2026-11-25 落地 [T-480](requirements/T-480.md) §8.2 分流）：我们是单 agent 运行时，没有「可派活的 agent 注册表」这种东西；真接 = 先做多 agent 派活，超出本迭代。造空壳会让市场以为「委托」半边能用，比缺席更糟。代价：市场那半边界面不出，不崩不挡主流程 |
| `codeRuntime` 服务（dsh-todo 要「插件能调的代码运行时」） | **不做**（同上）：我们有 shell 工具，但那是给 agent 用的工具，不是插件可调的代码运行时 API。造空壳会让待办以为能跑代码（`commands` 空壳的教训见 T-413 §五） |
| `approval` 服务（dsh-todo 要的审批面） | **不做**（同上）：工具审批面是真的（`ToolCallProcessor.Approval.cs`），但形状是我们的工具审批，不是 dsh 那个 `approval` 服务契约。真要接得先读上游接口并单独立单 —— **本迭代不做，也不留空壳** |

## 六、登记之外的现场事实（供排刀参考）

- ~~`dsh-progress-nudge` / `dsh-evokit` 在 `~/.wishful-work-dev/extensions/` 下目录缺失，原因未查~~ ——
  **已查（2026-11-22）并立单修掉**：它们不是「该装没装」，而是装过又卸了、门面没跟着删。
  真因与修法见 [T-460](requirements/T-460.md)；这两条脏数据已被启动对账清掉。
- `release/` 已有 `WishfulWork_2.0.4_x64-setup.exe`；`D:\tools\WishfulWork` **仍不是 2.0.4**，
  要铺新版得先让老大退出正式包（脚本不替人杀进程）。
- 遗留分支 `dev/t3-iter-6` 仍 `ahead 29`，是否清理未答。
- **启动日志里的 `extension assets skipped id=dsh-fs / dsh-todo error=tool "fs_read" kind must be "http" or "js"` 不是 bug**（2026-11-22 核实）：
  `CollectAssetDeclarations()`（`ExtensionManifestReader.cs:38`）只认 **native 插件**的 schema v1，它给每个目录跑一遍完整 `ReadManifest`；
  而 `dsh-fs` 这些是 Cordis 插件，走的是 `ExtensionManifestNormalizer`（那里 kind 允许 `cordis`）。
  两份判据不一致是**有意的**（两套 schema 各守各的），后果仅是每个 dsh 插件少一条 `assets` 声明 ——
  它们本来不走 native 资产管线，功能无损。代价是每次启动打两条 warn，**算噪音，未列入待办**。
- **市场「主题」点「使用」报 `not an installed theme` 是市场侧的判据缺陷，不是我们宿主**（2026-11-24 取证）：
  `dshmarket/lib/routes.js:4900` 判的是 `installed[name] && themeNames.has(name)`；
  `themeNames`（`lib/themes.js:96-150`）一是拿 registry 的 `entry.name`，二是拿**已装 spec 的 repo 身份**（`repoOfTarget(spec)`）。
  现场：registry 里这条叫 **`dsh-wallpaper-engine`**（同名的仓库还有 3 个），而 npm 包名是 **`dsh-plugin-wallpaper-engine`**，
  都已装 dependenc 写的是版本号 `1.4.3` ⇒ `repoOfTarget('1.4.3')` 为 `null` ⇒ 两条路都不命中。
  两条路都在插件自己的代码与 registry 数据里，我们改不了；错位只在「仓库名 ≠ npm 包名」，属于插件/市场登记不规范。
  可行的用户侧绕法（未验证）：把 profile `extensions/package.json` 里那条依赖改成 git spec（`github:elysia395/dsh-wallpaper-engine`），
  让 `repoOfTarget` 命中 —— 但要走一次 `pnpm install`，不建议代做。
- **「座位缺口 32 个」是假账（2026-11-24）**：`probe-slot-demand.mjs` 用 `text.includes()` 匹座位名，
  `root` 命中 `data-dsh-market-root` / `rootRef` / CSS 类名。真缺口以运行时日志
  `[dsh-slots] 座位未实现：X（Y 要它）` 为准 —— 实测 **7 个**（市场 6 + 壁纸引擎 1）。该探针已标弃用。
- **补丁分母（2026-11-24）**：已装插件共 **23 条** `cordis.patch.yml` 行，其中壁纸引擎 **17 条**
  （9 个 patch 文件 / 8 个子包）；我们装载 **0 条**。`node .wishful-work/notes/probe-patch-rows.mjs` 可重跑。
- **`client-graph.ts` 是孤岛死代码（2026-11-25 核实，未删）**：`src/host/extensions/client-graph.ts` 298 行，
  头部标 T-424「客户端插件发现与图生成（`WebBootGraph`）」；`CLIENT_ASSET_PREFIX` / `buildWebBootGraph` /
  `WebBootGraph` / `BASELINE_MODULES` 在 `src` 下**零消费**（只在本文件内互相引用），唯一调用方是它自己的
  `test:client-graph`（CI 125 项里占一项）。真正的客户端插件发现走 B 路线 `extension-client-bundle.ts`
  （T-390 刀 2 + T-484）。T-424 / T-425 两张单在 `requirements/` 下**不存在**（历史遗留）。
  零运行时影响，代价是 CI 多跑一项 + 误导后来人。**建议：本迭代不动，下一轮连同测试一起删**
  （删前只需确认 `BASELINE_MODULES` 那份宿主自带模块白名单没有别的用处）。
- **两份停用账并存（待观察）**：市场把停用记录写进 `extensions/cordis.patch.yml`（4 条 `disabled: true`），
  我们又有一本 `extensions.json.enabled`。目前两边结果一致（T-461 修完后由宿主落盘），但谁是真源没写死。
