# t3-iter-10 总账

> 快照：**2026-11-24 11:5x**｜分支 `dev/t3-iter-10`｜HEAD `e29a6a4`｜产品版本 2.0.4
> 用途：**一页看清「做了什么 / 没做什么 / 该不该做」**。每个数字后面都跟着产生它的命令，
> 不写「大概」「可能」。做完一条改一行，别另开新表。
>
> **判级规则**（只有四条）：
>
> | 级 | 含义 | 判据 |
> |---|---|---|
> | **P0** | 不做就是残品 | 已启用的插件功能整块缺失，用户点得到却用不了 |
> | **P1** | 不做会持续误导 | 不崩，但「看起来有、其实不响」，用户以为坏了 |
> | **P2** | 该做，可排期 | 缺的是嵌入点/入口，缺了只少一块 UI，不影响存活 |
> | **豁免** | 明确不做 | 口径已定（见 §六），或没有插件在用 |
>
> 一条需求能不能算「必须做」，只问一件事：**用户装了这个插件，他能不能感觉到缺**。
> 感觉不到的一律降级 —— 这就是上一轮「122 个服务缺口」把我拖进瞎撞的原因。

## 一、三句话结论

1. **P0/P1 的代码真账已清零**：T-475（补丁行**宿主**半，路由 9→52）、T-484（补丁行**浏览器**半，
   设置页签 5→6）、T-485（壁纸插槽，壁纸铺满全窗口）都在 2026-11-24 落地；剩 **T-479**
   （行级启停，P2，无消费方）；其余单据的代码都已落地，卡在「没人按过」；
2. **兼容面真正影响用户的缺口只有 3 个数**：补丁行 17 条（壁纸引擎半个插件）、座位 7 个、
   服务 6 个 —— 不是 122 个；
3. **验收不是 31 条都要你按**，只有 **4 条**能决定本迭代能不能收尾，其余可整批延后（§五）。

## 二、需求单总账（T-452 ～ T-482，31 条）

> 状态取自各单 `> 状态：` 行（2026-11-24 08:5x 实测值）。「自动化」= 单测 / 类型检查 / 门禁；
> 「人眼」= 只有真人能证明的判据。「缺什么」只写**还没销的**那一半。

### 2.1 已验收 / 已实施，账干净（6 条）

| 单 | 一句话 | 自动化 | 人眼 | 缺什么 |
|---|---|---|---|---|
| T-452 | 正式包市场目录 `carried no data` | ✅ | ✅ 老大已确认 | 无 |
| T-460 | 卸载不清投影 ⇒ 悬空 junction | ✅ | ✅ 受控实验双判据 | 无 |
| T-469 | 上游基线落地 `4b399c39a6` | ✅ 探针 4 个 | — | 无 |
| T-472 | 插件图片/视频全破图 | ✅ 10/10 | ✅ dev 25/25 封面有像素 | 正式包复核（出包时自然验） |
| T-470 | `--dsw-*` token 70 → 92 | ✅ 探针 missing 0 | — | 无 |
| T-476 | 出口 404/405 缺 CORS | ✅ 12/12 | ✅ 本轮实测 404/405 + CORS 头 | 无 |

### 2.2 代码已落地，卡「没人按过」（14 条）

| 单 | 一句话 | 自动化 | 卡在哪 | 验收成本 |
|---|---|---|---|---|
| T-453 | `uiConversation` 桩被误判成 Context | ✅ | agent 已实测无命中，**等你一句「算过」** | 0（一句话） |
| T-454 | 全局任务单一事实源（四刀） | ✅ | 需真机看 4 个视图 | 低 |
| T-456 | 插件崩溃糊满屏 | ✅ 522 → 0 条 | 需真机复现一次崩溃场景 | 中 |
| T-457 | 未启用插件照样占座 | ✅ | 需看侧栏只出「装+启用」的 | 低 |
| T-458 | 市场弹窗透明 | ⚠️ 无法复现 | **只有正式包能验**（dev 不复现） | 低（出包后） |
| T-459 | 插件更新通道（三刀） | ✅ +30 单测 | 需点一次「更新」 | 低 |
| T-461 | 市场点停止停不掉 | ✅ | 需点一次「停止」看真停 | 低 |
| T-462 | 市场「已安装」页空着 | ✅ | 需看列表出得来 | 低 |
| T-463 | `configForms` 服务 | ✅ 7/7 | 只剩「面板上看得到语言行」 | 0（无所谓） |
| T-464 | 侧栏两扇门 | ✅ | dev 实测只剩 1 条，**等你确认** | 0（一句话） |
| T-465 | 菜单透明 + 卸载没反应 | ✅ +4 单测 | 需点一次「卸载」 | 低 |
| T-466 | 工作台「未授权」 | ✅ +4 单测 | 需开一次工作台 | 低 |
| T-467 | 市场排第一 | ✅ +5 单测 | 看侧栏顺序 | 0（看一眼） |
| T-468 | 插件读不到模型列表 | ✅ +6 单测 | dev 真机已过，**等你签字** | 0（一句话） |

### 2.3 真没做（P2 一条 + 降级若干）

| 单 | 一句话 | 现状 | 判定 |
|---|---|---|---|
| **T-475** | `cordis.patch.yml` 补丁行从不装载 | ✅ **刀 1+2 已实施**（2026-11-24，路由 9→52） | **P0，已完成** → §四 M1 |
| **T-477** | 宿主不发 `command/executed` 事件，市场订了永远不响 | ❌ **不做（2026-11-24 取证改判）**：`commands.register` 是空壳（T-413 §五），无事实源 | **可忽略** —— 代价：市场「聊天里 `/find-plugin`」不可用，其余功能不受影响 |
| **T-478** | 壁纸引擎右侧栏 tab 出不来：缺 3 服务 + 1 座位 | 🔧 **两刀已实施**（2026-11-24，dev 实测 tab 出现且有内容，快捷键可开可关） | **P1，已完成** → §四 M5 |
| **T-479** | 行级启停（T-475 刀 3 拆出） | 📋 已登记 | **P2**，当前无消费方 |
| T-473 | 插件用 `/` 开头绝对路径引资源时 `<base>` 盖不住 | ✅ **已按丙落地（2026-11-24，文档口径）** | **可忽略**（当前 0 个插件这么写；口径已写进 `dsh-plugin-api.md` §八 第 8 条） |
| **T-484** | 补丁行的**浏览器半**从不装载：「壁纸库」整页消失，上传/URL/Bing 全摸不到 | ✅ **已实施**（2026-11-24）：六个子包进模块注册表，设置页签 5→6，四节+两个入口回来 | **P0，已完成** → §四 M6 |
| **T-485** | 壁纸「只在插件里看得见」：宿主不给插槽，实色底把 `z-index:-2` 的壁纸层整片盖死 | ✅ **已实施**（2026-11-24）：壁纸在场时让出实色底（中栏 76% / 侧栏 52% / 卡片 68%），dev 实测铺满全窗口 | **P1，已完成** → §四 M7 |
| **T-481** | agent 自己写插件装给自己（市场装不了本地目录、agent 侧无安装工具） | 🔧 **刀 1+2 已实施**（`bf1a323`）：`ExtensionInstall` + 装→启用→重载一条龙；dev 真机装通 | **P1**，判据 1「agent 全自动」**只能在新包里验**（正式包 2.0.4 无此工具） |
| **T-482** | 从本地目录装插件必然失败（npm 建链接，收尾只认实体目录） | ✅ **已实施**（`c3778a9`） | **P1**，dev 实测装/卸全通；正式包待出包复核 |
| **T-487** | dsh 运行时代际由「谁先装载」决定：`prepareDshHostFor` 只喂单个扩展的 peer，正式包停在 `0.2.1-rc.5`、dev 是 `0.2.2-rc.5` | ✅ **已实施**（2026-11-25）：代际输入改成全机扩展合集 + 失败可重试，`tests/dsh-platform` 4 条 | **P1，已完成**，正式包要新包才自愈 |
| T-471 刃 2 | 28 个上游座位未实现 | 刃 1 已实施（自造名标出） | **降级**（真实数 7，见 §三 3.2） |

### 2.4 观察项（2 条，不是待办）

| 单 | 一句话 | 为什么不算待办 |
|---|---|---|
| T-455 | `DbCronTools.List` 偶发 `ObjectDisposed_Generic` | 纯 `SELECT`，进程不崩，诊断点已落地，等它自己再出现 |
| T-457 附带 | `extension assets skipped` 两条 warn | 两套 schema 各守各的，功能无损，纯噪音 |
| **T-486** | 市场「使用」按钮对非主题插件也出现，点了必报 `not an installed theme` | **上游缺陷，我们不接管**：按钮按「插件此刻活没活」显示，接口 `use-skin` 只认 catalog 的 `theme` 分类；实测已装 6 个里 theme 命中 **0** ⇒ 必 400。启用请用卡上开关。取证见 T-486 §二 |

## 三、兼容面：我们 vs 上游（四张表，都有分母）

> 我们是「自定义 dsh 客户端」，所以账必须分「上游有多少 / 我们有多少 / **已装插件真要多少**」。
> 第三列才是决定 P 级的那一列 —— 前两列的差是产品面取舍，不是 bug。

### 3.1 服务面

| 口径 | 数 | 来源 |
|---|---:|---|
| 上游服务名 | **130** | `node .wishful-work/notes/probe-service-parity.mjs` |
| 我们 provide | **23**（host 15 + client 8） | `probe-provided-services.mjs` + `dsh-client-runtime.ts:257` |
| 缺口 | 107 | 上面两列相减 |
| **已装 8 个插件实际要而缺** | **10 个名字 / 6 个插件** | `probe-plugin-demands.mjs` |

缺的 10 个，按「插件是否启用」分：

| 服务 | 要它的插件 | 启用中? | 后果 |
|---|---|---|---|
| `agents` | dshmarket | ✅ **是** | 市场的「代理」页签静默不出 |
| `codeRuntime` | dsh-todo、dsh-fs | ✅ 是 / ❌ 否 | 待办插件的代码块渲染缺能力 |
| `approval` | dsh-todo、dsh-fs | ✅ 是 / ❌ 否 | 同上（审批闸） |
| `sidebarRight` | wallpaper-engine、composer-plus | ✅ 是 / ❌ 否 | 壁纸引擎右侧栏做不出来 |
| `sidebarRightTabs` | wallpaper-engine | ✅ **是** | 同上 |
| `shortcuts` | wallpaper-engine | ✅ **是** | 壁纸引擎注册快捷键失效 |
| `conversation` | composer-plus | ❌ 否 | 用户已停用，**不管** |
| `uiWorkspace` | composer-plus | ❌ 否 | 同上 |
| `commandUi` | composer-ease | ❌ 否 | 同上 |
| `sandboxPolicy` | dsh-fs | ❌ 否 | 同上 |

⇒ **只有 6 个落在启用中的插件上**（`agents` / `codeRuntime` / `approval` / `sidebarRight` /
`sidebarRightTabs` / `shortcuts`），其中 3 个属于壁纸引擎、1 个属市场、2 个属待办。

### 3.2 座位面（**上一轮我给你的 32 是错的**）

| 口径 | 数 |
|---|---:|
| 上游 slot-catalog key | 131 |
| 我们实现 | 10 |
| ~~旧探针报「插件要而缺」~~ | ~~32~~ ❌ **弃用** |
| **运行时亲口报「要而缺」** | **7** |

**为什么 32 是错的**：`probe-slot-demand.mjs` 用 `text.includes(slot)` 做匹配，`root` 这种 key
命中 `data-dsh-market-root`、`rootRef`、CSS 类名，`plugins.tab` 命中市场服务端代码里的字符串。
八个插件全被算成「要 root」。**这是探针缺陷，不是插件需求。** 已改成以运行时日志为唯一来源。

真账（`logs/2026-11-24.log` 里 `[dsh-slots] 座位未实现` 逐条）：

| 座位 | 要它的插件 | 启用中 | 缺了什么 |
|---|---|---|---|
| `plugins.tab` | dshmarket | ✅ | 插件设置页里的市场页签 |
| `settings.plugins.tab` | dshmarket | ✅ | 同上（设置页视角） |
| `plugins.add.actions` | dshmarket | ✅ | 「添加插件」按钮区的动作 |
| `plugins.detail.section` | dshmarket | ✅ | 插件详情页的一个区块 |
| `settings.section.icon` | dshmarket | ✅ | 设置分区图标（无害，纯装饰） |
| `conversation.chat.commandview` | dshmarket | ✅ | 会话里的命令视图 |
| `sidebar.right.pane.tab` | wallpaper-engine | ✅ | **壁纸引擎的右侧栏入口** |

⇒ 7 个里 6 个是「市场想嵌进设置/插件页的那几块」，1 个是壁纸引擎右侧栏。
**都不影响插件存活**（市场现在走自己的全页），所以最高 P2，不是 P0。

### 3.3 补丁行（T-475 的分母）

| 口径 | 数 | 来源 |
|---|---:|---|
| 已装插件的 `cordis.patch.yml` 补丁行 | **23 条** | `node .wishful-work/notes/probe-patch-rows.mjs` |
| 其中 `dsh-plugin-wallpaper-engine` | **17 条**（9 个 patch 文件 / 8 个子包） | 同上 |
| 我们装载的 | **0 条** | `src` 下搜 `cordis.patch` 零命中 |

⇒ 壁纸引擎 1.4.3 的 8 个子包（`about-notice` / `fonts` / `fx` / `glass` / `mascot-avatar` /
`media-bridge` / `parallax` / `pet-link`）**一行都没装载**。它的主包只注册了 9 条路由
（`/client-diag`、`/diag`、`/settings` 等），`/inventory`、`/media`、`/props` 全无 —— 这就是
「壁纸库空着」「主题判不中」的同一个根。

### 3.4 token 面（已达标，别再翻）

| 口径 | 数 |
|---|---:|
| 上游 `--dsw-*` | 237 |
| 我们 | 92（T-470 补了 22 个「插件实际引用」的） |
| **已装插件引用而缺** | **0**（探针 `missing: 0`） |

## 四、必须做（我按这个顺序推，理由写死）

> 「顺序我自己做主」—— 下面就是我的决定。判据见开头四条。

### M1 · T-475 补丁行装载（P0）—— ✅ 已完成（2026-11-24）

- **为什么 P0**：唯一一处「装了插件只活一半」的结构性缺陷，影响面 17 条行 / 1 个启用中插件，
  且任何多子包插件都踩同一个坑（这是 dsh 插件的标准形态：主包 + N 行子包）。
- **怎么切三刀**：与最初设想不同，实际切两刀 —— ①读 `cordis.patch.yml`（按 `entry` 推包根）
  并解析成行表；②逐行 `ctx.plugin` + 失败隔离。刀 3（行级启停）拆成 T-479（无消费方，P2）。
  更没有原计划里的「把行并进 loader 配置」：实测后决定 `entries()` 继续只反映扩展清单，
  否则市场「已安装」列表会凭空多出 9 条壁纸引擎子行 —— 就是老大骂过的「未启用的插件占插槽」。
- **验收（已实测）**：`/wallpaper-engine/inventory` 404 → **200**，带
  `components: {about-notice, mascot-avatar, media-bridge}` 全 `started`；
  路由 **9 → 52** 条；设置面板多出「扩展」页签且无「宿主不可达」。
- **本机 caveat**：`total: 0` 是因为**本机没装 WE 本体**（`installDir: null`，Steam 注册表键不存在，
  五个盘符无 `steamapps/common/wallpaper_engine`）—— 事实陈述，不是缺陷。

### M2 · `command/executed` 事件（❌ 2026-11-24 取证改判：不做）

- **原判**：日志 6 次 WARN 说「dshmarket 订了 command/executed，宿主目前不发」→ 当 P1 去发它。
- **取证后推翻**：`src/host/extensions/extension-service-stubs.ts:221` 给插件的 `commands` 服务是**空壳**——
  `register: () => () => undefined`（T-413 §五：本仓没有命令面板，真做注册表是不做的事）。
  命令**从不执行**，就没有 `(sessionId, name, result)` 这个事实可发 —— 原计划等于让宿主编码。
- **结论**：名单保持 `['theme/change']`，**零代码改动**；warn 保留（它是诚实的）。
  代价：市场「聊天里的 `/find-plugin`」不可用（README 自己也写「DSH 0.2.0+」），找插件走市场搜索框。
  真要做 = 另开「插件命令通道」单（注册表 + `/` 菜单 + 执行 + commandview 座位），已记入 `backlog.md` §五。
- **验收**：本单文档有取证表 + 代价说明 + 取代方案；`ledger.md` / `plan.md` / `backlog.md` 三处同步。

### M3 · 探针口径修正（P0 的账目基础，工作量小）

- **为什么要做**：`probe-slot-demand.mjs` 的子串匹配让我上一轮报出 32 个假缺口，
  这就是你说的「瞎猫撞死耗子」。不修它，下一轮还会再撞一次。
- **怎么改**：座位需求只认运行时日志（`[dsh-slots] 座位未实现`）与真实注册调用的解析，
  不许再用 `includes`；同时给 `probe-plugin-demands.mjs` 的 provide 名单接两侧并集
  （我这次已经手工补上，得固化成脚本读源码，不靠人手同步）。
- **验收**：探针输出 = 日志实测值（座位 7）。
- **实施（2026-11-24）**：两个探针从 `.wishful-work/notes/`（不入 git、随时会丢）搬进
  `scripts/probes/`，口径按上面三条收紧：
  | 脚本 | 口径 |
  |---|---|
  | `slot-demand.mjs` | ① 只认 `slots.register({name:'X'})` / `slots.inject('X')` 的**精确字面量**（子串匹配彻底去掉）；② 已实现名单解析 `registry.ts` 的 `dsh:` 字段（`upstream:false` 的自造名不算），不手抄；③ **只算显式 `enabled:true` 的插件** —— 旧版把停用的 composer-plus 也算进去，所以永远对不上账；④ `--log` 与运行时日志对账：「只在日志」= 解析漏了 → exit 1，「只在静态」= 注册点在缺服务的条件分支里没跑到 → 只提示 |
  | `service-demands.mjs` | provide 名单四个来源全读源码（`HOST_PROVIDED_SERVICES` / 各处 `.provide('X')` / vendor 三件套 / `sharedDshServices()` 顶层键，含 `...(cond ? {} : { sessions })` 简写），不再手抄 |
- **对账结果（2026-11-24 10:3x dev 那次启动）**：日志实测未实现座位 **6 个**（`settings.section.icon` /
  `conversation.chat.commandview` / `settings.plugins.tab` / `plugins.tab` / `plugins.add.actions` /
  `plugins.detail.section`，全来自 dshmarket），静态解析 7 个，多出的 `settings.plugin.item` 包在
  `ctx.inject(['settingsScope'])` 里（我们没这个服务，回调没跑）—— 属服务面的账，已提示。
  **`sidebar.right.pane.tab` 不再出现**，T-478 判据 1 达成。
- **服务面分母（同一脚本给出）**：已启用 4 个插件里缺 3 个 —— `agents`（dshmarket）、
  `codeRuntime` + `approval`（dsh-todo）。与 M4 列的 3 个服务完全吻合，M4 的账这次有分母了。

### M4 · 座位 7 个 + 服务 6 个（P2，排期）→ **已落成单据 [T-480](requirements/T-480.md)**（剩刀 1）

M3 的探针跑出可信分母后，这一节改写成单（2026-11-24）：日志实测 6 个座位（不是 7 —— 第 7 个
`sidebar.right.pane.tab` 已由 T-478 落地），6 个里 `conversation.chat.commandview` 随 T-477 出局，
剩 **5 个座位 + 3 个服务**，全部写进 T-480，含「插件页取向须先由老大定（T-464 刀 0）」这条前置。

- **座位**：`plugins.tab` / `settings.plugins.tab` / `plugins.add.actions` /
  `plugins.detail.section` / `settings.section.icon` / `conversation.chat.commandview` /
  `sidebar.right.pane.tab`。**先做 `plugins.*` 那 4 个**——它们和市场「两扇门」（T-464）
  是同一件事的另一半：市场想嵌进插件页，我们没给位置，它只能另开全页。
- **服务**：`agents`（市场）、`codeRuntime` + `approval`（待办）。壁纸引擎那三个
  （`sidebarRight` / `sidebarRightTabs` / `shortcuts`）+ `sidebar.right.pane.tab` 座位
  **已由 T-478 落地**（客户端侧整条链路），不在本节范围。
- **`settings.section.icon` 放最后**：纯装饰，缺了只少一个图标。
- **3 个服务已按「不做」关闭**（2026-11-25 落地 T-480 §8.2 → `backlog.md` §五）：`agents` 要「可派活的 agent 注册表」
  而我们是单 agent 运行时；`codeRuntime` 要的「插件可调代码运行时」我们没有（shell 是给 agent 的工具）；
  `approval` 是我们的工具审批面，不是 dsh 那个服务契约。三条都不造空壳。
  ⇒ **T-480 只剩刀 1（5 个座位）**，且它卡在 T-481 判据 1（需一次出新包后的 agent 会话才能定形状）。

### M4.5 · 插件页取向已定，但前置欠一刀 → **[T-481](requirements/T-481.md)**（P1）

老大 11-24 10:44 定：**插件页直接走市场全页**；前置是「agent 能自己写插件、装给自己用」，
市场满足不了就还得留着自研插件管理页。当天核查（写进 T-481 §一）：

- 市场侧只能装 **npm 包名 / GitHub 仓库**（`.dsh-market/lib/sources.js`）—— 本地目录装不了；
- 宿主这一半**看着**是通的（原文：`parseInstallSpec` 认**绝对路径**（`kind:'path'`），
  `extension:install-from-folder` → `install-runner`（pnpm + 投影）齐活）—— 2026-11-24 实测订正：
  只通到 spec 解析，收尾写清单对 path 型是坏的，见 M4.6；
- 断在最后一厘米：这个入口只挂在**人手按钮**上（`ExtensionPanel.tsx:262` 弹选目录），
  agent 侧**没有任何工具**能触发安装 —— `use_capability` 能调的 extension-tool 全都要求插件已装好在跑。

→ 这就是 T-480 的「刀 0」：**T-481 不通，自研插件页不能整页退役**。

### M4.6 · 本地目录装插件一直是坏的 → **[T-482](requirements/T-482.md)**（P1，已实施）

T-481 刀 2 真机实测时撞出来，不是推演：

- `npm install <本地目录>` 默认只建**符号链接**（npm 11 实测 `isSymbolicLink=true`），
  而收尾 `packageSegments()` 只认 `Dirent.isDirectory()` ⇒ 认为 `node_modules` 是空的
  ⇒「装完了但找不到唯一的目标包」⇒ 回滚 ⇒ **设置页「从文件夹安装」从来没能装成过**。
- 修完第一处又撞第二处：纯 host 半插件（只有 `entry`，没有 `dshClientEntry` / `dshBundle`）
  在清单归一化处被判空壳 ⇒ 列表里静默消失、`extension:remove` 回
  `extension must define at least one tool or view`（删不掉）。判据改成认安装器写的 `source.kind`。

两处都修完的 dev 实测：装 `.wishful-work/tmp/wishful-probe-echo` → `done / enabled / reloaded /
tools:["probe_echo"]`；`extension:remove` → `{"success":true}`，四处痕迹全清。

> 订正 M4.5 里那句「宿主这一半是通的」—— 只通到 `parseInstallSpec`，收尾那一步是坏的。

### M5 · T-478 壁纸引擎侧栏链路（P1，工作量中，必须排 M1 之后）

- **为什么单独立单**：它的风险源与 M1 不同 —— M1 动的是宿主 loader 契约（路由注册），
  M5 动的是渲染层控件（`sidebarRightTabs` / `sidebarRight` / `shortcuts` ＋ 座位）。
  合成一刀的话回滚不干净。
- **依赖**：`sidebar.right.pane.tab` 的 tab 身体要读 `/inventory`，而它由 M1 的
  `media-bridge` 行提供 —— **M1 不落地，M5 也只是画一个空 tab**。
- **验收**：日志不再出现 `座位未实现：sidebar.right.pane.tab`（现在一次启动 3 次）；
  右侧栏 tab 能点开且有壁纸；插件停用后 tab / 快捷键都撤干净。
- **实施（2026-11-24，两刀一起落地）**：新增 `dsh-sidebar-right.ts`（`sidebarRightTabs` +
  `sidebarRight` 两服务，`openTab` 在 UI 未就位时返回 false 并补做）、`dsh-shortcuts.ts`
  （`shortcuts.register` + 幂等全局 `keydown` 监听）、座位 `sidebar.right.pane.tab`
  （registry + `PluginRightPaneTab.tsx` 按 `key === tabId` 配身体 + `RightPanel` 合成
  `kind: 'plugin'` 条目）；单测 `npm run test:dsh-right-sidebar` 8/8。
  dev 实测：右栏点开出现「壁纸」tab → 点开是插件 QuickPanel（未选择壁纸 / 轮播列表 /
  外观 / 播放 / 分级），`Ctrl+Alt+W` 连按两次 384px ↔ 0px，可逆。
- **残留**：壁纸列表仍空（本机没装 Wallpaper Engine 本体，`installDir: null`），属 T-475 的取证面，不是本条。

### M5 · 两份状态行订正（工作量 5 分钟，属工作流 §五 硬纪律）

| 单 | 现在写的 | 事实 |
|---|---|---|
| T-459 | `📋 已登记` | 三刀已实施（`bd971d4` + `2cc714c` 真机实测），应为「🔧 已实施，待老大验收」 |
| T-460 | `🔧 实施中` | 已实施且受控实验双判据通过（`6ba8bc7`），应为「✅ 已实施」 |

「状态行欠账是这套流程最大的敌人」—— 一份写着「已登记」其实做完的单据，比没单据更害人。

## 五、可忽略（写清为什么，以及什么条件下会变成必须）

| 项 | 为什么可以不管 | 什么条件下变成必须 |
|---|---|---|
| 壁纸引擎「壁纸 0 条、也找不到下载」 | 2026-11-24 15:5x 已核：**不是路由问题**（`/inventory` 200、`components` 三行全 `started`），而是插件读的是**本机 Wallpaper Engine**（`steamapps/workshop/content/431960`），本机 `installDir: null`（Steam 注册表键不存在 + 六个常见路径全无）。插件源码 `client.js:1029` 自己写明「壁纸默认全部来自你自己的机器（本机库 / WE 工程目录 / 手动上传），插件不联网也能用」，`client.js:4252` 写着「下载器拆除后替代『下载并安装』按钮」——**它本来就不提供下载**。不装 WE 也有路：`/wallpaper-engine/upload`（`C:\Users\龚翼\.dsh-wallpaper-engine\uploads` 已存在）+ 「从 URL 添加 / Bing 每日一图」 | ①用户装了 WE 本体后仍 `total: 0`（那是探测失败，属插件侧）；②出现 ≥3 个插件都因「外部前置没装」而整块空白且**宿主没给任何解释** —— 那时才值得做通用的「插件前置体检」，不是现在 |
| 服务缺口 107 个里剩下的 101 个 | 没有任何已装插件 `inject` 它们 | 装一个要它们的插件 —— **先 grep 插件源码点名，别预建** |
| 座位缺口（旧探针的另 25 个） | 探针误报，运行时没报过 | 日志里出现 `座位未实现：X` |
| T-473（`/` 绝对路径资源） | ✅ 已按丙出文档口径（`dsh-plugin-api.md` §八 第 8 条），运行时代码没动 | 某个插件资源 404 且路径以 `/` 开头 —— 那时才上「页面同源」 |
| composer-plus 缺的 3 个服务 | 用户已停用（`extensions.json` `enabled:false`） | 用户重新启用它 —— 那时它是**整套会话引擎**，backlog §五 已定「不接」 |
| dsh-fs / composer-ease 缺的服务 | 同上，都停用着 | 同上 |
| `extension assets skipped` 两条 warn | 两套 schema 各守各的，功能无损 | 有插件真需要 native assets |
| `react-i18next` / `IPC custom protocol` 噪音 | 一次性 warn，不影响功能 | 不变成必须，出现新报错才看 |
| T-455 `ObjectDisposed` | 纯 SELECT，不崩，诊断点已落地 | 真的崩了一次 —— 那时按新日志定位 |
| 31 条验收债里的 27 条 | 见 §六 表格「可延后」列 | 出下一版包时顺手过 |

## 六、只有你能做的事（从 31 条压到 4 条）

> 你说「这个测试让我难以下手」—— 原因是我把 31 条平摊给你了。其实只有 4 条能决定
> 本迭代能不能收尾，每条 ≤ 2 分钟，其余整批延后。

### 6.1 必须先按的 4 条（按这个顺序，都在 dev 壳里）

| # | 做什么 | 在哪 | 期望看到 | 对应单 |
|---|---|---|---|---|
| 1 | 开一次「壁纸引擎」设置面板 | 设置页 → 壁纸引擎 | **不再**报「宿主不可达（请求未完成）」 | T-474 |
| 2 | 看左侧栏「插件市场」有几条 | 侧栏 | **只有 1 条**，且排最前 | T-464 / T-467 |
| 3 | 市场 →「已安装」→ 点一个插件的开关 | 市场弹窗 | 开关状态真变了，且被停的插件**从侧栏消失** | T-461 / T-457 |
| 4 | 市场 →「已安装」→ 点「卸载」 | 同上 | 列表里真消失，不报错 | T-465 / T-462 |

> 第 1 条现在还**不会**完全干净：设置读写已通（200），但壁纸库仍 404 —— 那是 M1（T-475）。
> 所以第 1 条只验「那句话变了没有」，不用等壁纸库。

### 6.2 可以整批延后的 27 条

`backlog.md` §三 那 28 + 3 条，按批次延后到下一次出包：

| 批次 | 条数 | 延后理由 |
|---|---:|---|
| 装包与启动（T-372/377/397/399/401/404） | 6 | 只有装包时才看得到，出包那次一起过 |
| 进程与 sidecar（T-378/379/380/381/408） | 5 | 与本次改动无交集 |
| 插件体系（T-383/385/386/387/389/390/417/418/419） | 9 | 已被本轮 14 条插件单覆盖，重复验没意义 |
| 编辑与终端（T-367/368/373/376/398/409） | 6 | 本轮没碰 |
| 面板像素（T-402/403/410） | 3 | 本轮没碰 |
| T-426 / T-443 / T-447 三条判据 | 3 | T-443 环境缺 550C，物理上验不了 |

## 七、等你拍板的三条（agent 不得代决）

| # | 问题 | 我的倾向 |
|---|---|---|
| 1 | 自制市场页（`plugin-center-market.tsx`）是否退役 | 先降级成「简易安装」兜底，等官方市场稳定再退役 |
| 2 | `entries()` 返回「全部已装」还是「只返回能被市场管的」 | 维持现状（全部已装，用 `fiber` 区分挂没挂），写进口径不再翻 |
| 3 | primitives 视觉语言要不要渗透到我们自己的 UI | 本迭代不动 |

## 八、这份账怎么复核（谁都能重跑）

| 想知道 | 命令 |
|---|---|
| 服务缺口（上游 130） | `node .wishful-work/notes/probe-service-parity.mjs` |
| 我们到底 provide 了什么 | `node .wishful-work/notes/probe-provided-services.mjs` |
| 已装插件真要什么服务 | `node .wishful-work/notes/probe-plugin-demands.mjs` |
| 已装插件有多少补丁行 | `node .wishful-work/notes/probe-patch-rows.mjs` |
| 今天到底报了什么（去重） | `node .wishful-work/notes/probe-log-digest.mjs` |
| ~~座位需求~~ | ❌ `probe-slot-demand.mjs` 子串匹配，**已弃用**，改用日志 |

> 前四个脚本本轮新建（`probe-patch-rows` / `probe-plugin-demands` / `probe-provided-services` /
> `probe-log-digest`），都在 `.wishful-work/notes/`，不进产品源码树。
> **它们不入 git**（`.gitignore` 的 `.wishful-work/*` 是既定约定）—— 所以「可重跑」只在**这台机器**成立。
> 换机器要重建，输入全在上面这几张表里。
