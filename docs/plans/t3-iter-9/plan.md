# t3-iter-9：能完整运行 dsh 插件 → 能装官方 dshmarket → 市场装的插件能跑

> 分支：**`dev/t3-iter-9`**（2026-11-19 从 main `3cc661d` 切出）
> 状态：**✅ 已收尾**（2026-11-20；版本 2.0.4，已合并 main 并打 tag）
> 日期：2026-11-19 →｜新增需求从 **T-423** 起；**T-427 起为 2026-11-20 重梳后新增**
>
> **目录**：一、目标（三层）｜二、重梳说明｜三、基础层盘点｜四、单据｜五、验收债｜六、刀序｜七、待决策｜八、范围边界｜九、门禁基线｜十、移交

## 一、目标（三层，老大 2026-11-20 09:31 定稿）

> 原话：「首先我们需要能完整运行 dsh 插件这个能理解吧？然后安装官方 dshmarket 是用户的操作，
> 我们是支持安装它。以及官方 dshmarket 安装后它再安装的插件能完整运行」

| 层 | 要达成什么 | 谁负责 |
|---|---|---|
| **① 基础** | 我们本身能完整运行**任意** dsh 插件（与市场无关） | 我们补平台表 + 宿主服务 |
| **② 装市场** | 用户能装上**官方 `dshmarket`**，界面由它自己画 | 我们只补它 inject 的服务 |
| **③ 嵌套** | 官方市场里装的插件，在我们这里能完整运行 | ①做到位即自动成立 |

**不实现市场本身。** 市场页面由 `dshmarket` 自己画，我们不自制市场页。

## 二、这次重梳改了什么（2026-11-20 09:36）

老大原话：「重新梳理登记文档，把之前让人误解的文档给我纠正，或者直接删了」。

### 2.1 已删除的单据（三条，方向已否）

| 单 | 原内容 | 为何删 |
|---|---|---|
| ~~T-420~~ | 目录换源到 `awesome-dsh-plugin` 注册表（12,191 条） | 为「自制市场页承载 12k 条」服务。市场由 dshmarket 自己画后，整条前提消失 |
| ~~T-421~~ | 安装来源按条目 `install` 字段走 | 同上。`parseInstallSpec` 能力本身在 `install-spec.ts` 里照常工作，删单不删代码 |
| ~~T-422~~ | 12k 条目录的承载与展示 | 同上 |

三条**从未写过一行代码**，删的是空账，不涉及任何在用的实现。

### 2.2 已纠正的错口径（这是上一版最容易误导人的地方）

| 上一版说 | 实际 |
|---|---|
| 「Cordis 运行时已具备、不需要重做」 | **宿主侧**（node，4.1.0）具备；**渲染层平台表里 `@deepseek-ai/cordis` 从未注册**，client 半插件 require 到的是空 |
| 「装了 `loader` 服务，市场插件就能 apply」 | 只解决了 host 半被叫醒。client 半的座位/运行时仍缺 |
| 标题「dsh 插件市场『能用』」 | 目标是「能完整运行 dsh 插件」；市场是可安装物，不是我们要造的东西 |

### 2.3 保留并已核实的

T-423（`loader.entries()` 只读视图，✅已落）、T-424（客户端图生成，✅已落）、
T-425（下发与执行，收窄为现状记账）、T-426（`desktopProfiles` / `desktopPnpm`，待开工）。

## 三、基础层盘点：平台表 9 键，实注册 6 个（2026-11-20 09:3x 实测）

dsh 的契约在 `packages/client/web/src/seed.ts:29-37`，平台单例就 **9 个**，不多不少。
我们的 `DSH_PLATFORM_MODULE_KEYS` 声明了同样 9 个键，但 `sharedTable.register` 只执行了 6 次：

| 键 | dsh seed | 我们 | 缺口 |
|---|---|---|---|
| `react` | ✅ | ✅ 已注册 | — |
| `react/jsx-runtime` | ✅ | ✅ 已注册 | — |
| `react-dom` | ✅ | ✅ 已注册 | — |
| `react-dom/client` | ✅ | ✅ 已注册 | — |
| `@deepseek-ai/dsh-client-store` | ✅ | ✅ 已注册（`vendor/dsh-client-store`） | — |
| `@deepseek-ai/dsh-client-ui-primitives` | ✅ | ✅ 已注册（`vendor/dsh-primitives` 完整版，T-394 刀 H） | 导出比官方少 5 条（`observeComposition` / `modalSelector` / `closeTopModal` / `isBehindModal` / `useModalLayer`），T-427 步 2 补 |
| `@deepseek-ai/cordis` | ✅ | ❌ **从未 register** | 4.1.0 已在 `node_modules`，宿主侧在用，未接渲染层 |
| `@deepseek-ai/dsh-client-ui-slots` | ✅ | ❌ **从未 register** | 未 vendor |
| `@deepseek-ai/dsh-client-ui-dockkit` | ✅ | ❌ **从未 register** | 未 vendor |

### 3.1 关于「样本没用到 ≠ 全体用不到」

T-390 §7.5 扫过 10 个 ui 插件的 `require` 全集，结论是没有 dockkit / ui-slots / cordis，
所以当时判定不用搬。**那条结论在 10 个样本范围内成立，不能外推到全体**：

- dsh 既然把这 9 个都设为平台单例，就说明**契约上保证**任何插件都能 require 它们；
- 550c-boot 的 `inject` 里有 `@deepseek-ai/dsh-client-ui-slots`（279.9 KB 的 `lib/client.js`，
  全文 `require(` 只出现 1 次，即 factory 形参）—— 它走的是 **cordis 服务注入**，不是 require。

### 3.2 三件套在 dsh 源码里的坐标与体量

| 包 | 源码位置 | 行数 | 依赖 |
|---|---|---|---|
| `dsh-client-ui-slots` | `packages/client/ui-slots` | 1,969 | 零依赖 |
| `dsh-client-ui-dockkit` | `packages/client/ui-dockkit` | 4,150 | 零依赖 |
| `cordis` | `vendor/cordis` | 2,696 | `@standard-schema/spec`、`@deepseek-ai/cosmokit` |

前两个可直接搬（零依赖）；`cordis` 我们已有 **4.1.0 + cosmokit**（dsh 是 4.0.4），
同构库，先上 4.1.0，撞到 API 差异再降版对齐。

### 3.3 卸载不了的一层：外壳插件（inject 面）

插件 `inject: ['@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-ui-settings', ...]`
等的是**服务**，由 dsh 对应的 boot entry provide。我们没有 `ui-settings` 这类外壳插件，
所以 inject 永远等不到。我们对缺失 inject 的处理目前是宽容跳过（插件装得上、界面不出来）。
**这一层的范围还没摸清，另立 T-428，先不猜。**

## 四、单据

### 4.1 基础层（主线，新登记）

| 编号 | 摘要 | 状态 |
|---|---|---|
| [T-427](requirements/T-427.md) | 平台表补齐：`cordis` / `ui-slots` / `ui-dockkit` 三键 + primitives 换完整版 | ✅ 已验收（2026-11-20 10:0x，dev 真机） |
| [T-428](requirements/T-428.md) | 外壳插件（inject 面）：摸清哪些是「插件必需的宿主服务」再定做法 | ✅ 摸底完成（必需档三服务全齐；缺口在常见档） |
| [T-429](requirements/T-429.md) | `settings.section` 没有出口：插件整页设置挂得上、看得见不了（含 children 子座位） | ✅ 已验收（2026-11-20 10:2x，dev 真机；判据 2/3 留迭代验收） |
| [T-431](requirements/T-431.md) | 撤掉设置→外观里的插件行出口（`settings.general.item` 重复承载） | ✅ 代码已落（门禁 108/108；真机待验） |
| [T-450](requirements/T-450.md) | **正式包开机不足 5 分钟启动必闪退**：`Instant::now() - LOG_INTERVAL` 下溢 panic + `panic=abort` | ✅ 已实施（单测 + 门禁 114/114；**2.0.4 包已重出**） |
| [T-451](requirements/T-451.md) | **dev 启动即渲染报错**：`sessions` 缺 `scope()`（渲染期崩）＋ `ctx.inject()` 返回值不是 cordis fiber（整包加载失败） | ✅ 已实施（单测 5/5 + 30/30、typecheck 全绿；18:48 真机复核：两句错误消失、输入区正常） |

### 4.2 市场接入（已登记，沿用）

| 编号 | 摘要 | 状态 |
|---|---|---|
| [T-423](requirements/T-423.md) | 宿主服务 `loader`：只读 `entries()` 视图 | ✅ 已落 |
| [T-424](requirements/T-424.md) | 客户端发现与图生成 → `WebBootGraph` | ✅ 已落（降为诊断/面板数据源） |
| [T-425](requirements/T-425.md) | 客户端下发与执行 → 收窄为现状记账（链路已存在，实测零失败） | ✅ 记账完毕 |
| [T-426](requirements/T-426.md) | 第三方壳契约：`desktopProfiles` + `desktopPnpm` 接 `install-runner` | ✅ 已验收（服务 + 单测 7/7；2026-11-20 老大确认市场已装上并跑通） |
| [T-430](requirements/T-430.md) | 客户端 `theme` 服务缺失（`ctx.theme.getTheme` / `ctx.on('theme/change')`），市场 UI 打不开 | ✅ 已验收（2026-11-20 11:16，dev 真机） |
| [T-432](requirements/T-432.md) | 左侧面板「插件」＝市场入口：未装→一键装，已装→市场自己画 | ✅ 已验收（已装分支；未装卡只过单测） |
| [T-442](requirements/T-442.md) | vendor 服务改进程一份 + 渲染层 `fetch('/api/*')` 接到宿主 | ✅ 宿主侧已落；渲染层最后一跳由 T-444 补齐 |
| [T-443](requirements/T-443.md) | 左侧「插件」改名 DSH市场；弹窗只留市场整篇，已安装页退役归设置页 | ✅ 判据 1/2/3/5 真机过；判据 4（550C 配置块）环境缺 550C 未验 |
| [T-444](requirements/T-444.md) | 插件 `fetch('/api/*')` 真正落 connection 分发；只注册 connection 路由的插件不再判「没注册工具」 | ✅ 三判据真机全过（Bluxe 工作台出来真数据） |
| [T-445](requirements/T-445.md) | 只有浏览器半的 dsh 插件（UI-only）不再判「不可用」：状态分级补第三形态 | ✅ 单测 8/8 + 真机 3 判据全过 |
| [T-446](requirements/T-446.md) | `extensions/` 下 `node_modules` / `.dsh-market` 不再被当成扩展枚举（假失败） | ✅ 单测 4/4 + 真机 3 判据全过 |
| [T-447](requirements/T-447.md) | 市场里「不满足安装条件」：宿主没提供 `profileContext.installAnchor`，dsh 版本读不到 | ✅ 单测 5/5 + 真机 hostVersion=0.2.2-rc.5；市场装插件已跑通 |
| [T-448](requirements/T-448.md) | 未启用的插件照样被装载：host 半不看 `extensions.json`，工具/路由/提示词/座位全占 | ✅ 单测 7/7 + 真机判据 2/3/4/5 全过 |
| [T-449](requirements/T-449.md) | 插件路由统一 5 秒超时：市场安装（几分钟）被当成失败，包却已经装上了 | ✅ 单测 5/5 + 真机复现 504 + 安装不再报错 |

> **本节补登 4 单（2026-11-20 收尾对齐账目）**：T-435 / T-437 / T-438 / T-441 一直在 `requirements/` 与 `changelog.md` 里，但从未进本表，属登记缺口，非漏做。

| 编号 | 摘要 | 状态 |
|---|---|---|
| [T-435](requirements/T-435.md) | 市场插件渲染无限循环：`getSnapshot should be cached` → `Maximum update depth exceeded` | ✅ 已实施（刀 A/A-补/B/C/D；老大确认点卡片真装过插件） |
| [T-437](requirements/T-437.md) | `desktopPnpm.runPlugin` 返回 Promise，市场读 `.stdout.on` 直接炸 | ✅ 已实施（单测绿；装完一个插件走到底已过） |
| [T-438](requirements/T-438.md) | 装完的包没进 profile：市场判「added nothing to the profile」并回滚 | ✅ 已实施（投影进 profile；`state.json` 有 3 条市场装入记录） |
| [T-441](requirements/T-441.md) | 座位名对齐 dsh：`sidebar.panellist` 是面板项，主区要 `main` 座 | ✅ 已验（真机切出主区面板；面板内部另有断点，见该单 §五） |

### 4.3 宿主服务契约（T-426 的依据，摘自拆包实测）

> 拆 `dshmarket@1.73.23` host 半：`ctx.inject(['webServer','loader'], …)`。
> 老大 08:44 否掉「装 `cordis-plugin-loader` 三件套」—— 那是换地基，会把插件加载权交出去。
> 重核后：dshmarket 对宿主的需求是 **4 个浅接口成员**，都不够着插件树。

| 服务 | 消费的成员 | 我们 |
|---|---|---|
| `webServer` | `register({kind,path,handler})` | ✅ 已有（T-407 刀 1） |
| `loader` | `entries()`，只读，零写 | ✅ T-423 |
| `desktopProfiles` | `.current` → `{name,dir}`；`.pluginActivation` 可选 | 缺 → T-426 |
| `desktopPnpm` | `.runPlugin(args,cwd,signal)`、`.list()` | 缺 → T-426 |

`settings` / `desktopPnpm.runExternalMarketPluginInstall` 全是可选（源码特性探测，缺了不回调）。

`dshmarket` 明写「第三方壳通过 `desktopProfiles` 宣布自己」，引官方文档
`dsh-plugin-desktop/docs/plugin-services.md#L190-L243`。这是上游给非官方壳的**受支持路径**，
不接就掉进 CLI 分支去调我们不存在的 `dsh` 命令。

### 4.4 已具备、不需要重做的（防止再被当成缺口）

- **宿主 cordis**：`host/extensions/extension-js-runtime.ts`、`extension-cordis-loader.ts`
  （三级回落：扩展自带 → 宿主 vendor → bundle 内联）、`extension-service-stubs.ts`；
- **客户端宿主**：`lib/plugins/dsh-module-loader.ts`（`__ModuleLoader__` queue/live 两段式）、
  `lib/extensions/client-plugin-host/`、`dsh-client-runtime|services|bundle|projections`；
- **安装流水线**：`host/extensions/install-runner.ts`、`install-spec.ts`（npm / github / git / tarball）；
- **宿主服务面**：`lib/plugins/dsh-host-api.ts`（9 条 handler）+ `dsh-host-routes.ts`。

## 五、验收债：代码已改，只差真机（28 条）

> 搬单口径沿用 t3-iter-7 §2.1：单据留在 `docs/plans/t3-iter-8/requirements/`，不搬。
> 「真机」包含 dev 壳；只有安装器行为必须用正式包。
>
> **2026-11-20 收尾状态：一条未销，整批移交下个迭代。** 本轮刀序被市场三层（T-427~T-451）占满，这 28 条没排进去；不因为“同属插件体系”就顺手勾掉。判据仍见各单原文。

| 批次 | 单据 | 一句话 |
|---|---|---|
| 装包与启动 | T-372 T-377 T-397 T-399 T-401 T-404 | 欢迎页/进度页、安装目录口径、工具审计、片头时序、设置页导航、免费对话标题色 |
| 进程与 sidecar | T-378 T-379 T-380 T-381 T-408 | 断线标死与重连对账、收尾日志、空闲回收不连坐 pty、日志等级、签到调度 |
| 插件体系 | T-383 T-385 T-386 T-387 T-389 T-390 T-417 T-418 T-419 | 主题运行时、客户端宿主流水线、座位注册、市场可用性徽标、安装流水线、ctx 门面、设备栏层级、设置页卡片单位、扩展执行器 cwd |
| 编辑与终端 | T-367 T-368 T-373 T-376 T-398 T-409 | 编辑工具参数边界、检索、快捷键注册可见、面板、候选弹层、快捷键迁移 |
| 面板像素与焦点 | T-402 T-403 T-410 | 免费对话独立窗、设置页卡片宽度、内置浏览器截图回执 |

## 六、刀序

一刀 = 一次可独立提交、可独立回滚的改动。

| 刀 | 内容 | 为什么排这里 |
|---|---|---|
| 0 | 开会话账 + 本 plan 重梳 | ✅ 已完成 |
| 1 | 实测清点：起 dev，核市场页现状、路由 404 余量 | ✅ 已完成 |
| — | ~~T-392 期 3 / T-390 刀 5 等旧刀~~ | 旧账仍在 t3-iter-8 名下，不占本轮刀序 |
| 8 | **T-423 `loader` 服务** | ✅ 已落 |
| 9 | **T-424 客户端发现与图生成** | ✅ 已落 |
| 10 | **T-425 下发与执行** | ✅ 记账完毕，不出代码 |
| 11 | **T-427 平台表补齐**：`cordis` / `ui-slots` / `ui-dockkit` 三键 + primitives 补 5 条导出 | ✅ 已验收（9 键 `require` 全通，550c 落座） |
| **11.5** | **T-429 `settings.section` 出口 + children 子座位** | ✅ 已验收（550c 整页设置真机可见，20 页签零回归） |
| 12 | **T-428 外壳插件摸底** | ✅ 摸底完成（57/63 包有 inject；必需档 slots/locale/remote 全齐） |
| 13 | **T-426 `desktopProfiles` + `desktopPnpm`** | ②层。官方市场的两条受支持路径 | 🚧 服务已落地，真机待验 |
| **13.1** | **T-430 `theme` 客户端服务 + `theme/change`** | 市场 UI 的硬前置：缺 `getTheme` 它整块崩 | ✅ 已验收 |
| **13.2** | **T-431 撤 `settings.general.item` 出口** | 与 T-429 重复承载，老大裁掉设置→外观那处 | ✅ 代码已落（108/108） |
| **13.3** | **T-432 左侧「插件」＝市场入口** | 入口形态：未装→一键装，已装→市场自己画 | ✅ 已验收（已装分支） |
| **13.4** | **T-433 门面反射键放行** | `ctx.theme.$$typeof` 抛错打断 commit → 弹窗整块点不动 | ✅ 已验收（真机切页签＋关弹窗） |
| **13.5** | **T-434 市场页只画市场插件那一组** | 550C 的 `settings.section` 段落挤占市场页 → 出口加 `onlyPlugin` | ✅ 已验收（真机） |
| **13.6** | **T-442 vendor 进程单例 + `/api` 转发通道** | ③层「市场里装的插件真能用」的最后一跳：插件客户端半的 `/api` 请求得有地方落 |
| 14 | **装官方 `dshmarket@1.73.23` 端到端验** | ✅ 已通过（2026-11-20 19:11 老大确认：市场已装、市场装的插件与激活均已测过；`extensions/.dsh-market/state.json` 有 3 条市场装入记录） |
| 15 | 验收债批量销账 | 放最后是因为前面几刀会改到同一片代码 |
| 16 | **T-443 入口形态收尾**：改名 DSH市场 + 弹窗只留市场整篇 | 纯减法，与 14 无依赖；排在验收债之后再动 UI，避免又一次「改完就返工」 |
| 17 | **T-447 市场兼容性**：`profileContext.installAnchor` | ✅ 单测 5/5 + 真机 hostVersion=0.2.2-rc.5 |
| 18 | **T-448 启用状态硬闸** | ✅ 单测 7/7 + 真机开关往返 |
| 19 | **T-449 写路由超时分档** | ②层的地基：安装 5 秒被判死，市场永远「报错但其实装上了」 |
| **19.1** | **T-450 首轮落盘去减法** | 正式包开机 5 分钟内启动必闪退（P0），打断一切验证；必须是这一刀 |
| **19.2** | **T-451 渲染期两处契约补齐** | dev 启动输入区整块被 ErrorBoundary 吃掉；不修就看不到任何插件座位，后续每刀都无法真机验 |

### 6.1 为什么 11 排在 13 前面

老大 09:31 的三层里，①是地基。上一版的顺序是「先补 host 服务（T-426）让市场 apply」，
结果市场即使 apply 了，它画的界面也 require 不到 `cordis` / `slots` —— 又会变成一轮白干。
**先把平台表补到和 dsh 一致，再谈装市场。**

## 七、待决策

| # | 问题 | 影响 |
|---|---|---|
| 1 | ~~`pnpm-lock.yaml` / `pnpm-workspace.yaml` 去留~~ **已决 11-20**：删两份、根目录加 gitignore。npm 是唯一真源，那两份已漂移（锁里少了运行时依赖 `@deepseek-ai/cordis`） | — |
| 2 | ~~座位名是否长期照抄 dsh~~ **已决 11-20**：照抄，`SLOTS` 一条同时存我们的名与 dsh 名（T-441：`sidebar.item` ↔ `sidebar.panellist`、`layout.main` ↔ `main`），不另做映射层 | — |
| 3 | 自制市场页（`plugin-center-market.tsx` + `dsh-market.ts`）是否退役 | 倾向退役，等官方 `dshmarket` 装上、界面出来之后再动 |
| 4 | ~~T-426 的 `desktopPnpm.runPlugin` 收到 `args` 后，安装目标落到哪个目录~~ **已决**：投影到 `desktopProfiles.current.dir`（T-438 落地） | — |
| 5 | T-423 的 `entries()` 返回哪些条目：全部已装扩展，还是只返回「能被市场管」的 | 返回少了显示不全；返回多了它会去管我们内置的插件 |
| 6 | primitives 的视觉语言要不要往我们自己的 UI 渗透 | 它现在已经是 dsh 原版（`vendor/dsh-primitives` + `tokens.css`），但**只挂在平台表上给插件用**，我们自己的组件不碰。要不要统一是一件事后议题，不是当前门槛 |

> 旧版 §五 里关于「12k 条承载方式」「旧源去留」「`awesome-dsh-plugin`」的条目，
> 随 T-420/421/422 一起作废，不再保留。

## 八、范围边界

- 不重写 dsh-market，不自己实现一套市场协议；
- **不引入 dsh 的运行时地基**：不装 `cordis-plugin-loader`（插件树/`EntryTree`）、
  `dsh-client-modules`、`dsh-host-webserver`、`dsh-cordis-client-runner`。
  契约按形状自己补（2026-11-20 08:44 定）。这是硬边界 —— 引入任何一个都意味着把插件加载权或 HTTP 归属交出去。
  **例外**：`ui-slots` / `ui-dockkit` / `cordis` 三个**平台单例包**属于「按源码 vendored 进来」
  （`cordis` 直接用 `node_modules` 里已装的 4.1.0），不是引入加载器 ——
  它们是 dsh seed 表承诺给插件的 9 个模块之一（见 §三）；
- 不碰官网 / 发布 / `website/` `server/` `deploy/`；
- 不做跨平台移植（WebView2 依赖仍在）；
- 不为单个插件写特例。

## 九、门禁基线

收尾时必须跑一遍，结果记进 `changelog.md`：

| 项 | 命令 | 基线 |
|---|---|---|
| 门禁总集 | `npm run ci:checks` | 114/114（t3-iter-9 收尾值；迭代期间 103→114 一路涨） |
| 文件体量 | `node scripts/check-file-size.mjs` | 超行合计 66 / 豁免 60 / 待拆分 6 / 无标记 0 |
| 版本一致性 | `node scripts/check-version.mjs` | 2.0.4（收尾 PATCH +1） |

## 十、移交

### 10.1 未销的单与债

| 项 | 状态 | 去向 |
|---|---|---|
| T-426 判据 2/3/4 | 5/6 只有单测，真机判据 2/3/4 未单独记 | 市场端到端已由老大确认过，单项判据勾选随下迭代补 |
| T-443 判据 4 | 环境缺 550C，验不了 | 整条留着，有 550C 再验 |
| T-447 判据 3 | 交 UI 实测 | 市场已跑通（老大确认），勾选待补 |
| T-441 面板内部断点 | 宿主路由没兜住插件的 `/api` 子路径 | **单独立项**（下迭代） |
| T-451 新账：`uiConversation` 被判未激活 | `guard.looksLikeContext` 把桩 Proxy 误判成 Cordis Context；报错文案误导，不影响功能 | **单独立项**（P3，优先只改文案） |
| 28 条验收债（§五） | 一条未销 | 整批移交下迭代 |

### 10.2 已知不支持

- `dsh-composer-plus` host 半要 `sessionQuery` / `sessionController`（背后是 dsh 整套会话引擎），本轮**不接**；它装得上、启得开、不激活，状态如实显示为 `waiting`。
- TTS 降级（插件 `dsh-chubby-whale` 缺本机 Python + `edge_tts`）：**不内置 Python、不自动 pip install**。插件是用户自选的增值项，它自己的降级链路照跑。
- `DbCronTools.List` 偶发 `ObjectDisposed_Generic`（P3）：今天全量日志仅 1 次、纯 `SELECT`、进程不崩；未立单，建议下迭代给 `DbClient` 重建加锁。

### 10.3 本迭代交付面

- 版本 **2.0.4**，安装包 `release/WishfulWork-2.0.4-x64-setup.exe`；
- 正式包开机 5 分钟内启动必闪退（T-450）已修并进包；dev 启动渲染报错（T-451）已修并真机复核；
- dsh 插件三层目标（能跑任意插件 / 能装官方市场 / 市场装的插件能跑）实机跑通。
