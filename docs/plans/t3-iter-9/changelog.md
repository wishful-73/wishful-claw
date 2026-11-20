# t3-iter-9 变更日志

> 本迭代从 2026-11-19 起。此前的日志在 [`../t3-iter-8/changelog.md`](../t3-iter-8/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

## 19:2x t3-iter-9 收尾：2.0.4 出包 + 账目对齐

老大 19:14 发起收尾。

**门禁**：`npm run ci:checks` **114/114**（含 `test:rust` 22.1s）；
`check-file-size` 超行 66 / 豁免 60 / 待拆分 6 / 无标记 0；
`check-version` 六处 2.0.4 一致 —— 含前端产物 `dist-renderer` 里的 `app-version.ts`，
只改源码不出包时它必红，这是守卫在起作用。

**出包**：`npm run build:tauri:bundle` → `release/WishfulWork-2.0.4-x64-setup.exe`（37.56 MB）。

- cargo release 4m38s + NSIS，三道构建期闸全过（`bundle.resources` 覆盖 / sidecar 无 `from "electron"` / `custom-protocol` 在）；
- 归集：exe 14.85 MB、worker 20.85 MB、sidecar 98.00 MB、es 0.25 MB；
- `clean-target` 顺手回收 1869 MB（debug deps 1470.8 + release deps 360.1）；
- 旧 `WishfulWork-2.0.2-x64-setup.exe` 已清，`release/` 只留当前版号一份。

**账目对齐**（四笔过期账 + 一笔登记缺口）：

| 账 | 原来写的 | 实际 |
|---|---|---|
| T-442 | 「代码已写、未提交、未验证」 | 早已提交；渲染层最后一跳由 T-444 补齐并真机过 |
| T-444 | 「真机待验」 | 三判据已真机全过（Bluxe 工作台出真数据） |
| T-449 | 「🚧 已实施」 | 判据 6/6 已 ✅（`200 + added 1 package`） |
| plan §九 | `103/103`、体量 `65/59` | 实测 `114/114`、`66/60` |
| T-435/437/438/441 | **从未进 plan 单表** | 补登；它们一直只在 `requirements/` 与 changelog 里，是登记缺口不是漏做 |

**刀 14**（装官方 `dshmarket@1.73.23` 端到端验）：老大 19:11 确认「市场已装、市场装的插件与激活均已测过」。
实测佐证：`extensions/dshmarket` 是官方 `dshmarket@1.73.23`（repo `dsh-market/dsh-market`），
每次启动 `fs` 与 `credentials/connection/subprocess` 服务都注入成功；
`extensions/.dsh-market/state.json` 有 3 条市场装入记录（`dsh-plugin-image-workbench` / `dsh-progress-nudge` / `dsh-evokit`）；
12 项扩展 = 8 `ready` + 1 `waiting` + 3 非插件目录。

**未销的债照实移交**（见 plan §十）：28 条验收债一条未销；
T-441 面板内部断点与 T-451 的 `uiConversation` 误判单独立项；
`dsh-composer-plus` 缺 `sessionQuery` / `sessionController` 记已知不支持。

**新包必须验的一条**：开机不足 5 分钟时启动正式包 —— 已登进 `docs/manual-verification.md` F 节，
这是 T-450 的现场条件，等下一次真重启才能过。

---

## 18:0x T-449 真机复核：同一个安装，从「504 但其实装了」变成「200 + added 1 package」

重启 dev 壳（CDP 9334）走市场自己的路由 `/dsh-market/install`：

- 改前：`504 超过 5000ms 没有回应`，ms=5026，8 秒后目录全在；
- 改后：`200`，ms=11125，`{ok:true, exitCode:0, stdout:"added 1 package in 936ms"}`。

顺带把探针装的 `dsh-evokit` / `dsh-progress-nudge` 用 `extension:remove` 删净，
`extensions/` 回到 12 项。判据 1-6 全绿（114/114）。

## 17:4x T-449 装的其实成了，只是被 5 秒超时判成失败

端到端试了一次市场自己的安装路由（dev 壳 CDP 9334，不走 UI）：

```
POST /dsh-market/install {url: github.com/buaaflyaway/dsh-progress-nudge}
→ 504 插件路由 /dsh-market/install 超过 5000ms 没有回应
→ 8 秒后 extensions/dsh-progress-nudge/{extension.json, node_modules} 全部落地
```

于是把「市场点安装报错、重试后两个 node 抢一个目录」的机械原因钉死了：
`extension-http.ts` 一个 `HANDLER_TIMEOUT_MS = 5000` 打天下，而市场的安装是
「跑完 pnpm 才 end()」的同步长请求。

改成按方法分档（GET/HEAD 5 秒，POST/PUT/PATCH/DELETE 10 分钟），写超时的文案改成
「任务可能仍在后台进行」—— 不能让用户因为超时去重试一个其实成功了的安装。
单测 `tests/extension-http-timeout` 5/5，其中包括「同样短超时下 POST 不被掐断」这条最小复现。
另外 `dsh-progress-nudge` 这一枚是实测装进来的（`extensions/` 下真的多了一个目录），
不想要就在设置 → 插件里删掉它。

## 17:10 T-447 / T-448 真机复核：hostVersion 回来了，启用闸门真生效

新起的 dev 壳（CDP 9334）上逐个对照：

- **T-447 判据 2 过**：`extension-js/http` 直调 `/dsh-market/registry`，回 `hostVersion: "0.2.2-rc.5"`
  （以前是 `null`）。宿主路由表 91 条，市场那五条路由都在。
- **T-448 判据 2/3 过**：`dsh-composer-ease` / `dsh-fs` / `linxin666-…`（`enabled:false` 那三个）全变 `disabled`，
  `tools[]` 只剩 `todo_write`；`dshmarket` 等六个仍 `ready`，`errors[]` 只剩 `dsh-composer-plus` 缺服务那一条。
- **T-448 判据 4/5 过**：`dsh-todo` 开关往返 —— `ready(1)` → 关 → `disabled(0)` → 开 → `ready(1)`；
  关着的时候 `call-tool` 回「扩展 dsh-todo 未启用」。

**复核里报出一个真回归，同轮修了**：第一版把 `disabled` 快照留在 `runtimeStates`，重新启用后
`ensureRuntime` 走缓存分支把它当结果返回 —— 开关打开也永远回不来。现在缓存里的 `disabled` 视为无效，
先删再装载（`disabled` 是「上次问的时候它是关的」，不是装载结果）。

`ci:checks` 113/113 重跑依旧绿。

## 16:20 T-448 启用状态成了硬闸：关掉的插件不再装、不占工具/路由/提示词

之前那个开关是假的：状态写在 `<dataDir>/extensions.json`（C# 侧），渲染层一直按它过滤，
可宿主半从来没读过 —— `installedExtensionIds()` 只扫目录，`ensureRuntime()` 见目录就起容器。
结果就是用户关掉的插件工具照样被收割、提示词片段照样注入、host 半路由照样注册。

三处改动：

- 新 `extension-enablement.ts`：**只有显式 `enabled === false` 才算禁用**。缺条目 / 文件不在 /
  JSON 坏了 / id 不在表里全算启用 —— 现场 12 个已装扩展只有 5 条状态，按「缺条目 = 禁用」判
  等于升一次级把用户插件全关了。缓存按 `mtime + size` 失效，因为写者是另一个进程。
- `ensureRuntime()` 顶部加硬闸，未启用直接返回 `status: 'disabled'`（第四形态，**不进 `errors[]`** ——
  那是用户的选择，不是故障）；已经在跑的就地释放（新 `releaseRuntime`，与 `reload` / 退出收尾共用）。
- C# 的「缺条目」默认值从 `enabled: false` 改 `true`：否则用户只要开一次插件面板，
  其余插件会被瞬间补写成停用并落盘 —— 那比「关了还在跑」更坏。

没有改 `install-runner` 去补写条目：写者是 C#，TS 再插一只手就有并发覆盖风险；
而缺条目已按启用判，用户打开插件页时 C# 会补上（现在是 true）。

单测 `tests/extension-enablement` 7/7；`typecheck:node` exit 0；`ci:checks` **113/113**；
C# `ExtensionManifest` 套件编译通过 + 16 断言。真机判据 2/3/4/5 待 dev 复核。

## 15:52 T-447 宿主把自己「自我介绍」给市场：提供 `profileContext.installAnchor`

挡住安装的那一步已经确认是「读不到宿主版本」。这次按官方给嵌入式宿主留的通道补上：
新 `extension-profile-context.ts` 把 `<dataDir>/dsh-host/node_modules/@deepseek-ai/dsh/package.json`
报成 `installAnchor`，`HOST_PROVIDED_SERVICES` 加 `profileContext` 并在 `provideHostServices()` 里 provide。

三个刻意的选择：

- **不编版本号**：树没落地就返回 `null`，让市场继续显示「未知版本」—— 那时我们确实不知道；
- **getter 不是快照**：vendor 是异步落地的（`prepareDshHostFor`），市场也是每次查都重读；
- **只给 `installAnchor`**：给 `name`/`dir` 会把市场带进 dsh CLI 的 profile 分支，与我们的安装流水线不同口径。

验证（不经过 UI，直接拿现场那份市场源码跑）：`dshHostInfo()` 由 `null` → `0.2.2-rc.5`；
同一份 `engines.dsh: '>=0.2.2-rc.3 <0.3.0-0'` 的 facts，传版本得 `compatible`、传 `null` 得 `unknown`。
单测 `tests/extension-profile-context` 5/5（含「清单缺失」「name 不对」「后落地」三种边界）；
`typecheck:node` exit 0；`ci:checks` **112/112**。
真机判据 2/3/4 待 dev 实例复核。

## 15:05 T-447 / T-448 登记（两条都定位到根因，不动手先立单）

**T-447 市场「不满足安装条件」**：已看到 dshmarket 源码里的判定链 ——
`deriveHostCompatibility` 拿 `hostVersion` 比声明，而 `hostVersion` 来自 `dshHostInfo()`，
它只在 dsh CLI 祖先目录 / Electron resources / `profileContext.installAnchor` 三处找。
我们三处都没：①② 不存在，③ `HOST_PROVIDED_SERVICES` 里没有 `profileContext`。
⇒ `null` ⇒ 声明了 `engines.dsh` 的条目一律「未知版本」被挡（没声明的条目不受影响，正好是「部分」）。
修法：把已有的 `<dataDir>/dsh-host/node_modules/@deepseek-ai/dsh/package.json`
（实测 `0.2.2-rc.5`）当锚点发出去，不编版本号。

**T-448 未启用插件照样占位**：`extensions.json` 里 `dsh-fs` / `dsh-composer-ease` /
`linxin666-dsh-client-ui-session-id` 都是 `enabled=false`，而 `list-tools` 里它们全是 `ready`、
工具照收 —— host 半 `ensureRuntime()` 一行都没读启用状态。
另一半：`dsh-todo` / `dsh-chubby-whale` / `dsh-media-desk` 连状态条目都没有（TS 装的插件不经过 C# 写入）
⇒ `extension:list` 看不见 ⇒ 浏览器半从未被加载。
修法：启用做硬闸（第四形态 `disabled`）+ 安装时补写条目，两侧同一口径。

---

## 14:55 T-446 `extensions/` 下不是扩展的目录不再被当成扩展

`installedExtensionIds()` 原来是「只读目录名、只筛 isDirectory」，于是扩展根下两个天然存在的目录
（`node_modules` 装插件落的依赖、`.dsh-market` 市场自有数据）被当成插件 id 去点名，
`extension-js/list-tools` 的 `states[]` 长期挂着两条假 `failed`，`errors[]` 3 条里占 2 条。

改成「名字筛 + 要求有 `extension.json`」，并把纯判定抽到新文件 `extension-directory-scan.ts`
（不碰 `data-dir`，所以能单测）。新单测 4 用例（临时目录造依赖目录 / 点目录 / 孄留目录）。

真机：`states[]` 12 → 10 项，`.dsh-market` 与 `node_modules` 消失；`errors[]` 3 → 1
（只剩 `dsh-composer-plus` 缺 `sessionQuery/sessionController`）；8 个真插件仍全在。

--- 只有浏览器半的 dsh 插件不再判「不可用」

`linxin666-dsh-client-ui-session-id` 每次启动都报一条「加载成功但没注册任何工具」—— 它 host 半是空壳，
产出全在浏览器半（清单 `dshClientEntry`）。这是 dsh 插件体系里合法的**第三形态**：T-444 补了 `routeCount`，
但只认 connection 路由，UI-only 插件两路都是 0，于是被判 `failed`。

改法：`extension-client-bundle.ts` 新增同步判定 `hasClientHalf(dir, manifest)`（清单 `dshClientEntry` 非空 +
不越界 + 产物存在，不读源码）；`resolveRuntimeStatus` 多收 `clientCount`，「工具 / 路由 / 浏览器半」
三样全零才判 `failed`，文案也改成点名三面；`RuntimeState` 多 `clientHalf`，装载时算一次，初判与
`reevaluate` 同口径。

单测 8/8（新增两条：有浏览器半 ⇒ ready；缺服务压过浏览器半 ⇒ 仍 waiting）。
真机：重启 dev 壳后日志里那行 `不可用` 消失，`extension-js/list-tools` 回
`linxin666-dsh-client-ui-session-id:ready`；12 项 = 9 ready + 1 waiting + 2 failed（后面两个是另一回事）。

顺带看到邻居问题：`extensions/` 下的 `.dsh-market` 和 `node_modules` 因为枚举只读目录名，也被当成扩展
并判 failed（`errors` 里 3 条里占 2 条）。已另立单。

--- 插件 `fetch('/api/*')` 真的落到 connection 了，Bluxe 工作台能用了

T-442 那次只做完了宿主侧：`extension-js/fetch` 写好了，**渲染层一次都没调**。
于是 Bluxe 工作台面板顶一条红「宿主接口返回 HTTP 404」、永远停在「正在连接工作台」。
根因两处、各自独立：

1. 渲染层管 `/api/*` 的只有 `createDshHostHandlers`（市场那几条 `agent-plugins/*`），
   插件的 `/api/image-workbench.status` 落到 `DEFAULT_HANDLERS`，回的就是那句
   「壳还没有实现宿主路由」；
2. 判定只数工具和我们自己的 http 路由，而 dsh 插件把路由注册在 `ctx.connection.fetch.register` 上
   （`host.js:642-713`），两边都看不到 → 判 `failed`「加载成功但没注册任何工具」。

改法：`client-plugin-boot.ts` 新增 `createConnectionRouteHandler()`，接在
`createDshHostHandlers(...)` **之后**：Web 语义搬给 `extension-js/fetch`，`unavailable` → 503 人话，
dsh 自己回的 `404 + "not found"` 当作「不归我」返回 `undefined`（交给默认 404），
`bodyBase64` 还原成二进制。宿主侧 `extension-vendor-services.ts` 给每个扩展 `provide` 的
`connection` 套一层 Proxy 账本，只拦 `fetch.register` 记 `path`；
`extension-js-runtime.ts` 里 `routeCount = pluginHttpRouteCount(id) + connectionRouteCount(id)`（含 `reevaluate`）。

真机（dev 壳 2.0.3 / CDP 9334）：
- 日志里 `[extension] dsh-plugin-image-workbench 不可用: … 没注册任何工具` **消失**；
- 打开 Bluxe 面板，`.iw-root` 1148×900 渲染出来，状态条是插件自己的真数据
  「守护已开 · 内置号池 0/0 · 剩 0 次」，左栏 AI 热点选题也是走 `/api` 拿的；
- 「DSH市场」弹窗仍 1120×780 正常打开（发现 / 主题 / 收藏 / 已安装 (1) / 全部 12.2k）。

`typecheck:node` / `typecheck:web` 均 exit 0。

**收尾拆分（同条目内）**：`ci:checks` 的 500 行门禁当时红灯 —— 这一刀把 `extension-js-runtime.ts`
顶到 504 行、且无标记。按 AGENTS.md 的规矩不写豁免、直接拆：读侧（`runtimeStatus` / `listTools` /
`promptSections` / `callTool` / `reload` / `runtimeError` / `countActiveExtensions` / `runtimeName` /
`installedExtensionIds` / `disposeAllExtensions`）整段搬到新文件 `extension-runtime-query.ts`（168 行），
装载侧只剩 358 行。边界是职责不是行数：新文件不 `new Context`、不 import 插件，只读运行时表；
表本身留在装载侧并改名 `runtimeStates` 导出，读写各一处。`extension-js-handlers.ts` 的 import 跟着换源。
拆完 `npm run ci:checks` **== 门禁通过 ==（110/110）**。

拆完重启 dev 壳复验：sidecar 打包/就绪正常，12 个扩展 8 ready + 1 waiting + 3 failed（均为存量），
CDP 直调 `extension-js/list-tools` 四段齐全。副产一个教训：`src/sidecar/runtime/activity.mjs` 用 `.mjs`
import 了被搬走的 `countActiveExtensions`，tsc 与 ci:checks 都不盖 `.mjs`，直到 `dev:full` 打 sidecar 才报
`No matching export` —— 已改源；以后拆 host 模块先跑一次 sidecar 打包。

遗留（已记在 T-444 §六，另立单）：纯 UI 插件（`linxin666-dsh-client-ui-session-id`）仍被判
「加载成功但没注册任何工具」—— 它连 connection 路由都不注册，是第三种形态。

---

## 14:10 T-443 左侧入口改名「DSH市场」，弹窗只留市场整篇，已安装页退役

用户裁定：市场插件自带「已安装」，我们那套自制分段没意义（里面的条目都是走社区市场时测的）。
`plugin-center-dialog.tsx` 整篇重写：拆掉 `PluginCenterTab` 分段与「已安装」分支，只渲染
`plugin-center-market-host` 那条链路；弹窗尺寸 `h-[780px] w-[1120px]`；关闭键换成
`rounded-xs bg-transparent p-1 opacity-70 …`＋`aria-label`（原样式继承深色底、`focus:ring-2` 出灰方块）。
删 `plugin-center-installed.tsx`（全仓 0 引用），i18n 删 `tabInstalled/tabMarket/source/loading/installedEmpty*`、
`pluginCenter.title` → 「DSH市场」/「DSH Market」，侧栏默认值跟上。
`ExtensionPanel.tsx` 补 `triggerSources` / `unimplementedSlots` 两枚账本徽章。
判据 1/2/3/5 真机通过；判据 4（550C 配置块在设置页可见）因 dev 环境没装 550C 未验。

---

## 13:55 T-442 vendor 服务改「进程一份」，`extension-js/fetch` 走 connection 分发

原来每个扩展各 `new Context()` 再挂一遍 credentials / connection / subprocess：
connection 的 Fetch 路由表按扩展分裂（分发处只有一张表）、subprocess 每份都往 `process`
挂 exit listener（11 个扩展 ⇒ `MaxListenersExceededWarning`）。改成进程级 `sharedVendorContext`
挂一次，各扩展只 `ctx.provide` 引用同一份；路由注册仍发生在插件自己的 ctx 上，卸插件照样自动撤。
新增 `extension-js/fetch`：参数是 Web 语义，走 `connection.createSharedFetchHandler('/api')`
以 owner 身份分发（绕开 BrowserAuth 的 cookie / Origin 那道门），文本回 `body`、二进制回 `bodyBase64`，
`connection` 没挂上回 `unavailable`。`extension-js/routes` 增补 `vendor: sharedVendorState()`。
**但渲染层没接上这条通道** —— 真正的收尾在 T-444。

---

## 14:20 T-441 工程账：pnpm 两份文件退场，T-426 的真机探针入库

`git status` 里挂了三天的那两份 `pnpm-lock.yaml` / `pnpm-workspace.yaml` 已裁定删除。
核过的三件事：① `package.json` 里没有任何脚本调 pnpm（只有一个叫 `test:desktop-pnpm` 的测试名）；
② 市场安装走 `install-runner` 的 **npm**（`install-runner.ts:152` 注释里写了为什么不用 pnpm 的
宽松 peer）；③ 锁已漂移 —— `package.json` 有 `@deepseek-ai/cordis`（cordis 平台单例运行时要它），
`pnpm-lock.yaml` 的根 importer 里没有。留着就是一份假依赖快照。

`.gitignore` 加 `/pnpm-lock.yaml` 与 `/pnpm-workspace.yaml`：只忽略根目录那一层，
插件安装目录里自己的 pnpm 锁不受影响。`node_modules/.pnpm`（661 项）是历史残留，
顶层是真目录（npm 布局），不影响本次删除。

同时 `scripts/probes/t426-install-market.mjs` 入库：它是 T-426 判据 2/3/4 的真机探针
（要从 npm 真装一次 `dshmarket`，不能进单测），不入库就只能靠记忆重写。
`plan.md §七` 待决策 1/2/4 三条同步回填为「已决」。

---

## 14:05 T-441 座位名对齐 dsh：`sidebar.panellist` 是面板项，整块侧栏是 `sidebar`，主区要 `main`

装了 `dsh-plugin-image-workbench` 却什么都不出现 —— 根因是我们把 dsh 的 `sidebar.panellist`
（**侧栏面板列表里的一项**，条目带 `id`/`order`/`label`，同 id 寻址 `main` 座）占给了整块侧栏。
插件注册一个 16px 图标把侧栏顶掉，它注册的 `main` 面板又没有座、无处落地。

`registry.ts`：`SLOTS.sidebar.dsh` 改回 `'sidebar'`；新增 `sidebar.item`（dsh `sidebar.panellist`，list）
与 `layout.main`（dsh `main`，list）；`SlotEntry`/`SlotRegistration` 加 `key`（`main` 寻址名）与
`panelId`（dsh `id`，侧栏项配主区面板）。`slot-seat.ts` 加 `readSlotKey`/`readPanelId`（空串当没给），
于是插件「照抄 dsh 的选项对象」直接可用。新增 `main-panel-store`（`activeKey`，`null` = 内置内容），
`content-area.tsx` 最前面让 `layout.main` 命中项接管主区，没选中时一行不动；
`sidebar-plugin-items.tsx` 把 `sidebar.item` 画成侧栏按钮，点击写 `activeKey`。

验证：`npm run test:slot-registry` 19/19（座位表断言同步 + `sidebar.dsh` 三条）；真机探针拿到
`layout.main#12 key='image-workbench'`、`sidebar.item#11`，点侧栏后 `activeKey` 由 `null` 变
`'image-workbench'`；`typecheck:web` / `check-file-size` / `check-mojibake` 全 0。

遗留：面板切出来了，内部仍停在「正在连接工作台」—— 该扩展没注册 `/api/image-workbench.status`，
Vite 用 `index.html` 200 冒充，属于「宿主路由该不该兜子路径」，另立单。

---

## 13:36 T-440 再接一个 vendor 服务 subprocess：composer-plus 只剩会话引擎那两样

`extension-vendor-services.ts` 加一项 `ctx.plugin(@deepseek-ai/dsh-subprocess-local)`。
这是 dsh 的本地子进程运行时（终端 / 命令跑在它上面），不依赖会话引擎，单独就能站住。

验证：探针 `probe-subprocess.mjs` 拿到 `subprocess` 实例；真机每个扩展的日志变成
`vendor 服务：credentials, connection, subprocess`，`dsh-composer-plus` 待办从 4 项降到
`sessionQuery, sessionController`。

遗留：`sessionQuery` / `sessionController` / `agents` 背后是 dsh 整套会话引擎（session → llm / scope /
workspace / projection），不是「再挂一个包」；另外 11 个扩展各挂一份 `subprocess` 引出了
`MaxListenersExceededWarning`（11 个 process exit listener），该收敛成单例 —— 与 T-439 的
「每扩展一份 connection」同一个根。

---

## 13:20 T-439 宿主接上 dsh 自己的 credentials / connection：市场插件不再停在「缺 connection」

### 一、真因

我们只 provide 11 个服务（`extension-service-stubs.ts` 的名单），而 `connection` 是 dsh 插件的普遍依赖
（`dsh-media-desk` / `dsh-plugin-image-workbench` / `dsh-composer-plus` 全要）。cordis 语义是「inject 缺一个就 pending」，
于是整个 host 半不 apply —— 装了等于没装。

### 二、改法

新增 `extension-vendor-services.ts`：用 `ctx.plugin()` 挂 vendor 的官方实现
`@deepseek-ai/dsh-credentials-local`（provide `credentials`）与 `@deepseek-ai/dsh-client-connection`（provide `connection`），
顺序不能反（connection 的 inject 里写着 credentials）。vendor 缺包/挂载抛错只写一行 stderr，不让整条扩展失败。

### 三、验证

- 先探针（`.wishful-work/notes/probe-connection.mjs`）：vendor cordis 起真 Context，两个包 `plugin()` 都成功，
  `get('credentials')` / `get('connection')` 拿得到，webServer 收到 `/api` + `/connect` 两条路由。
- 真机重启后：`vendor 服务：credentials, connection`；`dsh-plugin-image-workbench` apply 成功并拉起工作台
  （`server:8092`、开始同步样图）；`dsh-media-desk` 从「不可用」列表消失。
- 市场弹窗仍正常：`已安装 (1)`、`全部 (12k)`、53 个「安装」按钮。

---

## 12:48 T-438 装完的包投影进 profile：市场不再判「added nothing to the profile」

### 一、真因

市场的安装判定不只看 npm 退出码，装完它回读 profile：`lib/profile.js#readInstalled` 读
`<profile>/package.json` 的 `dependencies`，`lib/install.js` 再 `hasDshManifest(join(dir,'node_modules',name))`。
我们是「一插件一目录」（`extensions/<id>/node_modules/<pkg>`），市场眼里 profile 一点没变 ⇒ 判「命令成功但什么都没装」⇒ 回滚。

### 二、改法

`install-runner.ts` 的 `writeExtensionManifest()` 末尾追加 `projectIntoProfile()`：

- `<profile>/package.json` 写/更新 `dependencies[name] = version`（其它字段保留）；
- `<profile>/node_modules/<pkg>` 用 junction 指回插件目录里的真实包（已存在则不动）；
- 整段 try/catch，失败只记日志 —— 投影失败不能让 writeExtensionManifest 抛错，抛了就 rollback 删掉刚装好的包。

我们自己的 loader / `installedExtensionIds()` / `desktopPnpm.list()` 都不动，投影只是给外人看的门面。

### 三、验证

- `npm run typecheck:node` exit 0；
- `npm run test:desktop-pnpm` exit 0（7 条全绿，成功路径仍要求包真在 `node_modules` 里）；
- 真机待验（重装一个插件看市场认账）。

---

## 12:47 T-437 `desktopPnpm.runPlugin` 改成同步返回句柄：市场不再 `undefined.on`

### 一、真因

市场 `lib/dsh-cli.js:1271` 是 `const handle = service.runPlugin(...)`，紧接着 `:1301 handle.stdout.on('data', …)`。
我们返回的是 Promise ⇒ `handle.stdout === undefined` ⇒ `Cannot read properties of undefined (reading 'on')`，npm 根本没跑。

### 二、改法

`desktop-pnpm.ts` 同步返回 `{ stdout, stderr, done, cancel }`：内部仍走 `install-runner` 的
`startInstall` / `cancelInstall`，输出用 `PassThrough`；拒收参数不再「提前 resolve」，而是往 stderr 写一句中文、
把 `done` 判成 `exitCode 1`。

### 三、验证

- `npm run typecheck:node` exit 0；
- `npm run test:desktop-pnpm` exit 0（含「句柄形状」回归一条：先接流再等 done）；
- 真机：点「确认安装」`dsh-chubby-whale`，市场日志出 `event=install pinned to the registry's latest`，
  npm 真跑了、扩展目录落地，**不再报 `reading 'on'`**。

---

## 12:46 T-435 刀 E：空路由表先叫醒宿主半 —— 冷启动首开市场不再要手动重载

### 一、真因

宿主的路由表是「host 半 apply 完」的副产物，而 host 半是**懒加载**的：`extension-js/http`
只在路径第一段恰好是扩展 id 时才 `ensure`。市场的 id 是 `dshmarket`，它注册的是
`/dsh-market/*` —— 第一段对不上，于是**没有任何一条请求能反过来叫醒它**，表永远是空的：
首开市场 → 表空 → 判不出归属 → 透传给 Vite → 目录加载失败；手动「重载插件」后表才从 0 变 57。

### 二、改法

`client-plugin-boot.ts`：读表拿到空结果时，先调一次 `extension-js/list-tools`
（它本来的语义就是「把已启用的扩展都 ensure 一遍」），再读一次表。
加 10s 冷却，别让每次静态资源请求都付一遍 apply 的代价；叫醒失败也照旧返回空表、请求透传，不 500。

### 三、验证

- 冷启动 dev（`dev:stop` → `dev:full`，sidecar pid 全新）后直接 `extension-js/routes` → **57 条**，
  并伴随全量 apply 日志（`client-resume-button` / `dsh-550c-boot` / `dshmarket` …）。
- 点左侧「插件」→ 弹窗「市场」页**无需重试**直接出真目录：`全部 (12k)`、7 个分类 chip、
  `dsh-market v1.73.23`、`dsh-media-desk` 等卡片。
- `npm run typecheck:web` exit 0；`check-file-size` 无未标记超行。

---

## 12:40 T-435 刀 D-补：插件路由抛错时把 stack 写进宿主日志

市场把自己的错误吞成一行 `route error: Cannot read properties of undefined (reading 'on')`
写进 `extensions/.dsh-market/log.ndjson`，只有 message 根本定位不到是哪个分支；
宿主管道这边原来也只 inline 回一句 message。现在 `runHandler` 的 catch 分支同时 `logError` 带 stack，
下一轮「安装按钮点了没反应」不用盲猜。（纯诊断，不改行为。）

---


### 一、刀 C：谁的路径不靠命名巧合了

原来判「这条 `/<第一段>/…` 该不该转给插件」用的是「第一段 == 已装扩展 id」。
对 `dsh-composer-ease` 恰好成立（包名 == 目录名），于是这条判据看起来是对的。
官方市场的 id 是 `dshmarket`，而它注册的是 `/dsh-market/registry`、`/dsh-market/install`……
**包名带连字符、目录名不带** ⇒ 判据为假 ⇒ 请求透传给 Vite ⇒ `index.html` 冒充 200 JSON
⇒ 市场拿到 `{}` ⇒ 「the catalog response carried no data」。

新建 `lib/plugins/dsh-plugin-route-match.ts`：以宿主半真有的路由表（`extension-js/routes`）判归属，
`exact` 优先、同类最长优先 —— 与 `extension-http.ts:matches` / `:pickRoute` 同口径。
`client-plugin-boot.ts` 改用它，老的「第一段兜底」只作表还没热起来时的兜底。

### 二、刀 D：请求体（写操作的全部）

市场的写入口（安装 / 启停 / 收藏 / 快照）全是 `POST + content-type: application/json`，
插件侧用 `for await (const chunk of request)` 读体（市场 `lib/http.js` 的 `readJsonBody`）。
我们三层都没带体：

1. `client-plugin-boot.ts` → 加 `requestBody()`，把 `init.body` 收成字串（只收 `string` / `URLSearchParams`；
   `FormData` / 流一律不带 —— 带一半的二进制比不带更坏）；
2. `extension-js-handlers.ts` → `extension-js/http` 接受 `body` 转给分发；
3. `extension-http.ts` → `createRequest()` 产出的合成请求实现 `[Symbol.asyncIterator]`，
   把体作为一块 `Buffer` 吐一次 —— 插件那边 `for await` 就能读完。

### 三、真机验证（dev 2.0.3，CDP 9334）

- 打开「插件 → 市场」：市场页画出真实目录（分类、12k 条、卡片与「安装」按钮），
  不再是被 550C 那几块挤住或只剩恢复面板；
- `extension-js/routes` 返回 **52 条** `dshmarket` 路由，含 `/dsh-market/toggle`；
- 请求体对照（同一条路由，仅差 `body`）：
  - **带** `{"name":"__probe__","enabled":false}` → `400 {"error":"plugin is not installed"}`
    ⇒ 体内的 `name` 真被解析到了；
  - **不带** → `500 {"error":"Unexpected end of JSON input"}` ⇒ 这就是之前写操作全废的样子。

### 四、门禁

`typecheck:web` / `typecheck:node` exit 0；`test:dsh-theme` 57、`test:dsh-service-provide` 13、
`test:plugin-guard` 16、`test:plugin-client-host` 13、`test:dsh-client-services` 29、
`test:dsh-market-entry` 11、`test:slot-registry` 19；`ci:checks` **110/110**。

---

## 12:05 T-434 落地：市场页只画市场插件那一组，550C 不再挤进来

### 一、真凶不是 `plugins.bundle.config`

老大看到的那一大块（外观 / 550C 开机动画 / UEG 登录界面 / 便捷输入框 / 版本与更新…）
其实是 **`settings.section` 座位里的 550C 条目** —— 市场宿主当时用
`<SlotOutlet name="settings.section" />` **无差别渲染整座**，而 550C 也往这座注册了自己的设置段落
（它在设置页有独立页签，T-429）。

### 二、改了什么

1. `lib/slots/slot-outlet.tsx`：座位出口新增 `onlyPlugin?: string`（按 `pluginId` 过滤），
   与已有的 `only`（按条目 id）并列 —— 是出口能力，不为某个插件特判。
2. `lib/extensions/official-market.ts`：新增 `isOfficialMarketId(raw)`（`raw is string`），
   `findOfficialMarket` 复用它 —— 「装没装」与「座位里哪条算市场」永远同一把尺子。
3. `plugin-center-market-host.tsx`：判据从「座位里有任何插件条目」收紧为
   「座位里有**市场插件**的条目」；渲染时传 `onlyPlugin`；`resetKey` 改用 `marketPluginId`。
4. `plugin-center-dialog.tsx`：`plugins.bundle.config` 座位从 `DialogContent` 内容区之外
   **搬进「已安装」页**（列表在上、配置在下，列表自己滚）。

### 三、真机验证（dev 2.0.3，CDP 9334）

- 打开插件中心（默认市场页）：市场面板文本只剩市场插件自己的恢复面板，**550C 那几块全没了**；
- 点「已安装」：installed `visible:true` / market `hidden`，扩展列表正常；
- 市场插件仍在场时市场归它画（不回归 T-391/T-432）。

### 四、测试与门禁

- `test:dsh-market-entry`：9 → **11/11**（+2 条 `isOfficialMarketId` 正反例）；
- `test:slot-registry` **19/19**；`test:dsh-theme` **51/51**。

### 五、连带暴露（登记为 T-435）

市场插件在页面里 `mounting failed`（`ctx.provide` 未接线）→ 降级渲染 → `getSnapshot should be cached`
→ `Maximum update depth exceeded`，最后显示它自己的「插件市场无法显示」恢复面板。
登记 [T-435](requirements/T-435.md)：真正议题是「渲染侧要不要一份真 `provide`」（服务图），本刀不碰。

---

## 11:52 T-433 落地：门面反射键放行 —— 插件中心弹窗不再「点不动」

### 一、现象（老大报的：「切换不动」）

dev 壳里点左侧「插件」，弹窗打开后：点「已安装」页签高亮不动、点 ✕ 关不掉、弹窗内所有按钮全无反应。
不是页签逻辑写错，是**整块弹窗的 React 交互都死了**。

排查排除了三层假象：
1. 真实鼠标事件（`Input.dispatchMouseEvent`）命中按钮 —— `elementFromPoint` 就是按钮本身，没被遮挡；
2. 事件路径完整 —— `document-capture → button-self → body-bubble` 三处都收到，没人 `stopPropagation`；
3. DOM 不是孤儿 —— 从 `#root` 的 `FiberRoot.current` 遍历能找到同一个节点（`sameAsPage: true`）；
4. 但 `MutationObserver` 记到 **0 次变更**，连直调 `hook.queue.dispatch('installed')` 都不重渲染 ⇒ 更新提交不进去。

### 二、根因（console 实据）

打开 `Runtime.consoleAPICalled` 抓到的关键一行：

```
[exception] Error: [plugin:dshmarket] ctx.theme.$$typeof 不在主题面里。
    at reject (src/lib/extensions/guard.ts:7:17)
    at Object.get (src/lib/extensions/guard.ts:45:18)
    at addValueToProperties (react-dom_client.js)
    at addObjectToProperties (react-dom_client.js)
    at logComponentEffect (react-dom_client.js)
```

插件的 `useEffect` 把 `ctx.theme` 当依赖丢进去，React 19 dev 的 `logComponentEffect` 会**反射对象键**
（`$$typeof` / `then` / `toJSON` …）来拼日志；而 `guardedTheme` 的 `get` 对任何非服务成员一律 `reject()` 抛错。
抛错落在 commit 阶段 ⇒ 整棵子树后续更新被打断 ⇒ 表现就是「点什么都不动，控制台只有一行主题面报错」。

### 三、改了什么

- `src/renderer/src/lib/extensions/guard.ts`：新增 `REFLECTED_KEYS`（`$$typeof`/`then`/`toJSON`/`toString`/
  `valueOf`/`constructor`/`nodeType`/`length`/`name`/`inspect`）；`guardedTheme` 与 `ctx` 本体的 `get` 对
  **symbol 或反射键**走 `Reflect.get`（有就真值、没有就 `undefined`），**不抛**。
- 其余未声明/未实现键**照旧抛** —— T-385 的 API 纪律不回退（`ctx.theme.whatever` 仍报「不在主题面里」）。
- `tests/dsh-theme/program.ts`：+7 条断言（反射键不抛 / `then` 为 undefined / `toString` 照常 / 业务键仍抛）。

### 四、真机验证（dev 壳 2.0.3，CDP 9334）

`location.reload()` 后重点「插件」→ 真实鼠标点「已安装」：

- 页签高亮：`已安装:true / 市场:false`（此前恒为 `已安装:false / 市场:true`）；
- 面板：installed 区去掉 `hidden`，market 区变 `hidden`（真切换）；
- 控制台**不再**出现 `ctx.theme.$$typeof 不在主题面里`。

### 五、连带暴露（本刀不修，另立单）

市场插件自身在页面里 `Maximum update depth exceeded`（`getSnapshot should be cached` 那条告警的后果），
被我们的兜底面板接住 —— 属 T-386 遗留，不在本刀范围。

### 六、门禁

`npm run ci:checks` = **109/109 通过**。

---

## 11:16 真机验收：T-430 / T-431 / T-432 三刀一起过（dev 壳 2.0.3，CDP 9334）

三刀已分三次提交（不 push），真机一次性连着验：

1. **T-432**：点左侧「插件」→ 弹窗**默认落在市场页**；dev 扩展目录里 `dshmarket` 本来就装着，
   所以那块界面是**市场插件自己画的**（「插件市场 / 发现社区为 DeepSeek Harness 开发的插件 /
   dsh-market / 申请收录插件 / 发现・主题・收藏・已安装・已屏蔽・高级・任务」）。
2. **T-430**：上述界面能画出来，本身就是判据 —— 缺 `ctx.theme.getTheme` 时它整块崩，
   且页面上也没出现「插件画的市场界面崩了」那句兜底实话。
3. **T-431**：设置 →「主题外观」内容区只剩「主题、外观和偏好设置 / 语言 / 界面显示语言…」，
   550C 那整块插件设置行（开机动画 / UEG / 配色）**已不在**；插件设置仍能从左侧「550C」「插件市场」
   两个独立页签进（T-429 的 `settings.section` 出口）。

旁证：设置页左导航能看到「550C」「插件市场」两个插件页签，说明 T-429 的页签出口与 T-431 的撤除不冲突。

> 备注（非本轮范围）：插件中心弹窗底部那个 `plugins.bundle.config` 区（「外观 / 550C 开机动画 / UEG 登录界面」）
> 在弹窗里占的高度偏多，会把市场本体挤到下方。那是 T-418 的合卡出口，本刀没动，留待老大定是否单独登记。

---

## 11:08 T-432 落地：左侧「插件」＝官方市场入口（门禁 109/109）

### 一、做了什么
- 新增 `lib/extensions/official-market.ts`（纯逻辑，可测）：
  - `OFFICIAL_MARKET_SPEC = 'dshmarket'`（一键安装的包名）、`OFFICIAL_MARKET_KEYS`（`dshmarket` /
    `dsh-agent-plugins-market` / `dsh-plugins-market`，洗过 scope/版本/`.git` 后比对）；
  - `findOfficialMarket(installed)`：拿 `id`/`name`/`packageName` 任一命中即算，「装没装」只有这一处判断。
- `plugin-center-market-host.tsx`：三层顺序 —— **没装**（读扩展清单）→ 一张「一键安装」卡；
  **装了且它自己画** → `SlotOutlet('settings.section')`；**装了但崩了** → 自制市场兜底 + 一句实话（原有行为不动）。
  未装那一屏**不给目录、不给搜索框**：目录由市场插件带，再拄一份只会追着上游改版跑。
- `plugin-center-dialog.tsx`：默认页签 `installed` → `market`（这个入口就是来装/用市场的）。
- 文案三条进 `locales/{zh,en}/settings.json`（`pluginCenter.officialMissing*`）—— 不补的话 `test:i18n-coverage` 直接红。
- 新增 `tests/dsh-market-entry/program.ts`（9 条）+ `package.json` 脚本 `test:dsh-market-entry`。

### 二、为什么不拿座位条目判「装没装」
座位条目要等插件 boot 完才出现。弹窗开得比 boot 早时会误判成「没装」，用户去点一键安装，
于是装第二遍。所以「装没装」读扩展清单（磁盘事实），「谁在画」才读座位（运行时事实）。

### 三、验证
- `npm run test:dsh-market-entry` → 9/9；`npm run ci:checks` → **109/109 通过**。
- 真机待验：未装市场的机器上开「插件」→ 看到安装卡；点安装→ 进度弹窗 → 装完后该页由市场插件自己接管。

---

## 10:57 T-431 落地：撤掉设置 → 外观里的插件设置行出口（门禁 108/108）

### 一、做了什么
- `components/settings/SettingsPage.tsx`：删掉 `useSlotAnchors('settings.general.item')` 与 `generalAnchors`，
  连带 `useMemo` import；注释写明「改走 `settings.section` 独立页签，别再开第二个出口」。
- `lib/slots/registry.ts`：删掉 `settings.general.item` 条目。**不留「登记了没出口」** ——
  那样插件注册会静默成功、界面上什么都没有，正是 `dsh-slot-names.ts` 开头骂的那类坑。
- 三处测试跟着改口径：
  - `tests/slot-registry/program.ts`：期望座位清单去掉该项，另加一条「它不能悄悄回来」的断言；
    原 T-396 用 `settings.general.item` 当样例的地方换成 `plugins.bundle.config`，
    原意（inject 真跑回调 / 撤掉后座位清空）一字不改地保住；
    新增 T-431 用例：已撤座位的 inject 不跑回调、进「未实现」账本、direct register 当场抛。
  - `tests/dsh-module-loader/program.ts`：期望表去掉该项，并断言 `dshSlotToOurSlot('settings.general.item') === null`。
- `slot-outlet.tsx` 的 `cardEntries` / `anchorEntries` **不动**：那是「设置页类座位按 pluginId 合卡」的通用规则，
  T-431 只是拿掉了它当下唯一的调用点，不是「没人用的分支」。

### 二、为什么
老大 10:44 裁定：同一批开关分居两处（`settings.section` 页签 + 外观行）不像话，插件设置只留一个出口。

### 三、验证
- `npm run ci:checks` → **108/108 通过**，`typecheck`（node/web/test）全绿。
- `test:slot-registry` 19/19，其中 T-431 两条用例为本次新增。
- 真机待验（要等 dev 壳重启后进设置页看：外观页不再有插件行，插件设置只在「插件」页签里）。

---

## 11:xx T-426 落地：`desktopProfiles` + `desktopPnpm` 两个服务真 provide（单测 7/7）

### 一、做了什么
- 新增 `src/host/extensions/desktop-pnpm.ts`：
  - `createDesktopProfiles()` → `current = { name: 'wishful-work', dir: <本实例 extensions 根> }`，
    **绝不指 `~/.dsh/profiles/*`**；`pluginActivation` 故意不给，让上游按 `hostReplayWaitMs: 8000` 等我们重放。
  - `createDesktopPnpm()` → `runPlugin(args, cwd, signal)` 只认 `add/install <spec>`，解析后直接喂给
    `install-runner.startInstall()`（不另写一套安装）；`signal` 真接到 `cancelInstall()`；
    `list()` 读扩展目录名。注入点（假进程 / 扩展根 / 广播通道）只给单测用。
- `extension-service-stubs.ts`：`HOST_PROVIDED_SERVICES` 补两名 + `provideHostServices()` 真 provide。
- 新增 `tests/desktop-pnpm/program.ts`（7 条）+ `package.json` 的 `test:desktop-pnpm`。

### 二、为什么
`dshmarket@1.73.23` 的三分支里，**只有 `desktopProfiles` 在场**它才走第三方壳分支；
没有它就去调我们不存在的 `dsh plugin` CLI。这是上游给非官方壳的唯一受支持路径。

### 三、验到哪
单测 7/7：服务名与真的 provide、profile 隔离、成功、失败（`E404` → `exitCode: 1` 不抛）、
取消（`AbortSignal` → `cancelled: true` + `kill()` 真调）、拒收参数不 spawn、`list()`。
`npm run typecheck:node` 通过。判据 2/3/4（真机走第三方壳分支、市场点安装落到我们流水线、装完不重启就重放）待 dev。

### 四、边界
`remove/uninstall` 未接（回人话 + `exitCode: 1`，不假装删干净）；`timedOut` 恒 `false` 不编。

---

## 10:4x T-428 摸底完成 —— inject 频次表 + 三档 + 三条待裁

### 一、摸了什么

扫 `D:\claw\deepseek-harness\packages\client` 全 **63 个包**，**57 个**声明了 `inject`（真写法是
模块级 `export const inject = [...]`，不是对象字段）。成员面从**使用方**侧抓 `<ctx>.<service>.<member>`
点号链 —— 被伸手的地方就是桩的最小面。

新探针（可重跑）：`scripts/probes/t428-inject-scan.mjs`、`scripts/probes/t428-service-usage.mjs`。

### 二、结论

- **必需档（>50%）三个全齐**：`slots` 47/82%、`locale` 43/75%、`remote` 32/56%。
  也就是说「插件看不见」已经不是「必需服务缺席」这一类问题了（T-427/T-429 已经把它按下去了）。
- **常见档（10~50%）真有缺口**：`configForms` 17、`sidebarRight` 10、`shortcuts` 8、
  `uiWorkspace` 8、`sidebarRightTabs` 7、`uiSession` 6。
- **最热单成员是 `uiConversation.events`（20 个文件伸手）**，现在它是桩、真调就抛 ——
  这条比新增任何服务都更影响「插件能不能跑到底」。
- 个别档 40+ 个服务每个只 1~2 个包用，按硬边界不做。

### 三、待裁

`configForms` 桩 vs 真实现、`sidebarRight(Tabs)` 先桩后接、`shortcuts`/`uiWorkspace` 真实现（薄）。
建议写进 T-428 §五。**本刀不动产品代码**，只加两个探针脚本 + 需求单。

---

## 10:2x T-429 落地：`settings.section` 出口 + children 子座位 + inject 补跑

### 一、改了什么

- `registry.ts`：`SlotEntry.name` 放宽成 `string`；新增 `childDecls` 声明表与 `childSeats()`；
  `register` 的合法集 = 静态 `SLOTS` ∪ 已声明子座位；条目走了走 `releaseChildren`。
- `slot-seat.ts`：`label` 是函数也能取名字；`resolveSlotName` 认第三种名（子座位）；
  **`inject` 从「当场跑或记一笔」改成三态**（已存在当场跑 / 不存在挂着等声明 / 忘掉了撤干净），
  带 `running` 闸门 —— callback 里的 `register` 会推版本号，不拦直接栈溢（单测当场撞上）。
- `slot-outlet.tsx` / `client-host.ts`：座位名放宽，`onSlotResolved` 销掉假「缺座位」账。
- `SettingsPage.tsx` + `ui-types.ts`：`settings.section` 有条目才出页签（`slot:` 前缀页）。

### 二、为什么 `inject` 必须能等

`dsh-550c-boot` 在 apply **开头**就 `inject('settings.550c.item')`，那个子座位是它**后面**
`register({ children })` 才声明的。旧的同步模型下这个 inject 永远不命中 —— 整页行一个都插不上，
插件还以为自己装好了。

### 三、实测（dev 壳 2.0.3，CDP 9334）

- `t429-settings-tab.js`：设置页侧栏出现 `550C`；点进去渲染出 415 字的全部行。
- `t429-settings-tabs-sweep.js`：20 个页签逐个点开，`empty: []`。
- `test:slot-registry` **18/18**（新增 1 条 T-429 用例，含「晚到补跑 + 销账」）。

门禁：`ci:checks` **106/106**、`typecheck:web` 干净、文件行数无新增超行项。

### 四、顺手

`scripts/probes/t427-550c-dom.js` 带 BOM + 混用换行（PowerShell `Set-Content` 写坏的），
`check-mojibake` 因此红 —— 剥 BOM、统一 LF，扫 3303 个文件全净。

---

## 10:0x T-427 判据回填 + 新立 T-429（`settings.section` 没有出口）

### 一、T-427 验收真机实测

不看窗口名、不看声明表，直接问渲染层要真值：新增探针
`scripts/probes/platform-table-check.js`（走 `window.__ModuleLoader__` 的账本拿到
`required.LiveCreateOptions.require`，逐键调一遍并 catch）。dev 壳 2.0.3 实测：

- `mode: live`、`availableKeys` **9/9**、`resolve` **9/9 `ok:object`**（含 `@deepseek-ai/cordis` /
  `dsh-client-ui-slots` / `dsh-client-ui-dockkit`）；
- `primitivesExtraExports`：`observeComposition` / `modalSelector` / `closeTopModal` /
  `isBehindModal` / `useModalLayer` **5/5 存在**（§1.2 说的那 5 条裁口补上了）；
- `loadedIds: ["dsh-550c-boot"]`、`pendingIds: []` —— 只有它一个注册，没有掉队的。

判据 3 的正面证据：设置 → **外观** 里能看到「550C 开机动画」等插件行（`settings.general.item` 座，
`SettingsPage.tsx:260` 的 outlet）。

### 二、判据 3 的另一半没过 —— 立成 T-429

`dsh-550c-boot` 用 `ctx.slots.inject('settings.section', …)` 声明的整页设置（页签「550C」）
在设置页里**不存在**。查完链路：座位表有（`registry.ts:66`）、`inject` 当场就跑了、
注册也进了注册表 —— 问题是 **`settings.section` 全仓只有一个出口**：
`plugin-center-market-host.tsx:65`（插件中心弹窗内）。设置页 `SettingsPage.tsx` 只渲染了
`settings.general.item`。还有第二层：550c 的行注册在 `children` 声明的**子座位名**上
（`settings.550c.anim.550c` 等），而我们的 `SlotEntry` 根本没有 `children` 字段。

两者不修，「dshmarket 装上了」也只是个空壳 —— 它的主面板同样走 `settings.section`。
写进 `requirements/T-429.md`（含 `SlotCore` 语义对齐、不写特例、两条出口共存）。

### 三、本刀范围

文档 + 一个探针。不动产品代码，不动 `settings.section`（那是 T-429 的活）。


老大 09:36：「重新梳理登记文档，把之前让人误解的文档给我纠正，或者直接删了」。

### 一、删掉的（三条，从未写过代码）

`T-420` / `T-421` / `T-422` —— 全部为「自制市场页承载 `awesome-dsh-plugin` 12k 条目录」服务。
市场由 `dshmarket` 自己画之后，这三条的前提整个消失。`git rm`，不留尸体。
`parseInstallSpec` 的能力在 `install-spec.ts` 里照常工作，**删单不删代码**。

### 二、纠正的错口径（上一版最误导人的三处）

| 上一版 | 实际 |
|---|---|
| 「Cordis 运行时已具备、不需要重做」 | **宿主侧**（node，4.1.0）具备；**渲染层平台表 `@deepseek-ai/cordis` 从未 register** |
| 「装了 `loader` 服务市场就能 apply」 | 只叫醒 host 半；client 半的座位/运行时仍缺 |
| 标题「dsh 插件市场『能用』」 | 目标是「能完整运行 dsh 插件」，市场是可安装物 |

### 三、新登记的两条

- **T-427 平台表补齐**：`seed.ts:29-37` 承诺 9 个平台单例，`DSH_PLATFORM_MODULE_KEYS` 也写了 9 个，
  但 `sharedTable.register` 只执行 6 次 —— `cordis` / `ui-slots` / `ui-dockkit` 三键**登记了名字没挂实现**；
  primitives 挂的还是 171 行 min 版，`vendor/dsh-primitives/` 完整版躺着没接。
- **T-428 外壳插件摸底**：`inject` 面（`@deepseek-ai/dsh-client-ui-settings` 这类）由 dsh 自己的
  boot entry provide，我们一个都没有。先调查再动手，不猜。

### 四、刀序重排

原来是「先补 host 服务让市场 apply」。现在改成 **刀 11 = T-427 平台表 → 刀 12 = T-428 摸底 →
刀 13 = T-426 → 刀 14 = 端到端装 `dshmarket`**。理由：平台表不补到和 dsh 一致，
市场即使 apply 了也画不出来，又是一轮白干。

## 17:xx 更正：官方是 `dshmarket`，社区版已移出，T-426 撤回作废

上一小时我把两件事弄反了，老大一句「你现在又在梦游」直接点破。

### 一、两个包的真身（npm 实测）

```
dshmarket@1.73.23
  repository.url = git+https://github.com/dsh-market/dsh-market.git
  homepage       = https://dshmarket.com
  license        = MIT

 dsh-agent-plugins-market@0.15.3
  repository.url = git+https://github.com/Sivan757/dsh-agent-plugins-market.git
```

前者是**官方市场**，后者是**社区版**。我第二回把社区版当成了「我们真正的市场」，
还用它的 `inject = ['skills','commands']` 去否定官方市场需要 `desktopProfiles` / `desktopPnpm`
—— 拿甲包去论证乙包，是两个独立错误叠在一起。

### 二、已做的处置

- dev 壳已停（`npm run dev:stop`；壳本来就已不在，顺手清了孤儿 `shell.lock`）。
- `~/.wishful-work-dev/extensions/dsh-agent-plugins-market/` **已删（33 MB）**，
  `extensions.json` 里那条一并移除；剩余键：`demo-panel, dsh-fs, client-resume-button,
  dsh-550c-boot, linxin666-dsh-client-ui-session-id, dsh-composer-ease`。

### 三、文档纠正

- `T-426.md`：状态从「❌ 作废」→「📋 已登记，未开工」；原「作废裁定」段换成了两个包的对比表
  + 我错两次的自陈；原契约面（`desktopProfiles` / `desktopPnpm`）**重新有效**。
- `T-425.md`：收窄结论保留（我们自己的加载器确实不缺口），但**撤回了那条错证据** ——
  「市场插件 `status: ready` / 77 条路由」说的是社区版，不能算数；官方市场界面至今未验。
- `plan.md`：`desktopProfiles`/`desktopPnpm` 恢复为「缺 → T-426」；刀序 11 改为**下一刀就是它**；
  决策 9/10 改回未定。

### 四、下一步（不再换道）

1. 把官方 `dshmarket` 装进 dev 扩展目录（走现有 install-runner）；
2. 补 `desktopProfiles` + `desktopPnpm` 两个宿主服务（T-426）；
3. 验：官方市场的脸画得出来 + 市场里点安装走我们流水线。

---

## 16:xx 查账：客户端下发其实早就通了，T-425 收窄、T-426 作废

老大 15:58 之后转的「继续推进完善 dsh 插件，让它可用」。先查账再动手，查完发现两把刀都登错了。

### 一、T-425：链路已经存在，5/5 装成功

CDP（9334）驱动一次真实 `sync`，先 `forget` 掉失败记忆：

```
loaded: [client-resume-button, dsh-550c-boot, dsh-agent-plugins-market,
         dsh-composer-ease, linxin666-dsh-client-ui-session-id]
failed: []   skipped: []   disposed: []
```

壳启动时只有 2 条，不是坏了，是 `extensions.json` 里另 3 条 `enabled: false`（用户自己关的）。
⇒ 原计划要新造的 `/api/client-plugins/boot` + `<script>` 引导器 + `__DSH_BOOT__` 注入，
和现有 `startClientPluginLoading` → `createClientPluginLoader` 是同一件事的两种写法。只留一套。
T-424 的图降为「诊断与面板数据源」。

### 二、T-426：目标包认错，作废

之前整把刀围绕 `dshmarket@1.73.23` 写。我们实际在跑的是 `dsh-agent-plugins-market@0.15.3`，全包 grep：

```
desktopPnpm|desktopProfiles|runPlugin  →  0 条命中
inject = ['skills', 'commands']        →  index.js:66
```

它只要 `skills` / `commands`，另外可选 `settings` 与 `webServer.register` —— 四样我们都已经供了。
给它造 `desktopProfiles` / `desktopPnpm` 等于给一个不存在的消费者建服务。本刀不写一行代码，原文留着供追溯。

### 三、本轮产出

- `T-425.md`：顶部加「〇、裁定」与「〇之二、收窄后还剩什么」，原方案段保留供追溯。
- `T-426.md`：顶部加「〇、作废裁定」+ 两个包的边界对比，原契约面查证保留。
- 探针（验完即删）：`.wishful-work/notes/probe-boot-graph.ts`、`probe-client-state.js`、`probe-client-sync.js`。

下一步不再是「造能力」，而是**用一次真实安装验目标②**：从市场装一个带 `dshClientEntry` 的插件，
不重启，看它的界面能不能出来。这才是老大 08:45 两句目标里尚未有实测的那一半。

---

## 09:0x T-423 落地：`loader` 服务有了，市场的 host 半醒了

判据 1/3/4/5/6 走单测（`test:extension-loader-entries`，8 条全过），判据 2 走了机器硬证 ——
日志被钉在 `Warn` 看不见，于是用**真实 dev 数据目录**在独立进程里跑一次 `ensureRuntime`：

```
status: "ready"   waitingFor: []   error: null
provided: [..., webServer, loader, commands, skills, fs]
注册路由 77 条：/api/agent-plugins/overview、/menu-row-faces、/user-panel/skills、/tab-layout……
```

同一条路径在加这一刀前停在 `waitingFor: ['loader']`。

实现上三个刻意选择：

1. **数据源不引第二个真相** —— 读 `install-runner` 落的那份 `extension.json`，不另建索引；
2. **每次调用重算** —— 它装完插件会重新 `for…of entries()`，快照会让它看不见新条目；
3. **`id` 不做 `.split` 假设** —— 上游 #1071 的 YAML `id: 1` 变数字，我们原样透传，让它自己 normalize。

顺带修了一个隐性坑：手写注释里 `extensions/*/extension.json` 的 `*/` 把块注释提前闭合，
esbuild 报 `Expected ";" but found "install"`。改成 `extensions/<id>/extension.json`。

下一步：T-424（扫 `dsh.client` 算图）。市场现在能注册 77 条服务路由，但**界面**还没有 ——
缺的是客户端那半：发现它的 UI 入口、排序、下发。

---

## 08:5x 方向再纠偏：不装 dsh 地基，拆四刀按形状自己补

老大 08:44「你的方向还是错的」+ 08:45「我需要的是我们能安装 dsh 插件市场，以及插件市场上去安装的
插件在我们软件中能运行。并不需要去实现完整的插件市场本身」—— 两句话把范围钉死了。

**上一轮的错**：我准备把 `cordis-plugin-loader` / `dsh-client-modules` / `dsh-host-webserver`
装进来。那不是「接契约」，是**换地基** —— `Loader extends EntryTree` 自带 dsh 的 profile 目录与持久化语义，
装进来等于把插件加载权交出去，我们自己的扩展目录、安装流水线、客户端宿主全部退成二线。

**重核 `dshmarket@1.73.23` 之后的真实契约面（grep 实测，不是推断）**：

| 服务 | 消费的成员 | 性质 |
|---|---|---|
| `loader` | **只有 `host.loader.entries()`** | 全文唯一命中，全部是 for…of 遍历。`commit` / `create` / `update` / `remove` / `internal` / `await` —— **一次都没调用** |
| `webServer` | 只有 `register()` | 我们已有 |
| `desktopProfiles` | `.current` + `.pluginActivation` | 第三方壳分支入口 |
| `desktopPnpm` | `.runPlugin(args,cwd,signal)` + `.list()` | 安装落地 |

**最重要的一个发现**：`dshmarket` 的 `apply` 里有三行注释写得很白 ——

> A third-party shell announces itself through `desktopProfiles` … **so this never takes a
> third-party shell's profile.**

并挂了官方文档 `dsh-plugin-desktop/docs/plugin-services.md#L190-L243`。
⇒ 这是上游**专门给非官方壳留的受支持路径**。我之前说「`desktopProfiles` 先不接，让它 fallback 到
web profile」是反的 —— 不接就掉进 CLI 分支去调我们不存在的 `dsh` 命令。

**另：`runPlugin` 的形状正好是 `install-runner` 的形状**（`{exitCode,timedOut,stdout,stderr,cancelled}`）。
⇒ 市场画脸，我们干活。不用为市场另写一套安装。

**拆四刀（老大 08:51「可以拆细一点，这样可以专注做」）**：

| 刀 | 单据 | 做完能验什么 |
|---|---|---|
| 8 | **T-423** `loader.entries()` 只读视图 | 市场的 host 半被叫醒 |
| 9 | **T-424** 扫 `dsh.client` → `WebBootGraph`（纯函数） | 图算得出来、排序对 |
| 10 | **T-425** `/api/client-plugins/*` + `__DSH_BOOT__` 接现有 `__ModuleLoader__` | 市场的界面出得来 |
| 11 | **T-426** `desktopProfiles` + `desktopPnpm` 接 `install-runner` | 市场点安装真的能装 |

**降级**：T-420/421/422（换源 / 安装来源 / 12k 承载）原是为自制市场页服务的，
现在降为 12~14 待重估。不删 —— 等 T-425 验完「界面是否真由 dshmarket 画出」再定（老大定的「只砍没有的」）。

**作废两条决策**：cordis peer 收敛、`webServer` 换官方实现 —— 不装包了，都不需要了。
上一轮那份 dry-run 实证已随单据重写移除（它证明的是「即使想装也很干净」，现在这个前提本身不成立了）。

**没做**：一行代码没改。这一轮只重写了四份单据 + plan 刀序。


老大 08:33 一句「本身我们就是想接 dsh 的宿主服务契约的」，把上一轮的错处点穿了。
拆 `dshmarket@1.73.23` 的 host 半（`lib/index.js`）第 4 行：

```js
ctx.inject(['webServer', 'loader'], (hostCtx) => { … })
```

而 `HOST_PROVIDED_SERVICES`（`extension-service-stubs.ts`）= `tools / sessionProjections /
systemPrompt / webServer / commands (+ skills)` —— **没有 `loader`**。cordis 的 `inject` 是两个服务
齐备才回调，所以市场插件就算装进来、node 半 import 也成功，它那句 `apply` 永远不会执行。

⇒ 「装进来了但不画」的根因不在市场页版式，在这里。前面把力气花在「让自制页展示 12k 条」上，
是把宿主契约当成了市场协议。

**反过来核：这些包能不能装？能，而且干净得意外。** 逐包 `npm view`：

| 包 | npm | `0.2.0-rc.1` | 运行时 deps |
|---|---|---|---|
| `cordis-plugin-loader` | **1.1.0** | —（独立版本线） | cosmokit / schemastery |
| `dsh-client-modules` | 0.0.1-rc.1 | ✅ 有 | **0** |
| `dsh-host-webserver` | 0.0.1-rc.1 | ✅ 有 | negotiator / compression |
| `dsh-cordis-client-runner` | 0.0.1-rc.3 | ✅ 有 | **0** |

`cordis-plugin-loader@1.1.0` 的 peer 就是 `@deepseek-ai/cordis ~4.1.0`，我们装的是 `^4.1.0` ——
**版本本来就对得上**。不需要 vendor 源码树。

**两个附带真相**：

1. `Loader extends EntryTree`，`ctx.loader` 是活的插件树（`entries()` / `await()` / `commit()`），
   不是桩；dsh 源码里 `ctx.provide('loader', …)` 只出现在测试替身。
2. `cordis-client-runner` 的 node 半边 `src/index.ts` **全文只有一句空 `apply()`** ——
   真本事在 `exports["./client"]`，靠 `package.json` 的 `dsh.client` 声明被 `dsh-client-modules`
   扫到。我们手写的 `__ModuleLoader__` 只对了一半（消费端对、发现/排序/下发缺）。

**登记 T-423**：三件套换官方包 + 3 条待决策（cordis peer 收敛 / 弱 HTTP 兼容层 / 自制市场页去留）。
`plan.md` 同步：新增 §2.6，刀序 **T-423 插到 8**，原 8/9/10 顺延 9/10/11，§三 主线重写，§五 补决策 7/8/9。

**决策 7（cordis peer 收敛）已当场裁定 —— 不靠猜，临时目录真跑了两遍 dry-run**：

```
npm error ERESOLVE ... peer cordis@"~4.1.0" from cordis-plugin-loader@1.1.0
                       peer cordis@"~4.0.4" from dsh-client-modules@0.2.0-rc.1
```

冲突是真的，但不是真不兼容：dsh 源码里 `packages/client/modules` 与 `vendor/loader` 的 peer
**两边都写 `workspace:~`**（同一份 workspace cordis），差异纯粹是**发版时序造成的声明漂移**。
两个区间（`~4.0.4` / `~4.1.0`）无交集，所以没有「降一档两头都满足」的解。

加 `--legacy-peer-deps` 重跑 → **23 个包全部解开**，`cordis 4.1.0` 只装一份，仅 cosmokit 双份。
⇒ 落地：`.npmrc` 写 `legacy-peer-deps=true`，四个包钉死精确版本，不用 `^`。

**没做**：没装任何包、没改任何代码 —— 这一轮只把账坐实。T-423 实施（动 `package.json` + lock）
是下一刀，已经不再被任何待决策卡住（剩决策 2/3 不阻塞装包）。

---

## 08:5x 市场源纠偏：账先摊开，再登记 T-420/T-421/T-422

老大一句「dsh插件市场是不是找错了呀」，核完是**真找错了**，而且错得比路径写歪严重得多。

**两个站不是一回事**（2026-11-20 08:2x 实测）：

| | 我们接的 | 官方 |
|---|---|---|
| URL | `dsh-market.com/manifest/plugins.json` | `awesome-dsh-plugin.com/plugins.json` |
| 体量 | 143 条 / 127 KB | **12,191 条 / 17.2 MB** |
| 身份 | 「DSH 创意工坊」= 皮肤·宠物·预设，仓库 `zhu1090093659/dsh-web` | `dsh-market/dsh-market`（npm `dshmarket` 1.73.22 / `dshmarket.com`）＋注册表 `awesome-dsh-plugin` |

官方 README 写得很绝：「**This repo is the market app, not the catalog.**」——
market 本体是个 dsh 插件 app，目录永远从注册表实时拉。我们既没装那个 app，接的也不是那个目录。
差一个 `s`（`dsh-market.com` ≠ `dshmarket.com`），但两个主机是两套内容，不是拼写事故。

**顺带把底子核了一遍，免得再把已有的当缺口**（老大提醒的「cordis 运行时已经引入、座位名也抄了」是对的）：
Cordis 运行时（`extension-js-runtime` + `extension-cordis-loader` 三级回落 + `extension-service-stubs`）、
客户端 `__ModuleLoader__`（`dsh-module-loader` queue/live + require 白名单）、座位与 props 投影
（`dsh-client-runtime|services|bundle|projections`）、安装流水线（`install-runner` + `install-spec`）、
宿主服务面（`dsh-host-api` 9 条 + `dsh-host-routes` 两类路由）—— **全都在，一条都不用重做**。

**真正要改的是三处契约**，已登记：

- **T-420** 目录换源 + 条目模型重映射（官方无 `id`/`repo`，身份是 `owner/name` + `page`；
  多出 `install` / `capabilities` / `capabilityRedLines` / `icon` / `screenshots` / `stars`）；
  17.2 MB 落缓存不内置；`DEFAULT_SOURCE_ID` 从 `dsh-market` 改名，避免和市场本体同名。
- **T-421** 安装来源改吃条目自带的 `install` 串（`dsh plugin --profile web add <spec>`）。
  实测三形态：`github:` 4,682 / npm 6,675 / tarball 834。**我们的 `parseInstallSpec` 三种都认**
  （`github:o/r`、npm 名、`.tgz` URL 都在），缺的只有「剥 CLI 前缀」和「卡片把 install 交给流水线」两跳。
- **T-422** 12k 规模承载 + 能力芯片（10 词表）+ 1,221 条的安全红线如实展示 + 图标/热度。

**没做**：没有动任何市场代码，没有删旧源（143 条）与自制市场页 —— 去留是 plan §五 待决策 5/6，等老大定。

**账上同步**：`plan.md` 新增 §2.5「市场源错账」（含已具备清单），§四 刀序插 8/9/10，§五 待决策补两条。

---

## 18:49 刀 2·1 `suite` 路由：点开套件卡能看见详情了

11 条里先做 `suite` —— 它是唯一「点任何一张卡就会打」的一条，不答就等于市场只能看卡片、不能点。

**数据从哪来**：与 `overview` 同一份（`fetchDshMarket()` 的目录 + `extension/list` 的已装清单）。
顺带把「已装映射」抽成 `installedMapOf(deps)`，两条路由共用，避免出现「卡片写着已装、详情写着没装」
这种自相矛盾（回归测试里专门钉了这一条）。

**内容块一律空，这是刻意的**：`skills / commands / agents / mcpServers / mcpErrors / errors` 给空数组，
`hooks` 给 `{count:0, entries:[]}`、`lsp` 给 `{servers:[], raw:[]}`。因为**我们没扫过套件内容**，
编一条不存在的技能比空着坏得多（面板会把它当真）。空集合会让面板整段省掉，语义是「还没扫」。
形状不能图省事给 `null`：面板对这些字段直接 `.length` / `.map`，`null` 是当场崩。

**三种失败分开说**（不是一句 failed 糊过去）：缺 `suiteId` → 400、目录里没有 → 404、
目录拉不到 → 502 带原因。刀 1 那条约束（只读路由非 2xx 时客户端不读 `body.error`）在
404/502 上仍成立，所以状态码本身就是话术，body 只给日志和手工排查用。

**验证**（`npm run test:dsh-host-api`，新开的回归套件，`npm test` 会自动带上）：5/5 通过 ——

1. 身份字段与目录一致；2. 装没装看清单（装了 `true/true`，没装 `false/false`）；
3. 六个集合字段是数组且为空、`hooks/lsp/mcpOverrides` 形状对；4. 400/404/502 三档；
5. overview 与 suite 的 `installed` 必须一致。

**反向验证 1 次**：把 `mcpErrors: []` 改成 `null` → 判据 3 立刻红（`mcpErrors 必须是数组`），
恢复后 5/5。说明这条测试真盯着「面板会不会崩」，不是抄形状抄出来的。

**真机验证（dev 壳 + CDP，2026-11-19 19:1x）**：点「插件」→「市场」（143 条）→ 点第一张卡
（BloomTutor）→ 详情弹窗打开（`dialogs: 2`）、`failed: false`，头行读到
`BloomTutor 学习导师 未安装 套件 概览 来源套件 dsh-market 布局 npm …`。

**这一验顺手抓到一处我将要交出去的缺陷**：头行原本是 `vundefined`。客户端判据是
`detail.version === null ? null : Tag('v' + detail.version)` —— **只有 `null` 不渲染**，
缺字段（`undefined`）会真画出来。目录里没有版本号，所以 `version: null`；顺着把 `root: ''`
也补了（同一个 hero 行读它，缺字段同样会画 `undefined`）。补了判据后重跑真机：`hasUndefined: false`。
这条就是「只读路由不能靠 body.error 说话」之外的第二课：**形状要用「面板怎么判」来定，不是用「我有什么」**。

剩 10 条按刀 1 那张表继续（`mcp-status` / `model-catalog` / `user-panel` / `menu-row-faces` 有真数据先做；
`suite/document` / `translations/clear` / `server-config` / `lsp-status` 没数据，按刀 1 结论只能 failed，
要单独裁定是「显示 failed」还是「干脆不给面板入口」—— 这一条记在 §五 待决策里，不自己拍）。

---

## 18:5x 刀 1 实测清点：41 条里只有 16 条真会被打，缺的 11 条全是 GET

起 dev 壳（`npm run dev:full`，2.0.3，CDP 9334）跑通了，然后**不去猜文档的数字，直接数插件客户端**：

```
node .wishful-work/notes/count-market-routes.mjs \
  ~/.wishful-work-dev/extensions/dsh-agent-plugins-market/node_modules/dsh-agent-plugins-market/client/client.js
```

`MARKET_ROUTES` 定义了 41 条（与 T-392 文档一致），但**当前这个版本真正引用到的只有 16 条**。
剩下 25 条（`sources/*`、`lsp-servers/*`、`mcp-servers/*`、`set-surface`、`surface-toggles` …）
写了定义没被调 —— 它们对应的是我们截图上根本走不到的界面。先把它们排到后面，不先写 25 个空壳。

已答 9 个 handler（`dsh-host-api.ts`）：`overview` / `tab-layout` / `progress` /
`tab-layout/set` / `tab-layout/order` / `install` / `uninstall` / `set-enabled` /
`extension-presets`（404 带 `code`）。

**真正缺且会被打的 11 条**：

| 路由 | 何时被打 | 我们有没有真数据 |
|---|---|---|
| `suite` | 点开任意一张套件卡 | 有（同一份 overview 数据） |
| `suite/document` | 详情里展开文档 | **没有**（我们只有目录索引，没存源文件） |
| `suite/document/translation` | 翻译按钮 | **没有** |
| `mcp-status` | 设置页 MCP 页签 | 有（`mcp/status`） |
| `mcp-backend` | MCP 页签的「后端」段 | 部分 |
| `model-catalog` | 模型页签 | 有（provider store） |
| `server-config` | 新建服务时的默认值 | **没有**（我们没有 server） |
| `user-panel` | 技能 / 专家 / 指令面板 | 有（skills / personas / commands） |
| `menu-row-faces` | 菜单行文案 | 空对象（我们没插件菜单行） |
| `lsp-status` | LSP 页签 | **没有 LSP** |
| `translations/clear` | 清翻译缓存 | **没有** |

一个重要发现（决定写法）：**GET 路由回非 2xx 时，客户端只抛 `RequestFailedError(label, status)`，
`body.error` 根本不读**（`getJson`，`client.js:1603-1611`）。所以「如实 501 + 人话原因」
写在 body 里 = 白写，面板只会显示 `MCP status failed`。**要么给真数据，要么就是一句 failed。**
（POST 走 `postOkJson` 会读 `payload.error`，写入路由的如实失败仍算数。）

这条把「如实降级」的写法分成两半：写入路由可以 501 + 人话；只读路由只能二选一 —— 真数据，或者 failed。
这直接决定了刀 2 不能拿「如实 unsupported」凑数。


老大 18:33：「开新迭代，把之前的欠账登记移过来，继续推进 dsh 插件市场」。

分支 `dev/t3-iter-9` 从 main `3cc661d` 切出（= t3-iter-8 收尾、tag `work-dsh-plugins-20261119`）。

接手账写在 [`plan.md`](./plan.md) §二，分四类，单据一律留在 t3-iter-8 目录（搬走会断引用）：

- **主线（要写代码）** 8 条：T-392 期 3、T-391 余量、T-407 刀 3、T-390 刀 0/3/5、T-394、T-393、T-398、T-413。
- **验收债（只差真机）** 28 条，按「装包与启动 / 进程与 sidecar / 插件体系 / 编辑与终端 / 面板」分五批。
- **功能缺陷** 3 条：T-411（终端上下键丢焦点）、T-410（截图拿旧帧 + 进程全灭）、T-417 判据 2/5/6。
- **工程账** 1 条：根目录 `pnpm-lock.yaml` / `pnpm-workspace.yaml` 去留，进 §五 待决策。

刀序把「喂饱市场插件的界面」放在最前：T-392 期 3 不落，市场的 mcp / 模型页永远空；T-390 门面不补，
装进来的 ui 插件只画不干活；T-407 刀 3 不落，插件自己的 `fetch('/xxx')` 还是落到 index.html。
三件是同一层（宿主对插件的承诺），一起做才不互相返工 —— 这是本轮的方法论判断，先写在这儿，
后面哪一刀想插队都得先说服这条。

刀 1 先实测清点（起 dev 看市场插件现在报哪几条缺数据、哪些路由 404），不许照文档猜缺口 ——
T-391/T-392 的账面数字与真机对不上过。

## 2026-11-20 18:3x · T-450：正式包开机 5 分钟内启动必闪退

老大 18:20：「现在启动就页面渲染报错」「刚刚启动我们软件一直都崩溃闪退，这是正式包的闪退」。

**不是渲染问题，也不关历史会话。** `~/.wishful-work/crash/` 三份现场同一句 panic：
`overflow when subtracting duration from instant`（`std/time.rs:445`）。唯一的源头是
`memory/monitor.rs:115` 的 `Instant::now() - LOG_INTERVAL` —— Windows 的 `Instant` 以**系统启动时刻**
为基准，开机不足 5 分钟时那一刻就下溢；`[profile.release] panic = "abort"` 把 panic 变成整进程被杀，
于是表现为闪退。本机 `LastBoot=18:12:30`，三次崩在 18:16:22 / 18:16:45 / 18:17:09（4m00s / 4m23s / 4m47s），
第四次 18:17:24 启动（5m02s）活了 —— 逐秒对上。

修法：`last_log` 改 `Option<Instant>`，初值 `None` 即「已到期」，首轮照常落盘；减法彻底不存在。
新增单测 `never_logged_counts_as_due`。`test:rust` 568 passed，`ci:checks` **114/114**。

**遗留**：代码修好不等于用户手上不崩 —— `D:\tools\WishfulWork` 与 `release/` 里都是 11-17 的旧包，
必须重新 `npm run build:tauri:bundle` 才生效。这一步没做，等老大发话。

## 2026-11-20 18:4x · T-451：dev 启动后输入区被 ErrorBoundary 吃掉

闪退是另一个问题（T-450）。这一条才是老大说的「启动就页面渲染报错」：dev 日志里最后一次启动
（07:57 UTC / 15:57 本地）**只有两句错误，且四次启动逐次复现**：

1. `ctx.sessions.scope is not a function` —— **渲染期**。`dsh-composer-plus` 构造座位 props 时直接
   `ctx.sessions.scope(sessionId)` 且没 try/catch，冒到 `SlotOutletImpl`，被 ErrorBoundary 吃掉
   整块 `InputArea`。我们的 `sessions` 服务只有 `list`，如实缺了会话级 `scope()`。
2. `fiber.dispose is not a function` —— **加载期**。cordis 的 `ctx.inject()` 返回 **Fiber**（撤的是异步
   `fiber.dispose()`），我们返回了裸 disposer 函数。插件 setup 里一调就抛，整个插件包加载失败
   （`[Extensions] client plugin loading failed`）。

修法都不许伪造能力：

- `sessions.scope(id)` 给最小面 `{ sessionId, get: () => undefined }`。**形状必须有**（缺了就是上面的崩），
  但我们**没有** `conversation` 服务，所以 `get` 恒 `undefined`，插件走它自己的
  `conversation === undefined → 不画队列提示` 空分支。否决「`get` 返回全局服务表」：那是绕过 guard
  按 `inject` 声明放行的第二入口，等于给每个插件开后门。
- `ctx.inject()` 返回 `Object.assign(dispose, { dispose: () => { dispose(); return Promise.resolve() } })`：
  可调用（我们的记账和旧调用方收 `() => void`）＋ 有 `.dispose()`（cordis 契约、异步）。

单测：`test:dsh-sessions` **5/5**、`test:dsh-client-services` **30/30**，`npm run typecheck` 三段全绿，
`ci:checks` **114/114**。

**真机（18:48 重启 dev）**：两句都不再出现，渲染侧零 ERROR，输入区正常 —— 老大报的「渲染报错」到此为止。
插件能加载之后露出下一层：`dsh-composer-plus` 被「`uiConversation` 返回了一个 Cordis Context」判未激活
（`guard.ts` 的 Context 嗅探撞上 `dsh-ui-conversation.ts` 里「任意成员都返回函数」的 Proxy）。属新账，未修。

`conversation` 服务本身仍然缺（会话级能力的第三层），不在这一刀里。
