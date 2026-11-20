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

### 2.6 宿主服务契约（2026-11-20 08:5x 拆包核完：契约面只有四个成员，不装 dsh 的地基）

> 老大 08:33：「本身我们就是想接 dsh 的宿主服务契约的」。拆 `dshmarket@1.73.23` 的 host 半：
> 第 4 行 `ctx.inject(['webServer','loader'], …)`，我们的 `HOST_PROVIDED_SERVICES` 里**没有 `loader`**
> ⇒ 市场插件装进来也永远不 `apply`。这才是「装进来不画」的根因。
>
> **08:44 老大否掉了「装 cordis-plugin-loader 三件套」的方向**（那等于把插件加载权交给 dsh 的 profile 语义）。
> 08:5x 重核后坐实：dshmarket 对宿主的需求是 **4 个成员**，全是浅接口，一条都不需要真插件树。

| 服务 | 消费的成员 | 我们 |
|---|---|---|
| `webServer` | `register({kind,path,handler})` | **已有**（T-407 刀 1，形状本就照 dsh 做的） |
| `loader` | `entries()`，只读，零写操作 | 缺 → T-423 |
| `desktopProfiles` | `.current` → `{name,dir}`；`.pluginActivation` 可选 | 缺 → T-426 |
| `desktopPnpm` | `.runPlugin(args,cwd,signal)`、`.list()` | 缺 → T-426 |

`settings` / `desktopPnpm.runExternalMarketPluginInstall` 全是可选（源码均特性探测，缺少就不回调）。

**关键转折**：`dshmarket` 明写「第三方壳通过 `desktopProfiles` 宣布自己」，并引用官方文档
`dsh-plugin-desktop/docs/plugin-services.md#L190-L243`。这是上游给非官方壳的**受支持路径**，
不接就等于掉进 CLI 分支去调我们不存在的 `dsh` 命令。

四刀（拆细，各自可独立验）：

| 编号 | 摘要 | 做完能验什么 |
|---|---|---|
| [T-423](requirements/T-423.md) | 宿主服务 `loader`：只读 `entries()` 视图 | 市场的 host 半被叫醒了 |
| [T-424](requirements/T-424.md) | 客户端发现与图生成：扫 `dsh.client` → `WebBootGraph` | 图算得出来、排序对 |
| [T-425](requirements/T-425.md) | 客户端下发与执行：`/api/client-plugins/*` + `__DSH_BOOT__` | 市场的界面出得来 |
| [T-426](requirements/T-426.md) | 第三方壳契约：`desktopProfiles` + `desktopPnpm` 接 `install-runner` | 市场点安装真的能装 |

**已具备、不需要重做的**（本次一并核过，防止再被当成缺口）：

- Cordis 运行时：`host/extensions/extension-js-runtime.ts`、`extension-cordis-loader.ts`（三级回落：扩展自带 → 宿主 vendor → bundle 内联）、`extension-service-stubs.ts`、`extension-js-handlers.ts`；
- 客户端宿主：`lib/plugins/dsh-module-loader.ts`（`__ModuleLoader__` queue/live 两段式 + require 白名单 + dispose）、`lib/extensions/client-plugin-host/loader/runner`、`dsh-client-runtime|services|bundle|primitives|projections`（座位名与 props 投影）；
- 安装流水线：`host/extensions/install-runner.ts`（解析 → 建目录 → npm → 逐行广播 → 收尾/回滚）、`install-spec.ts`（npm / github / git / tarball 四分类）；
- 宿主服务面：`lib/plugins/dsh-host-api.ts`（9 条 handler）+ `dsh-host-routes.ts`（宿主路由 + 插件私有路由两类）。

## 三、主线

## 三、主线

**目标只有两句（老大 2026-11-20 08:45）**：
**① 能装上 dsh 插件市场；② 从它里面装的插件，在我们软件里能跑。**
**不实现市场本身** —— 市场的脸由 `dshmarket` 自己画，我们只负责让它画得出来、装得下去。

2026-11-20 方向纠偏（两次）：

1. 早前把力气花在「让自制市场页展示 12k 条」上 —— 把**宿主服务契约**当成了**市场协议**，
   所以 T-420/421/422 降级为兜底（§4.2）。
2. 随后一度打算「装 `cordis-plugin-loader` / `dsh-client-modules` / `dsh-host-webserver` 三件套」
   —— 那是**换地基**，会把插件加载权交给 dsh 的 profile 语义，被老大 08:44 否掉。
   重核后坐实：dshmarket 要的只是 **4 个浅接口成员**（§2.6），一条都够不着插件树。

由此得出的四刀（T-423~426）全部是「按形状补我们自己的实现」，没有一刀是引入 dsh 的运行时：

| 缺什么 | 谁补 | 补成什么 |
|---|---|---|
| `loader.entries()` | T-423 | 读我们自己的扩展清单，只读视图 |
| `dsh.client` 发现与排序 | T-424 | 我们自己的图生成器（纯函数） |
| 图的下发与执行 | T-425 | 我们自己的路由 + 引导器，喂现有 `__ModuleLoader__` |
| `desktopProfiles` / `desktopPnpm` | T-426 | 指向我们的扩展目录 + 包一层 `install-runner` |

四刀之后的顺序理由不变：T-392 期 3 不落，市场插件的 mcp / 模型页永远是空的；T-390 的 ctx 门面不补，
装进来的 ui 插件只画不干活；T-407 刀 3 不落，插件自己的 `fetch('/xxx')` 还是落到 index.html。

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
| 8 | **T-423 `loader` 服务**：`entries()` 只读视图，加进 `HOST_PROVIDED_SERVICES` | 一切的前提。`inject(['webServer','loader'])` 两个齐才回调，少了它 9~11 全部空转 |
| 9 | **T-424 客户端发现与图生成**：扫 `dsh.client` → 拓扑排序 → `WebBootGraph` | 纯计算可单测，不依赖运行中的壳，适合独立验 |
| 10 | **T-425 客户端下发与执行**：`/api/client-plugins/*` + `__DSH_BOOT__` 接现有 `__ModuleLoader__` | 依赖 T-424 的图；做完市场界面才第一次出现 |
| 11 | **T-426 第三方壳契约**：`desktopProfiles` + `desktopPnpm` 接 `install-runner` | 市场画脸、我们干活；做完「点安装」才真的能装 |
| 12 | *（降级待重估）* T-420 换源 | 自制页退成兜底后，只剩兜底价值。见 §4.2 |
| 13 | *（降级待重估）* T-421 安装来源 | `install` 串解析是否仍有用于 T-426 实测后再定 |
| 14 | *（降级待重估）* T-422 12k 承载 | 若自制页退役则整条作废 |

> 刀 2~7 的排位由此顺延：刀 1 与刀 2·1 已完成。
> 2026-11-20 08:44 老大否掉「装 dsh 三件套」后重排：**8~11 是四刀新契约（T-423~426）**，
> 原来的 8/9/10（T-420/421/422，给自制市场页用）**降级为 12~14，待重估**。

### 4.1 四刀新契约的执行顺序与依赖

```
T-423（loader.entries）──┬─→ T-424（算图）──→ T-425（送图 + 执行）──→ 市场界面出现
                        └─→ T-426（desktopProfiles + desktopPnpm）──→ 市场能装插件
```

- **T-423 是一切的前提**：`inject(['webServer','loader'])` 两个都齐才回调，少了它后面三刀全部空转。
- **T-424 与 T-426 互不依赖**，可并行；但 T-425 依赖 T-424 的输出。
- **体验上先 T-424/425 再 T-426**：先能看见市场（浏览目录），再让安装按钮能用。
  反过来也能装，但装完看不见东西，验起来别扭。

### 4.2 降级的三条（T-420/421/422）为什么不再排前面

老大 2026-11-20 08:45：「**不需要去实现完整的插件市场本身**」。这三条原本是为「自制市场页承载
12k 条目录」服务的；市场由 dshmarket 自己画之后，它们只剩兜底价值：

| 原刀 | 单据 | 现在的处境 |
|---|---|---|
| 12 | T-420 换源 | 自制页退成兜底后，换不换源只在「兜底页要不要可用」时有意义 |
| 13 | T-421 安装来源 | `install` 串解析仍可能有用（dshmarket 传给 `runPlugin` 的 args 同源），但**由 T-426 实测后再定** |
| 14 | T-422 12k 承载 | 若自制页退役则整条作废 |

**不删**，等 T-425 验完「市场界面是否真由 dshmarket 画出」再定去留（老大定的「只砍没有的」）。

## 五、待决策

| # | 问题 | 影响 |
|---|---|---|
| 1 | `pnpm-lock.yaml` / `pnpm-workspace.yaml` 去留（仓库仍以 npm 为准，文档没提 pnpm） | 不定就一直在 `git status` 里晃；定了要么入库要么删 |
| 2 | 市场入口的最终形态：左侧「插件」弹窗里的自制页 vs 市场插件自己画（用户 2026-11-18 口径：市场由 dsh 插件自己画，自制页退成兜底） | 决定 §三 收尾时到底删不删自制市场页 |
| 3 | 座位名是否长期照抄 dsh（`conversation.input.right` 这类） | 决定要不要维护一层映射 |
| 4 | 「我们真没有」的只读路由（`suite/document`、`translations/clear`、`server-config`、`lsp-status`）怎么呈现：**回 failed 让面板显示错误行**，还是**干脆不给面板入口**（面板不显示这一块） | 刀 1 已定：只读路由非 2xx 时客户端只抛 `label failed`，body 里的话没人读。所以「如实降级」在这四条上不成立，必须二选一；回 failed 会让用户看见红字而不是「没有」 |
| 5 | 旧源（`dsh-market.com` 143 条）与自制市场页的去留 | T-420 换源后两者都成兜底。留着是双份数据两份代码；删掉则旧 143 条里那些「只有 Skill、没有工具」的条目也一起消失。**不在一刀里顺手删**，等老大定 |
| 6 | 12k 条的承载方式：虚拟滚动 vs 分页 | 决定 T-422 的实现路径；虚拟滚动要处理变更高度，分页要处理搜索跨页。倾向虚拟滚动（一屏到底更像市场），但要先量现有组件能不能扛 |
| 7 | ~~cordis 版本收敛~~ | **❌ 作废（2026-11-20 08:44）**：不再装 `cordis-plugin-loader` / `dsh-client-modules` / `dsh-host-webserver`，peer 冲突随之消失。T-423 单据里的 dry-run 实证留作记录，不再需要行动 |
| 8 | ~~`webServer` 换官方实现~~ | **❌ 作废（同上）**：`webServer` 保持我们自己的实现（`extension-http.ts`），不换成 `dsh-host-webserver`。原顾虑「T-407 已落的插件私有路由要改签名」随之消失 |
| 9 | 自制市场页（`plugin-center-market.tsx` + `dsh-market.ts`）是否退役 | **倾向退役**，但要等 T-425 验完「市场界面是否真由 dshmarket 画出」再动。老大 08:45「不需要去实现完整的插件市场本身」已表明意图 |
| 10 | T-426 的 `desktopPnpm.runPlugin` 收到 `args` 后，安装目标落到**哪个目录** | 上游要求 `current.dir` 是绝对路径；我们指向自己的扩展根，但 dshmarket 可能期待「profile 目录里有个 package.json」。需在 T-426 实测后定 |
| 11 | T-423 的 `entries()` 返回**哪些**条目：所有已装扩展，还是只返回「有能力被 dshmarket 管」的 | 返回少了市场显示不全；返回多了它会尝试去管我们内置的插件 |

## 六、范围边界

本轮**明确不做**的：

- 不重写 dsh-market，不自己实现一套市场协议（用户 2026-11-18 明确）；
- **不引入 dsh 的运行时地基**：不装 `cordis-plugin-loader`（插件树/`EntryTree`）、`dsh-client-modules`、
  `dsh-host-webserver`、`dsh-cordis-client-runner`。契约按形状自己补（2026-11-20 08:44 定）。
  这一条是硬边界 —— 引入任何一个都意味着把插件加载权或 HTTP 归属交出去。
- 不碰官网 / 发布 / `website/` `server/` `deploy/`（本仓不对外发布）；
- 不做跨平台移植（WebView2 依赖仍在，等主仓同步时再议）；
- 不为单个插件写特例（用户 2026-11-19 17:xx：「不能为插件单独去处理，这个地方是统一的处理方式」）；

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
