# t3-iter-9：dsh 插件市场「能用」+ 验收债清算

> 分支：**`dev/t3-iter-9`**（2026-11-19 从 main `3cc661d`（t3-iter-8 收尾 `work-dsh-plugins-20261119`）切出）
> 状态：**🔧 进行中**（2026-11-19 开）
> 日期：2026-11-19 →｜新增需求从 **T-420** 起
>
> **目录**：一、为什么开这个迭代｜二、输入清单（接手欠账）｜三、主线｜四、刀序｜五、待决策｜六、范围边界｜七、门禁基线｜八、移交

## 一、为什么开这个迭代

老大 2026-11-19 18:33：「开新迭代，把之前的欠账登记移过来，继续推进 dsh 插件市场」。

t3-iter-8 把 dsh 插件体系的地基打完了 —— **装得进来**（T-389 流水线）、**跑得起来**（T-390 客户端宿主）、
**市场插件自己画出了 141 张套件卡**（T-391/T-392 期 1+2）。但它留给这一轮的不是「还能加什么」，
而是两笔账：

1. **「能用」还差最后一层**：市场插件有脸了，可它自己要的数据（mcp / model / config 族路由）、
   插件自己声明的 HTTP 路由（T-407 刀 3）、ui 插件 ctx 门面缺的字段（T-390 刀 0/3/5），
   都还没答。所以「从市场装一个 ui 插件，它真能改我们的界面」这条判据（T-391 判据 3）仍然悬着。
2. **一批「代码已改、只差真机」的验收债**：t3-iter-8 里有 28 条单子停在「待真机验」。
   dev 壳就是真机（同一套 Rust / WebView2 / C# 运行时，只差数据目录与版本号），
   这些不该继续挂账，该逐条销掉。

判断标准（做完必须能回答）：

- 从市场的界面点安装一个 ui 插件 → 装进来 → 它真的改了界面（座位 / 主题 / 设置卡片任一处）；
- 市场插件自己报的缺数据项降到 0，剩下的一律 `code: unsupported` + 人话原因，不许空数组糊；
- t3-iter-8 那 28 条「待真机」每条都有结论（过 / 不过 + 证据），没过的当场立单。

## 二、输入清单（接手欠账）

> **搬单口径沿用 t3-iter-7 §2.1**：单据留在原目录（`docs/plans/t3-iter-8/requirements/`），不搬。
> 搬走会断掉 changelog 与 plan 的引用。本轮只在下面这张表里接手，实施记录写进本迭代 `changelog.md`。
> **「真机」包含 dev 壳**；只有安装器行为（装到哪、版本号、卸载）必须用正式包。

### 2.1 主线：dsh 市场「能用」（要写代码）

> **刀 1 清点结论（2026-11-19 18:5x）**：`MARKET_ROUTES` 定义 41 条，**当前版本真正引用的只有 16 条**；
> 已答 9 个 handler，**真缺且会被打的 11 条**：`suite`、`suite/document`、`suite/document/translation`、
> `mcp-status`、`mcp-backend`、`model-catalog`、`server-config`、`user-panel`、`menu-row-faces`、
> `lsp-status`、`translations/clear`。剩下 25 条有定义没调用（`sources/*`、`lsp-servers/*`、
> `mcp-servers/*`、`surface-toggles` …），排到后面。
> **关键约束**：GET 路由回非 2xx 时客户端只抛 `RequestFailedError(label, status)`，不读 `body.error`
> （`client.js:1603-1611`）—— 只读路由**不能拿「如实 unsupported」凑数**，要么真数据，要么一句 failed。

| 编号 | 摘要 | 欠什么 |
|---|---|---|
| [T-392](../t3-iter-8/requirements/T-392.md) | 宿主对插件承诺的 `/api/agent-plugins/*` | **期 3**（mcp / model / config 族）未动；lsp 要如实 `unsupported` |
| [T-391](../t3-iter-8/requirements/T-391.md) | 装上市场插件本体，让它自己画市场 | 剩 41 条宿主路由里还有没答的；判据 3（装一个 ui 插件能用）挂在 T-390 |
| [T-407](../t3-iter-8/requirements/T-407.md) | 插件 host 半最小运行器（插件自己声明的 HTTP 路由） | **刀 3** 未做 |
| [T-390](../t3-iter-8/requirements/T-390.md) | ui 插件 ctx 门面：缺字段就活不了 | 刀 0 / vendor / 刀 3 / 刀 5 待做 |
| [T-394](../t3-iter-8/requirements/T-394.md) | 座位 props 与落位 | 🚧 实施中，未收口 |
| [T-393](../t3-iter-8/requirements/T-393.md) | 「能跑 / 不能跑」的分类口径 | 📋 已登记，未开工 |
| [T-398](../t3-iter-8/requirements/T-398.md) | `/` 与 `@` 的候选弹层 | 🟡 已落地待验收；**真插件的 `@` 候选等 T-392 把路由桥过来** |
| [T-413](../t3-iter-8/requirements/T-413.md) | dsh 服务供给：skills / commands 与 cordis 单实例 | 刀 1+2 已落，续做未列部分 |

### 2.2 验收债：代码已改，只差真机（28 条，起 dev 逐条销账）

| 批次 | 单据 | 一句话 |
|---|---|---|
| 装包与启动 | T-372 T-377 T-397 T-399 T-401 T-404 | 欢迎页/进度页、安装目录口径、工具审计、片头时序、设置页导航、免费对话标题色 |
| 进程与 sidecar | T-378 T-379 T-380 T-381 T-408 | 断线标死与重连对账、收尾日志、空闲回收不连坐 pty、日志等级、签到调度 |
| 插件体系 | T-383 T-385 T-386 T-387 T-389 T-390 T-417 T-418 T-419 | 主题运行时、客户端宿主流水线、座位注册、市场可用性徽标、安装流水线、ctx 门面、设备栏层级、设置页卡片单位、扩展执行器 cwd |
| 编辑与终端 | T-367 T-368 T-373 T-376 T-398 T-409 | 编辑工具参数边界、检索、快捷键注册可见、面板、候选弹层、快捷键迁移 |
| 面板像素与焦点 | T-402 T-403 T-410 | 免费对话独立窗、设置页卡片宽度、内置浏览器截图回执 |

> 其中 **T-374 / T-380 的单据状态行已陈旧**（文档尾部验收表全绿 / 刀 1+2 已实施），本轮第一件事就是回写状态行 —— 见刀 0。

### 2.3 功能缺陷（要改代码，不是验）

| 编号 | 摘要 | 欠什么 |
|---|---|---|
| [T-411](../t3-iter-8/requirements/T-411.md) | 常驻终端上下键翻历史后输入像丢了焦点（删不掉、改不了） | 🆕 未开工，只做过轻量摸底 |
| [T-410](../t3-iter-8/requirements/T-410.md) | 内置浏览器截图：面板复用时会拿上一帧冒充成功 | 真修要壳在 `on_navigation` 记 per-pane `inFlight` 并透出到 `pane:nav-state`；「进程全灭」未定位 |
| [T-417](../t3-iter-8/requirements/T-417.md) | 设备栏层级 | 判据 2/5/6（切 iPad 是否真生效、正式包同效） |

### 2.4 工程账

| # | 事项 | 状态 |
|---|---|---|
| 1 | 根目录 `pnpm-lock.yaml` / `pnpm-workspace.yaml` 未跟踪（仓库仍以 npm 为准） | 待裁定，见 §五 |

### 2.5 市场源错账（2026-11-20 08:2x 实测，老大指出后坐实）

> 老大的原话：「dsh插件市场是不是找错了呀」。核完是真的找错了 —— 不是路径写歪，
> 是**两个不同的站**：`dsh-market.com`（少一个 s）是社区「创意工坊」，官方是 `dshmarket.com`
> ＋目录注册表 `awesome-dsh-plugin.com/plugins.json`（12,191 条 / 17.2 MB）。
> 底子（cordis 运行时、座位名、客户端加载器、安装流水线）没问题，错的只有「目录源 + 字段模型 + 安装来源字段」。

| 编号 | 摘要 | 欠什么 |
|---|---|---|
| [T-420](requirements/T-420.md) | 目录换源：`awesome-dsh-plugin` 注册表 + 条目模型重映射 + 17MB 缓存策略 + 源 id 改名 | 🆕 未开工 |
| [T-421](requirements/T-421.md) | 安装来源按条目 `install` 字段走（github 4,682 / npm 6,675 / tarball 834），剥 CLI 前缀后复用现有 `parseInstallSpec` | 🆕 未开工 |
| [T-422](requirements/T-422.md) | 12k 规模承载 + 如实展示能力芯片 / 安全红线 / 图标 / 热度 | 🆕 未开工 |

### 2.6 宿主服务契约（2026-11-20 09:0x 核完：能装，且干净）

> 老大 08:33 定调：「本身我们就是想接 dsh 的宿主服务契约的，源码 dsh 都在」。
> 拆 `dshmarket@1.73.23` 的 host 半，第 4 行就是 `ctx.inject(['webServer','loader'], …)`；
> 我们的 `HOST_PROVIDED_SERVICES` 里**没有 `loader`** ⇒ 市场插件装进来也永远不 `apply`。
> 这才是「装进来了但不画」的根因，不是市场页的版式问题。

实测结论（`npm view` 逐个核）：官方 8 个包在 npm 上**都有 `0.2.0-rc.1`**（与源码 HEAD 同版），
`cordis-plugin-loader@1.1.0` 的 peer 正好是 `@deepseek-ai/cordis ~4.1.0`（我们装的就是 `^4.1.0`），
两个核心包 **0 运行时依赖**。⇒ 不用 vendor 源码，按版本锁定直接装。

| 编号 | 摘要 | 欠什么 |
|---|---|---|
| [T-423](requirements/T-423.md) | 宿主三件套按官方包接入：`loader`（cordis-plugin-loader）、`clientModules`（dsh-client-modules + cordis-client-runner）、`webServer`（dsh-host-webserver） | 🆕 未开工；含 3 条待决策（cordis peer 收敛 / 弱 HTTP 兼容层 / 自制市场页去留） |

**已具备、不需要重做的**（本次一并核过，防止再被当成缺口）：

- Cordis 运行时：`host/extensions/extension-js-runtime.ts`、`extension-cordis-loader.ts`（三级回落：扩展自带 → 宿主 vendor → bundle 内联）、`extension-service-stubs.ts`、`extension-js-handlers.ts`；
- 客户端宿主：`lib/plugins/dsh-module-loader.ts`（`__ModuleLoader__` queue/live 两段式 + require 白名单 + dispose）、`lib/extensions/client-plugin-host/loader/runner`、`dsh-client-runtime|services|bundle|primitives|projections`（座位名与 props 投影）；
- 安装流水线：`host/extensions/install-runner.ts`（解析 → 建目录 → npm → 逐行广播 → 收尾/回滚）、`install-spec.ts`（npm / github / git / tarball 四分类）；
- 宿主服务面：`lib/plugins/dsh-host-api.ts`（9 条 handler）+ `dsh-host-routes.ts`（宿主路由 + 插件私有路由两类）。

## 三、主线

**先把宿主契约接通（`loader` / `clientModules` / `webServer`），再看市场插件自己画不画；
自制市场页只是兜底，不是主线。**

2026-11-20 方向纠偏：之前把力气花在「让自制市场页能展示 12k 条」上，是把**宿主服务契约**
当成了**市场协议**。真正卡住的是 `ctx.inject(['webServer','loader'])` 里的 `loader` 根本不存在，
所以市场插件装得进来、不 `apply`、不画、不注册路由。T-423 不落，后面每一刀都是空转。

在此之后的顺序理由：T-392 期 3 不落，市场插件的 mcp / 模型页永远是空的；T-390 的 ctx 门面不补，
装进来的 ui 插件只画不干活；T-407 刀 3 不落，插件自己的 `fetch('/xxx')` 还是落到 index.html。
这三件与 T-423 是同一层（宿主对插件的承诺），一起做才不会互相返工。

## 四、刀序

一刀 = 一次可独立提交、可独立回滚的改动。

| 刀 | 内容 | 为什么排这里 |
|---|---|---|
| 0 | **开会话账**：本 plan / changelog 建好；回写 T-374、T-380 的陈旧状态行；把 28 条验收债列成可勾清单 | 账不清，后面每一刀都会踩到「这单到底做没做」 |
| 1 | **实测清点**：起 dev，看「插件」弹窗里市场插件现在报哪几条缺数据、哪些路由 404，把 41 条的余量钉成事实 | 不许照文档猜缺口；T-391/T-392 的账面数字与真机对不上过 || 2 | T-392 期 3：mcp / model / config 族；lsp 如实 `unsupported` | 市场插件唯一还在喊饿的那一块 |
| 3 | T-390 ctx 门面补字段（刀 0 / vendor / 刀 3 / 刀 5）→ 回到 T-391 判据 3 | 门面补齐后「装一个 ui 插件真能用」才可验 |
| 4 | T-407 刀 3：插件自己声明的 HTTP 路由 | 收口后 T-398 的 `@` 真候选才有源 |
| 5 | T-411 终端上下键焦点 | 与主线无耦合，但用户侧天天踩，排在中段清掉 |
| 6 | T-410 壳侧 `inFlight` | 要动 Rust 壳，单独一刀，改动面可控 |
| 7 | 验收债批量销账（逐条：起 dev → 判据 → 回写单据状态行） | 放最后是因为前面几刀会改到同一片代码，先验了容易返工 |
| 8 | **T-423 宿主契约**（`loader` + `clientModules` + `webServer` 换成官方包） | **提前到 8**：这是「插件能干活」的唯一承重墙。`loader` 不接，市场插件装进来也不 `apply`，后面 9/10/11 全是空转 |
| 9 | **T-420 换源**（目录适配器 + 缓存 + 源 id 改名） | 契约通了才轮得到数据源；且换源后如果市场插件自己画，自制页的数据源就只剩兜底一处 |
| 10 | **T-421 安装来源**（剥 CLI 前缀 → 复用 `parseInstallSpec`；tarball 那条路首次打通） | 换源后不接这条，834 条预构建包 + 5,945 条无 npm 条目仍然没有安装入口 |
| 11 | **T-422 承载与展示**（12k 规模 + 能力芯片 + 红线） | 前两刀把数据和安装打通后再做脸，避免又对着一张 143 条的版式返工 |

> 刀 2~7 的排位由此顺延：刀 1 与刀 2·1 已完成，**8/9/10 插到刀 2 期 3 之前**；
> 2026-11-20 方向纠偏后，**T-423 插到 8，原 8/9/10 顺延为 9/10/11**。

## 五、待决策

| # | 问题 | 影响 |
|---|---|---|
| 1 | `pnpm-lock.yaml` / `pnpm-workspace.yaml` 去留（仓库仍以 npm 为准，文档没提 pnpm） | 不定就一直在 `git status` 里晃；定了要么入库要么删 |
| 2 | 市场入口的最终形态：左侧「插件」弹窗里的自制页 vs 市场插件自己画（用户 2026-11-18 口径：市场由 dsh 插件自己画，自制页退成兜底） | 决定 §三 收尾时到底删不删自制市场页 |
| 3 | 座位名是否长期照抄 dsh（`conversation.input.right` 这类） | 决定要不要维护一层映射 |
| 4 | 「我们真没有」的只读路由（`suite/document`、`translations/clear`、`server-config`、`lsp-status`）怎么呈现：**回 failed 让面板显示错误行**，还是**干脆不给面板入口**（面板不显示这一块） | 刀 1 已定：只读路由非 2xx 时客户端只抛 `label failed`，body 里的话没人读。所以「如实降级」在这四条上不成立，必须二选一；回 failed 会让用户看见红字而不是「没有」 |
| 5 | 旧源（`dsh-market.com` 143 条）与自制市场页的去留 | T-420 换源后两者都成兜底。留着是双份数据两份代码；删掉则旧 143 条里那些「只有 Skill、没有工具」的条目也一起消失。**不在一刀里顺手删**，等老大定 |
| 6 | 12k 条的承载方式：虚拟滚动 vs 分页 | 决定 T-422 的实现路径；虚拟滚动要处理变更高度，分页要处理搜索跨页。倾向虚拟滚动（一屏到底更像市场），但要先量现有组件能不能扛 |
| 7 | **cordis 版本收敛**：`dsh-client-modules` / `dsh-host-webserver` / `dsh-cordis-client-runner` peer 要 `~4.0.4`，`cordis-plugin-loader` 要 `~4.1.0`，我们装的是 `^4.1.0` | npm 7+ 会 `ERESOLVE`。①降到 4.0.4（loader 不满足）②升 4.1.x + `overrides` 压 peer 警告 ③只装 loader 不装 client 两包。**agent 倾向 ②**，待老大裁定 |
| 8 | `webServer` 换官方实现后，现有 `extension-http.ts` 的 5 秒超时与「无 body」兼容层去留 | 换掉更像 dsh，但会让 T-407 已落的插件私有路由改签名 |
| 9 | 自制市场页（`plugin-center-market.tsx` + `dsh-market.ts`）在 T-423 后是否直接退役 | 退了没有兜底页，市场插件一旦不画就是白屏；留存则是双份代码 |

## 六、范围边界

本轮**明确不做**的：

- 不重写 dsh-market，不自己实现一套市场协议（用户 2026-11-18 明确）；
- 不碰官网 / 发布 / `website/` `server/` `deploy/`（本仓不对外发布）；
- 不做跨平台移植（WebView2 依赖仍在，等主仓同步时再议）；
- 不为单个插件写特例（用户 2026-11-19 17:xx：「不能为插件单独去处理，这个地方是统一的处理方式」）。

## 七、门禁基线

收尾时必须跑一遍，结果记进 `changelog.md`：

| 项 | 命令 | 基线 |
|---|---|---|
| 门禁总集 | `npm run ci:checks` | **103/103**（t3-iter-8 收尾值） |
| 文件体量 | `node scripts/check-file-size.mjs` | 超行合计 65 / 豁免 59 / 待拆分 6 |
| 编码 | `node scripts/check-mojibake.mjs` | 3259 文件无乱码 |
| 版本一致性 | `node scripts/check-version.mjs` | 2.0.3 起，收尾 PATCH +1 |

## 八、移交

收尾时填。未做完的、新发现的、挂账的，逐条写清，不要留给下一个人猜。

- （收尾填）
