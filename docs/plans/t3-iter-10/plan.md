# t3-iter-10：市场路由断链与迭代 9 移交欠账

> 分支：**`dev/t3-iter-10`**（2026-11-20 从 main `a4defbe` 切出）
> 状态：**🔧 进行中**
> 日期：2026-11-20 →｜新增需求从 **T-452** 起
>
> **目录**：一、为何开这一轮｜二、刀序｜三、移交欠账清单｜四、范围边界｜五、门禁基线
>
> **📊 总账在 [`ledger.md`](ledger.md)**（2026-11-24 立）：一页看清「做了什么 / 没做什么 / 必须做还是可忽略」，
> 每个数字都跟着产生它的命令。**排刀前先看总账，别再从单据里一条条翻。**

## 一、为何开这一轮

迭代 9 已收尾出包（2.0.4，tag `work-dsh-market-20261120`），但老大装上正式包之后立刻撞上一个
**迭代 9 的验收没覆盖到的真 bug**：

> 正式包打开 DSH市场，界面渲染正常，目录却报 `the catalog response carried no data`。

dev 壳里同一个插件、同一份 `client.js` 目录出得来 —— 这正说明迭代 9 的「市场端到端已通过」
是在 dev 里通过的，**正式包这一路没验过**。这不是新功能，是漏网。

所以这一轮不接新功能：先把这个断链补掉，再把迭代 9 明确移交的账逐条销。

## 二、刀序

| # | 单 | 一句话 | 状态 |
|---|---|---|---|
| 1 | [T-452](requirements/T-452.md) | 正式包 `/dsh-market/*` 没人认领，目录永远「carried no data」 | ✅ 已验收（`5ff7338`） |
| 2 | [T-454](requirements/T-454.md) 刀 1 | `list_global_dispatches` 分页（`limit`/`offset`/`total`），不再一次吐 1MB | ✅ 已实施（2026-11-21） |
| 3 | T-454 刀 2-4 | 产出物列 `artifacts` / 只读 `get_project_status` 聚合视图 / 压缩前进度快照 | ✅ 全部已实施（2026-11-21），待真机验收 |
| 4 | [T-453](requirements/T-453.md) + [T-455](requirements/T-455.md) | 门面误判 Cordis Context（已实施待真机验）+ `DbCronTools.List` 偶发 `ObjectDisposed`（已取证、诊断点已落地、降级观察项） | 🔧 实施完成，待真机/真复现 |
| 5 | [**T-456**](requirements/T-456.md) | 插件成片崩溃糊满屏 —— 按「插件 × 座位」收敛（日志 522 → 0） | 🔧 已实施，待真机验收 |
| 6 | [**T-457**](requirements/T-457.md) | 未启用插件照样装载占座：「有目录」被当成「已启用」 | 🔧 已实施（`346a6ed`），待真机验收 |
| 7 | [**T-458**](requirements/T-458.md) | DSH 市场弹窗透明（根因待 CDP 取证） | 🔧 已实施（`5e60f11`），dev 未复现，待正式包真机验收 |
| 8 | [**T-459**](requirements/T-459.md) | 插件（含市场本体）没有更新通道 —— 三刀：记来源 / 检查更新 / 执行更新 | 🔧 三刀已实施（`bd971d4` / `2cc714c`），dev 实测过，待老大真机点一次「更新」 |
| 9 | [**T-460**](requirements/T-460.md) | 卸载不清 T-438 投影 ⇒ 悬空 junction + 幽灵依赖（`backlog` §六-1「目录缺失」的真因） | ✅ 已实施，受控实验双判据通过（清残留 / 不误删） |
| 10 | 待定 | 验收债 31 条（28 + T-426/T-443/T-447 三条判据） | ⏳ 待老大排期 |
| 11 | 待定 | 三条待决策（自制市场页退役 / `entries()` 返回范围 / primitives 视觉语言）—— 取证与选项已整理成 [`decisions.md`](decisions.md) | ⏳ 老大未答 |
| 12 | [**T-468**](requirements/T-468.md) | 插件读不到宿主的模型列表（`llm` / `agentDefaultModel` 一个都没给） ⇒ 挂 vendor `LlmRuntime` + 宿主 adapter | 🔧 已实施，待真机验收 |
| 13 | [**T-469**](requirements/T-469.md) | 上游 `deepseek-harness` 源码基线：更新到 `dsh-v0.2.3-alpha.2`，把「对着谁做客户端」写成 [`docs/upstream-baseline.md`](../../../docs/upstream-baseline.md) + 4 个可重跑探针 | ✅ 已实施（2026-11-23） |
| 14 | [**T-470**](requirements/T-470.md) | `--dsw-*` 令牌按「上游定义 + 插件实际引用」补：22 条 / 120 次引用，定义数 70 → 92 | 🔧 已实施，待真机验收 |
| 15 | [**T-471**](requirements/T-471.md) | 座位名对齐：标出自造名 `conversation`（刀 1 已实施）；**刃 2 取证的 28 个已降级** —— 旧探针用 `includes` 子串匹配，运行时日志实测真实缺口只有 **7 个**（见 `ledger.md` §3.2） | 🔧 刀 1 已实施；刃 2 改为「按日志逐条补」 |
| 16 | [**T-472**](requirements/T-472.md) | 插件里的图全是破图：私有路由只挂在插件闭包 fetch 上，`<img>` 打到 Vite/`tauri.localhost` 静态兜底（200 `text/html`）；宿主 `PluginHttpResponse.body` 只收 string，二进制也会坏；合成 `res` 不是流，`pipe()` 当场炸 | 🔧 4.1 + 4.2 已实施；11-24 修掉「口令前缀打瘫市场」的回归（出口改只读），dev 复验通过；正式包待出包复核 |
| 17 | [**T-473**](requirements/T-473.md) | T-472 的残余缺口：插件用以 `/` 开头的绝对路径引资源时 `<base>` 盖不住（页面 origin ≠ 资源 origin） | ✅ 按丙落地（2026-11-24）：口径写进 `dsh-plugin-api.md` §八 第 8 条，运行时代码不动 |
| 18 | [**T-474**](requirements/T-474.md) | 壁纸引擎设置面板永远「宿主不可达」：插件把合成 `req` 当 Node `IncomingMessage` 用（`req.on is not a function`） | 🔧 已实施（`c33ef0b`），单测 12/12，`GET /settings` 500 → 200，待真机点一次 |
| 19 | [**T-475**](requirements/T-475.md) | 扩展的 `cordis.patch.yml` 补丁行**从不装载** ⇒ 子包 8 行的路由/界面整族缺失（壁纸库 `/inventory`、`/media`、`/preview`、字体集… 全 404） | 🔧 刀 1+2 已实施（2026-11-24）：路由 **9 → 52**，9 行全绿，`/inventory` 200；刀 3 拆 T-479 |
| 20 | [**T-476**](requirements/T-476.md) | 插件 HTTP 出口的 404/405 缺 CORS 头 ⇒ 跨源失败一律报 `Failed to fetch`，真答案（「没有插件认领」）被吃掉 | 🔧 已实施（`f5b6e80`），dev 重启后实测 404/405 + CORS 头均在 |
| 21 | [**T-477**](requirements/T-477.md) | 宿主只发 `theme/change` 一个事件 —— 市场订的 `command/executed` 永远不响（日志 6 次 WARN），`/find-plugin` 执行后界面不动 | ❌ **不做（2026-11-24 取证改判）**：`commands.register` 是空壳，命令从不执行，无 `(sessionId,name,result)` 事实可发；真要做 = 另开「插件命令通道」单 |
| 22 | [**T-478**](requirements/T-478.md) | 壁纸引擎右侧栏 tab 出不来：缺 `sidebarRightTabs` / `sidebarRight` / `shortcuts` 三个服务 + `sidebar.right.pane.tab` 一个座位 | 🔧 两刀已实施（2026-11-24）：三服务 + 座位 + 全局键位监听；dev 实测右侧栏出现「壁纸」tab、点开有内容、`Ctrl+Alt+W` 可开可关 |
| 23 | [**T-479**](requirements/T-479.md) | 行级启停：单独关掉一个 patch 行（`wallpaper-engine-glass` 这类），含持久化与 UI | 📋 已登记 **P2**，T-475 刀 3 拆出，**当前无消费方** |
| 24 | [**T-480**](requirements/T-480.md) | 插件页座位族 5 个（`plugins.tab` / `settings.plugins.tab` / `plugins.add.actions` / `plugins.detail.section` / `settings.section.icon`）+ 服务 3 个（`agents` / `codeRuntime` / `approval`） | 📋 已登记 **P2**；刀 0 = 老大已定「插件页走市场全页」，**但前置是 T-481** |
| 25 | [**T-481**](requirements/T-481.md) | agent 自己写插件、装给自己用：市场只认 npm/GitHub 装不了本地目录；宿主 `parseInstallSpec` 认绝对路径，但入口只在人手按钮上，agent 侧无工具 | 🔧 实施中 **P1**；刀 1 契约文档 + 刀 2 `ExtensionInstall` 工具已落地（`bf1a323`），dev 实测装成/启用/重载全通；判据 1「agent 全自动」待老大手验 |
| 26 | [**T-482**](requirements/T-482.md) | 从本地目录装插件必然失败：npm 建链接、收尾只认实体目录 ⇒「node_modules: 空」→ 回滚；连带纯 host 半插件卸载不掉 | ✅ 已实施 **P1**（`--install-links` + 跟随链接判定 + 认 `source.kind`），dev 实测装/卸全通 |
| 27 | [**T-483**](requirements/T-483.md) | 插件注册的快捷键在设置页里看不见也关不掉 —— `Ctrl+Alt+W` 是壁纸引擎按 dsh 契约自己声明的 `defaults`，我们只给了注册表、没给「看得见 / 能关」 | 🔧 **已实施**：覆盖层 + `registerOwned` 归属 + 设置页「插件快捷键」一段（`20/20`）；改键留待下一刀 |

> **T-469～T-471 是这一轮的转向**：老大 11-23 14:14 定口径「我们相当于是自定义的 dsh 客户端」——
> 于是不再「来一个插件查一次」，而是先把上游基线落到盘上（版本 / 座位 / token / 服务面 / 同步流程），
> 再由基线派生出有分母的短板。后续任何「插件按 dsh 契约要东西」的现场，先查
> `docs/upstream-baseline.md` 再开单。

> T-464～T-468（侧栏两扇门 / 市场菜单与卸载 / 工作台未授权 / 市场排第一 / 模型列表）
> 都是同一类：**插件按 dsh 的正式契约要东西，我们给得不够**。下一轮若再有类似现场，
> 先拿插件源码里 `ctx.get('xxx')` / `inject` 的清单对着 `HOST_PROVIDED_SERVICES` 点一次名。

### 2.1 为什么 T-457 排在 T-458 / T-459 前面

T-457 是**口径错**：它决定了「哪些插件该存在」这个底层事实。
T-458 取证（起壳 + CDP 读样式）和 T-459 验收（看版本、点更新）都要在**正确的插件集合**上做 ——
先修好集合，后两件的现场才干净。

T-459 内部三刀也定死顺序：**先记来源**（没有 `source` 就无从「按原来源更新」），
再检查版本，最后才执行 —— 底座先于上层，这是工作流 §3.3 的硬规矩。

### 2.2 为什么 T-452 必须第一刀

它是最外层的一道门：市场自己打不开，后面任何「市场里装的插件能不能跑」都无从验起。
而且它挡住的是**正式包**，不是 dev —— 开发时永远看不见，只有出包装机才暴露，
越晚发现越贵。

## 三、移交欠账清单

来源：`docs/plans/t3-iter-9/plan.md` §十，以及知识库 `D:\koda\Obsidian\05-WishfulClaw` 未处理条目。

> **逐条台账见 [`backlog.md`](backlog.md)**（2026-11-21 立）：本节只留摘要与拍板口径，
> 代码坐标、验收债批次、待决策清单、已知不支持都记在那份文件里，做掉一条改那边。

### 3.1 真 bug（已立单，待老大点单）

| # | 单号 | 项 | 位置 | 严重度 |
|---|---|---|---|---|
| ~~a~~ | — | ~~宿主路由没兜住插件的 `/api` 子路径~~ —— **已由 T-444 关闭**（`createConnectionRouteHandler` 就是兜这一层，2026-11-20 真机三判据全过） | `src/renderer/src/lib/plugins/dsh-host-routes.ts`、`client-plugin-routes.ts:204`、`client-plugin-boot.ts:197-200` | 已阴 |
| ~~b~~ | — | ~~微信渠道重复投递~~ —— **不处理**（老大 11-21：「之前说的重复投递是其它的情况，已经处理过的」） | 旧坐标 `src/hatch/…` 在本仓不存在，实际在 `src/host/channels/providers/weixin/weixin-service.ts` | — |
| c | [**T-454**](requirements/T-454.md) | 全局任务没有单一事实源（描述不更新 / dispatch 列表无分页 / 产出物无字段 / 压缩后无锚点）—— **四刀全部实施，待真机验收** | `DbGlobalTaskDispatchTools.cs:20-59`、`DbGlobalTaskTools.cs:120` | P2 |
| ~~d~~ | — | ~~插件「压缩会话」是 no-op~~ —— **已核实：链路随主仓 S-292「删命令」早已删除，本仓无残留、无可兼容对象**（详见 `backlog.md` §2.1） | `DbMessageCompactTools.cs` 现只剩 `UsageStats` | — |
| e | [**T-455**](requirements/T-455.md) | `DbCronTools.List` 偶发 `ObjectDisposed_Generic`（纯 `SELECT`，进程不崩）—— **已取证：排除面收紧，降级观察项；异常日志已改到可查** | `DbCronTools.cs:15`、`DbService.cs`、`DbClient.cs` | P3 |
| f | [**T-453**](requirements/T-453.md) | `uiConversation` 桩被门面误判成 Cordis Context，插件激活被拒（报错文案把排查引向插件）—— **已实施**，人眼判据 2026-11-22 实测无命中，待老大确认 | `guard.ts:129-148`、`dsh-ui-conversation.ts:30-47` | P3，修法已定 |
| g | [**T-456**](requirements/T-456.md) | client 半缺服务照样装载 → 渲染期整屏 `useSession is not a function`（host 半已正确判不可用，client 半不认这结论）—— **已实施**（按「插件 × 座位」收敛崩溃兜底），待真机验收 | `slot-outlet.tsx`、`dsh-slot-names.ts`、`ErrorBoundary.tsx`、`client-host.ts`、`sidebar-plugin-items.tsx` | P2 |
| h | [**T-457**](requirements/T-457.md) | 磁盘有目录、`extensions.json` 无条目的插件被补成「已启用」⇒ 没装过的插件也占座、还关不掉 —— **已实施**（`346a6ed`，反转 T-448 口径），待真机验收 | `ExtensionStateStore.cs`、`ExtensionManifestStore.cs`、`extension-enablement.ts` | P1 |
| i | [**T-458**](requirements/T-458.md) | DSH 市场弹窗透明 —— **已实施**（`5e60f11`）：CDP 取证表明 dev 浅色下不复现，按「补 token + 宿主兜底不透明」收口，待正式包真机看 | `plugin-center-dialog.tsx`、`tokens.css`、`style-registry.ts` | P2 |
| j | [**T-459**](requirements/T-459.md) | 插件（含市场本体）没有更新通道 —— **三刀已实施**（`bd971d4`）：`source` 透传 / `update-check.ts` / 面板复用安装管线 | `ExtensionManifestNormalizer.cs`、`ExtensionPanel.tsx`、`lib/extensions/update-check.ts` | P2 |
| k | [**T-460**](requirements/T-460.md) | 卸载只删 `extensions/<id>`，T-438 写在门面的 junction / 依赖条目留着 ⇒ 悬空链接 + 幽灵依赖，市场读到的是尸体 —— **已实施**：卸载前撤投影 + 每进程一次对账（只认「目标在本仓 `extensions/` 下且已不存在」） | `ExtensionProfileProjection.cs`（新）、`ExtensionManifestStore.cs` | P2 |

### 3.2 验收债（不是代码问题，是「改了没真人按过」）

| 项 | 卡在哪 |
|---|---|
| T-426 判据 2/3/4 | 5/6 只有单测 |
| T-443 判据 4 | 环境缺 550C |
| T-447 判据 3 | 交 UI 实测 |
| 28 条验收债（迭代 9 §五） | 一条未销，整批移交 |

批次明细与单据编号见 `backlog.md` §三；合计 **31 条**。

### 3.3 明确不修（口径已定，别再翻）

- `dsh-composer-plus` 的 host 半要 `sessionQuery` / `sessionController`（背后是 dsh 整套会话引擎）：不接，
  状态如实显示 `waiting`；
- `dsh-chubby-whale` 缺本机 Python + `edge_tts`：不内置 Python、不自动 pip install。

## 四、范围边界

- 不接新功能，只销账；
- 不改上游 `dshmarket`（用户的插件，版本随时会变）；
- 不伪造空 catalog 让界面「看起来正常」；
- 不碰官网 / 发布渠道（但**发布流程照走**，见 AGENTS 的三条口径：先出包 → 再跑门禁 → 再合并；
  代理由 agent 自己拉起；推完关代理）。

## 五、门禁基线

收尾时必须跑一遍，结果记进 `changelog.md`：

| 项 | 命令 | 基线 |
|---|---|---|
| 门禁总集 | `npm run ci:checks` | **117/117 已过**（2026-11-22，T-459 后；迭代 9 收尾值 114/114） |
| 文件体量 | `node scripts/check-file-size.mjs` | **已跑绿**（2026-11-21：超行 66 / 豁免 60 / 待拆分 6 / 无标记 0；`client-plugin-boot.ts` 508 行已在 T-452 拆成 267 + `client-plugin-routes.ts` 196） |
| 版本一致性 | `node scripts/check-version.mjs` | 2.0.4（收尾时 PATCH +1） |
