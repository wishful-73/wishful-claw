# t3-iter-10 变更日志

> 本迭代从 2026-11-20 起。此前的日志在 [`../t3-iter-9/changelog.md`](../t3-iter-9/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

## 09:40 收尾：出包 2.0.5、门禁 125/125、移交清单

按 AGENTS.md「迭代收尾与发布（本仓）」走完整流程（不对外发，但流程照走）：
升版 2.0.4 → 2.0.5（5 文件 6 位置 + `PROGRESS.md` 总览行）→ 出包 `WishfulClaw-2.0.5-x64-setup.exe`（37.61 MB）
→ `release/` 只留当前版本（旧 2.0.4 包自动清）→ 合并 main → 打 tag `work-plugin-contract-20261125`。

**门禁 125/125 通过**（包后跑，`dist-renderer` 已重建到 2.0.5，版本守卫五处一致）。

三个裁定，都写进 `backlog.md` §五 / `plan.md` §六，以后不要再翻：

- **T-480 刀 3 三服务按「不做」关闭**（`agents` / `codeRuntime` / `approval`）—— 前两个我们没有事实源
  （单 agent 运行时 / shell 是给 agent 的工具），`approval` 形状对不上 dsh 契约。
  **造空壳比缺席更糟**（`commands` 空壳的教训，T-413 §五，T-477 就是被它拖下水的）。
- **T-479 行级启停不做」而不是「做一半**：它本身无消费方，而刀 3 的 UI 要挂插件详情页，
  那个页面形态正是 T-480 刀 1 要定的事。先做后两刀等于交半成品，违反交付标准。
- **`client-graph.ts`（298 行）本迭代不动**：确认是孤岛（`src` 下零消费，只自己的 `test:client-graph` 在跑），
  零运行时影响。删它要连带删测试、并确认 `BASELINE_MODULES` 白名单没别处用，不是收尾该顺手做的事。

**为什么收尾后仍有 3 张单未完结**：T-481 判据 1（agent 自己写插件装给自己）只能在**新包后的 agent 会话**里验
—— 本机跑着的 2.0.4 旧产物没有 `ExtensionInstall` 工具；T-480 刀 1 与 T-479 都等这个结论定形状。
这是硬条件，不是排期问题。已全部写进 `plan.md` §六。

## 12:1x T-483：插件快捷键不再是无出处的黑键 —— 看得见、能关掉

老大 11:53 问「壁纸怎么还给上快捷键了？这个壁纸是插件带的，快捷键是你自己弄的？」答：**键位是插件声明的**
（`dsh-plugin-wallpaper-engine/lib/client.js:4990-5006`，`id: wallpaper.sidebar.toggle`，
三平台 `defaults` 都是 `KeyW + primary + alt`）。但老大直觉对了一半 —— 那个插件的注释写着
「别名是搜索关键词（**宿主快捷键编辑器**里按名字找）」，说明上游契约里 `label` / `aliases` /
`defaults` 本来就是交给宿主编辑器用的。我们 T-478 只做了注册表与分发，「编辑器」那层写着「不做」。

→ 立 T-483，当天做完两刀之第一刀：

- 覆盖层：`setOverride(id, { disabled, binding })`；`disabled` 时**连插件的 `resolve` 都不问**
  （它没有「被关掉时该干什么」的语义）；条目撤掉连带清覆盖项；
- 归属：插件契约里 `register(spec)` 不带「我是谁」，在 `client-plugin-loader` 把服务递给插件那一刻
  用 `scopedDshShortcuts(base, owner)` 写进去（按 owner 复用同一对象，插件比身份不会看到「服务换了」）；
- 持久化：`localStorage['dsh.shortcut.overrides']`，`installDshShortcutListener()` 挂监听前先 hydrate
  —— 不然重启后「已关掉的键」会先响一次；
- UI：设置 → 快捷键 → 滚到底一段「插件快捷键」（不占 tab：上面三组是主进程 `globalShortcut`，
  系统级独占；这个是渲染层 capture，混在一起会让人以为「关了插件键系统键也关」）。

改键**没做**：录制要按 `{ code, modifiers }` 采集，现成 `MultiShortcutEditor` 收的是 accelerator 字符串，
硬接是两套表示来回翻译（症状：显示对了但按下去不响应）。先「看得见 + 能关」，改键单独一刀。

验证：`test:dsh-right-sidebar` **20/20**（新 7 条）；typecheck 三跑过；dev 真机 CDP 看到
「壁纸侧栏（呼出 / 关闭）· 来自 dsh-plugin-wallpaper-engine · Ctrl+Alt+W」+ 开关；
点开关 → `{"wallpaper.sidebar.toggle":{"disabled":true}}`，点回 → `{}`；开着时按 `Ctrl+Alt+W`
确实被 `preventDefault`（证明键由插件接管，不是宿主写死）。

## 11:0x T-481 刀 2 + T-482：agent 能装插件了，而「从文件夹安装」原来是坏的

**T-481 刀 2**（`bf1a323`）：`ExtensionInstall` 工具 + `extension:install` 反向通道 +
`extension-js/install-sync`（装 → 启用 → 重载，等到底）。编排抽到 `extension-install-sync.ts`，
配 10 条单测（全假 deps，真 npm 一次不跑）。

三处只有真机能抓到、单测抓不到的漏：

1. **provider 没进 `ToolModule.cs` 的注册表** —— 类写完了，`tool/list` 里没有。教训：新增 provider
   必须同时改 `ToolModule.cs`、`ChannelToolVisibilityRegressionTests/Program.cs`、
   `ProviderHeaderRegressionTests/VisibilitySnapshotDump.cs`（`check-provider-parity` 会拦）。
2. **新工具缺中文标签** —— `test:tool-labels-coverage` 拦下，补 `ExtensionInstall: 安装插件`。
3. **本地目录装不上（立 T-482）** —— 见下。

**T-482**：`npm install <本地目录>` 只建符号链接，而收尾 `packageSegments()` 只认
`Dirent.isDirectory()` ⇒ 认为 `node_modules` 空 ⇒「装好了但写不进扩展清单」⇒ 回滚。
**设置页「从文件夹安装」从来没能装成过**，只是这个错落在安装广播里、按钮只看进度，没人发现。

修法：`path` 型补 `--install-links`（复制进来，不是引用用户目录）；条目判定跟随链接看真实类型
（`statSync`），顺带支持 `@scope` 下钻。修完又撞第二处：纯 host 半插件被判空壳
（`extension must define at least one tool or view`）⇒ 列表静默消失、卸载删不掉 ⇒
判据改成认安装器写的 `source.kind`（**不**放宽到 entry，否则拆了 S-240 的守卫）。

dev 真机（2026-11-24）：装 `.wishful-work/tmp/wishful-probe-echo` →
`{phase: done, enabled: true, reloaded: true, tools: ["probe_echo"]}`；重启壳后 host 半自动装载；
`extension:remove` → `{"success":true}`，目录 / 投影 / `extensions.json` / 根 `package.json` 四处全清。

**顺手做的结构事**：`install-runner.ts` 因 T-482 涨到 523 行撞 500 行门禁，按生命周期拆出
`extension-manifest-writer.ts`（写清单 + profile 投影），install-runner 回到 384 行。

门禁：`npm run ci:checks` **124/124 通过**（基线 117 → 124，新增的两个套件是
`test:extension-install-sync` 与本轮补的三条用例）。

## 10:5x T-481 登记：agent 自造插件——市场装不了本地目录，agent 侧也没安装工具

老大 10:44 的取向（「插件页直接走市场全页，但前置是 agent 能自己写插件装给自己用」）当场核查，
结论落成 T-481：

- 市场侧 `lib/sources.js` 只认 npm 包名 / GitHub 仓库 —— **本地目录装不了**；
- 宿主这一半是通的：`parseInstallSpec` 认绝对路径（`kind:'path'`），`extension:install-from-folder`
  → `install-runner`（pnpm + 投影）全在；
- 断在最后一厘米：这个入口只挂人手按钮（`ExtensionPanel.tsx:262` 弹选目录），C# 工具集里没有任何
  一件能触发安装（`use_capability` 的 extension-tool 要求插件**已装好在跑**）。

→ T-480 刀 0 有答案了：T-481 不通，自研插件页不能整页退役。推荐做法写在单内 = 内置「插件工厂」
插件，注册 `plugin_scaffold` / `plugin_install`，不动 C#。

## 10:4x T-480 登记：M4 落成单据（5 座位 + 3 服务），前置是 T-464 的取向

`ledger.md` §四 M4 一直是一段散文（「座位 7 个 + 服务 6 个」），没有分母也没有落点。M3 的探针
跑出可信数字后把它落成 T-480：

- 座位实测 **6** 个（不是 7 —— `sidebar.right.pane.tab` 已被 T-478 落地）；
- 6 个里 `conversation.chat.commandview` **随 T-477 出局**（命令从不执行，命令行没有事实源）；
- 剩 5 个座位（`plugins.tab` / `settings.plugins.tab` / `plugins.add.actions` /
  `plugins.detail.section` / `settings.section.icon`）+ 3 个服务（`agents` / `codeRuntime` / `approval`）。

单子里写清了两条不能顺手修的硬理由：① 插件页要改成座位宿主，属信息架构重排，**得先有老大对
T-464「三扇门」的取向**（刀 0）；② `settings.section.icon` **声明了必须真画** —— 市场在没见到这个
座位时才用 MutationObserver 兜底改图标，我们声明了却不渲染，图标会比现在更糟。


## 10:3x M3 探针口径修正：座位账从「瞎猫撞死耗子」变成能和日志对账

上一轮我拿 `includes` 子串匹配扫插件源码，报出 32 个假座位缺口，把 P 级判错一整轮
（老大原话「瞎猫撞死耗子」）。两个探针本来在 `.wishful-work/notes/`（不入 git，随时会丢），
这次搬进 `scripts/probes/` 并按真口径重写：

| 脚本 | 改了什么 |
|---|---|
| `slot-demand.mjs` | ① 只认 `slots.register({name:'X'})` / `slots.inject('X')` 的**精确字面量**；② 已实现名单解析 `registry.ts` 的 `dsh:`（`upstream:false` 不算），不手抄；③ **只算显式 `enabled:true` 的插件**（旧版把停用的 composer-plus 算进去，所以永远对不上）；④ `--log` 对账：`[main] WishfulWork … 启动` 之后那段才算本次启动，「只在日志」→ exit 1，「只在静态」→ 只提示 |
| `service-demands.mjs` | provide 名单四来源全读源码（`HOST_PROVIDED_SERVICES` / 各处 `.provide('X')` / vendor 三件套 / `sharedDshServices()` 顶层键），连 `...(cond ? {} : { sessions })` 这种简写也认 |

**对账结果（dev 10:23 那次启动）**：日志实测未实现座位 **6 个**，全来自 dshmarket
（`plugins.tab` / `plugins.add.actions` / `plugins.detail.section` / `settings.plugins.tab` /
`settings.section.icon` / `conversation.chat.commandview`）；静态解析 7 个，多的
`settings.plugin.item` 包在 `ctx.inject(['settingsScope'])` 里 —— 我们没这个服务，回调没跑，
属服务面的账。**`sidebar.right.pane.tab` 已从日志里消失**（T-478 判据 1 达成）。

**服务面分母也一起有了**：已启用的 4 个插件缺 3 个服务 —— `agents`（dshmarket）、
`codeRuntime` + `approval`（dsh-todo），与 M4 列的三个完全吻合。


## 10:2x T-478 两刀落地：壁纸引擎的右侧栏 tab 点得开了（服务 3 个 + 座位 1 个）

接 T-475 之后推 M5。上一轮修的是**宿主侧**（补丁行、路由），这一轮补的是**渲染侧**：
壁纸引擎在客户端要 `sidebarRightTabs` / `sidebarRight` / `shortcuts` 三个服务，
再加一个 `sidebar.right.pane.tab` 座位——三缺三、座位缺一，所以它「装上了、设置也在，
主入口不在」。三个服务与座位**合成一次提交**：服务注册完没人画，会出现
「插件以为自己激活了、用户看到空白 tab」的中间态，比不实现更难查。

**新增两个模块（纯状态、可单测）** + **一个身体组件 + 座位一行 + RightPanel 合成**：

| 文件 | 做什么 |
|---|---|
| `lib/plugins/dsh-sidebar-right.ts` | `sidebarRightTabs`（注册 / 撤注册 / `listTabs`，同 id 重复注册当场抛）+ `sidebarRight`（`isExpanded` / `openTab` / `close` / `active` 真源；UI 未绑定时 `openTab` 返 `false` 并记 `pendingKind`，绑定后补做） |
| `lib/plugins/dsh-shortcuts.ts` | `shortcuts.register` + 修饰键逐项比对（`primary`=Ctrl）+ 幂等全局 `keydown` 监听（随 disposer 撤销，不留幽灵键位） |
| `components/layout/PluginRightPaneTab.tsx` | 按 `key === tabId` 从座位取身体；取不到画一句人话；崩溃兜底走 T-456 的红条 |
| `components/layout/RightPanel.tsx` | 插件 tab 合成 `kind: 'plugin'` 条目（id 带 `plugin:` 前缀）；`bindAdapter` 让 `openTab` 真展开右栏 |

**dev 实测（重启后）**：点「切换右侧面板」→ 384px，tab 条出现**「壁纸」**；点开是插件自己的
QuickPanel（`未选择壁纸 / 从下面列表挑一张 / 壁纸 外观 播放 / 内容分级 / 声音 / 壁纸引擎设置 ›`）；
`Ctrl+Alt+W` 连按两次 384 → 0 → 384，可逆。宿主侧同时是 `补丁行：9 条（启动 8 / 失败 0）`
+ `注册 52 条路由`（T-475 没回退）。

**顺手记一笔坑**：`typecheck:web` 首跑挂在
`RightPanel.tsx(312,9): error TS2367 ... 'RightPanelTabKind' and '"plugin"' have no overlap`——
合成条目的 `kind` 不在 `ui-types.ts` 的联合里。加 `'plugin'` 才过。**这类「UI 层自己造的
联合类型」改一处必须回头看 typecheck，别等 HMR 跑通了就当没事**。

**未验（写进单子留手验）**：壁纸列表仍空（本机无 WE 本体）；「插件停用后 tab / 快捷键撤干净」
只有单测覆盖，真机停用路径待验收时顺手过。

## 10:0x T-475 刀 1+2 实施：补丁行真装起来了（路由 9→52），刀 3 拆 T-479

老大 10:00：「根据开发工作流开始推进」。先读 `AGENTS.md` 确认规矩（一需求一 commit、迭代内
不 push、提交前必须测通），然后开 M1。

**新文件两个**（均无状态、可单测）：

| 文件 | 行数 | 做什么 |
|---|---:|---|
| `src/host/extensions/extension-patch-rows.ts` | ~270 | 定位 `cordis.patch.yml`（按 `entry` 推包根，不靠声明）+ 解析 `insert` 行表 |
| `src/host/extensions/extension-patch-loader.ts` | ~140 | 逐行 `ctx.plugin`，记账 `bundled / disabled / started / waiting / failed` |

**改**：`extension-js-runtime.ts`（`RuntimeState.rows` + 主行后调 `loadPatchRows`）、
`package.json`（`test:extension-patch-rows`）、新单 `T-479.md`。

**首轮真机就撞到一个坑**（写下来免得下轮再踩）：壁纸引擎首行是 `id: wallpaper-engine` /
`name: 'dsh-plugin-wallpaper-engine'`，而行 id 与清单 id 不同名、`loadedModules` 存的是 entry
相对路径 —— 老一套判据全对不上，于是把主包装了第二遍，cordis 报
`service "wallpaperEngineHost" has been registered at <root>`。改成比 `realpathSync`：
同一文件 = 同一行，与写法无关。第二轮 9 行全绿。

**dev 实测（restart 后）**：

| 项 | 修前 | 修后 |
|---|---|---|
| 壁纸引擎补丁行 | 一条不装、一声不响 | `9 条（启动 8 / 失败 0）` |
| 注册路由 | **9** 条 | **52** 条 |
| `GET /wallpaper-engine/inventory` | 404（无插件认领） | **200**，`components` 三行全 `started` |
| 设置面板 | 4 页签、「宿主不可达」 | **5 页签**（多了「扩展」），0 命中报错词 |
| 其它插件 | — | `dshmarket` / `dsh-media-desk` 均 `1 条（启动 0 / 失败 0）`（首行即自身，正确判 bundled） |

**一个必须说清的事实**：老大机器**没装 Wallpaper Engine 本体**（`installDir: null`，
Steam 注册表键不存在，五个盘符无 `steamapps/common/wallpaper_engine`），所以
`total: 0` / `weAssetsAvailable: false` 是**正确结果**，不是没修好。面板已从「报错」变成
「选择一款壁纸后…」。要验「真能列出壁纸」必须先在机器上装 WE —— 已写入 manual-verification。

**四条设计决定**（详 T-475 §五之二）：只认 `insert` 不认 `update`（后者带 `!!js`）｜
`entries()` 不混入 patch 行（否则市场列表凭空多 9 条）｜首行按 realpath 判 bundled｜
行级失败不牵连主行。

单测 `test:extension-patch-rows` **8/8**；`typecheck:node` 干净；
`check-file-size` 66/60/6/0；`check-mojibake` 3441 文件干净。

## 09:2x 「壁纸引擎还是老样子」→ T-475 升级 P0 + 立 T-478

老大 09:08：「登记成需求文档，现在壁纸引擎还是老样子」。

**先把「老样子」到底哪句取证完**（不是猜，是逐行钉）：

| 证据 | 内容 |
|---|---|
| 文案源头 | 插件 `lib/client.js:16502` `weT("未检测到 Wallpaper Engine：{error}", { error: weT(sel.inventory.error) })` —— 面板显示什么完全取决于 `/inventory` 那一跳 |
| 主包自己就不注册它 | `lib/index.js` 里 `3c-5`/`3c-3d`/`6b`/`6c′`/`6e` 各段全是「已出户 → 子包」；`buildInventory` 只在主包**创建**，注册端在 `lib/subpackage-boot.js:233` `buildInventory: 'apply:buildInventory'`（交给子包） |
| 补丁文件自述 | 开头原文「This bundle contributes **NINE host rows**」，4 条归主包、5 条归子包（`fx/parallax/fonts/glass/pet-link`），且「子包自己的 patch 只在独立安装时生效」 |
| 九行全表 | `Select-String "^\s+- id:"` 现读，9 行 id 逐行可复现（`wallpaper-engine` 已装载，其余 8 行全 ❌） |
| 座位实测 | 日志 `座位未实现：sidebar.right.pane.tab（dsh-plugin-wallpaper-engine 要它）` × **3** |

**结论：设置面板能说话了（T-474/T-476 修的），但说话的内容永远来自一个没启动的子包。**

所以分两单，不是一单拆三份：

- [**T-475**](requirements/T-475.md) 状态升 **P0**：补铁证一/二/三、九行全表、用户视角验收第一条（「不再显示未检测到」）。
- 新立 [**T-478**](requirements/T-478.md)：客户端侧那一半 —— `sidebarRightTabs` / `sidebarRight` /
  `shortcuts` 三个服务 + `sidebar.right.pane.tab` 一个座位。风险源与 T-475 不同（渲染层控件 vs
  宿主 loader 契约），单独立单才能单独回滚；且它必须排 T-475 之后（否则只是画个空 tab）。

`ledger.md` §四 新增 **M5 = T-478**，M4 里壁纸引擎那三项指向 M5；`plan.md` 刀序加 **22 T-478**。

## 09:1x 立总账 `ledger.md` + T-477 立单 + 推掉一条假账

老大原话：「这个测试让我难以下手……缺一个总账清单，哪些做了、哪些没做，然后判断没做的
是否有必须做的，以及可以忽略的，而不是让我去乱撞测试」。

**先认一个错**：上一轮报的「32 个未实现座位」是**探针的假账** ——
`probe-slot-demand.mjs` 用 `text.includes(slot)` 匹座位名，`root` 命中 `data-dsh-market-root`、
`rootRef`、CSS 类名，`plugins.tab` 命中市场服务端代码里的字符串。八个插件全被算成「要 root」。
运行时日志（`[dsh-slots] 座位未实现：X（Y 要它）`）实测只有 **7 个**真实缺口。
探针已标弃用，座位账改为**只认日志**。

为此新建四个探针（都在 `.wishful-work/notes/`，不进产品源码树）：
`probe-patch-rows.mjs`（补丁行分母）、`probe-plugin-demands.mjs`（已装插件真要的服务）、
`probe-provided-services.mjs`（我们到底 provide 了什么）、`probe-log-digest.mjs`（日志去重）。

**总账结论**（每行都能重跑）：

| 面 | 上游 | 我们 | 已装插件真要而缺 |
|---|---:|---:|---:|
| 服务 | 130 | 23 | **10 个名字 / 6 个插件** |
| 座位 | 131 | 10 | **7**（日志实测，不是 32） |
| 补丁行 | —— | **0** | **23 条**（壁纸引擎占 17） |
| token | 237 | 92 | **0**（已达标） |

**T-477 立单**：日志 6 次说「dshmarket 订了 `command/executed`，宿主目前不发」——
`client-events.ts:16` 的 `EMITTED_CLIENT_EVENTS` 只有 `['theme/change']`。
口径本身没错（T-430），错在名单少了一条我们明明知道执行结果的事件。
**发事件的位置未定位**，单据里写了三步取证，不编。

顺带订正两条状态行欠账（工作流 §五）：T-459 写着「📋 已登记」但三刀已实施（`bd971d4`），
T-460 写着「🔧 实施中」但受控实验双判据已过（`6ba8bc7`）。

## 08:5x T-474 / T-476 实施 + T-475 立单：壁纸引擎的两条断链

老大现场：「未检测到 Wallpaper Engine：宿主不可达（请求未完成）」。拆成三条，两条已修，一条立单。

**T-474（`c33ef0b`）· 合成 `req` 不是 Node 的 `IncomingMessage`**

日志实证（`~\.wishful-work-dev\logs\2026-11-24.log` @00:37:13）：

```
插件路由 /wallpaper-engine/settings 抛错：req.on is not a function
    at armBodyIdleTimeout (lib/http-lifecycle.js:32) ← readSettingsBody (lib/routes/settings.js:119)
```

插件用事件派读体（`req.on('data'|'end')`），我们只给了裸对象 + `[Symbol.asyncIterator]`
（T-435 为 `for await` 那一派加的）。修法：`createRequest()` 改用真 `Readable` + `Object.assign`
（事件与迭代器两套面一次覆盖），返回 `{ req, feed }`，handler 同步段跑完再**同步** `feed()`
（推迟到 `setImmediate` 会输给 `Promise.race`，实测取到空体）；等待语义改成「响应没写完就等它」，
不再只在 `pipeStarted()` 时等 —— 回调式插件（`req.on('end')` 里才 `res.end()`）以前会拿到空体 + 假 200。
副作用是**不写响应的 handler 现在拿 504 而不是假 200**，这是有意的诚实。

验证：`test:extension-http-timeout` **12/12**（新增「事件派读体」「`await` 后才挂监听」两条）；
`typecheck:node` / `typecheck:test` 干净；dev 00:45 那轮启动日志无 `req.on` 报错；
`GET /wallpaper-engine/settings` **500 → 200**（正文含 `{"settings":{"id":"",…}}`）。

**T-476（`f5b6e80`）· 出口的 404/405 缺 CORS 头**

页面里 `fetch('/wallpaper-engine/inventory')` **7 ms 抛 `Failed to fetch`**，
而 Node 直接打同一端口得到的是清楚的 `404 没有插件认领 …`。差别只在头部：成功分支有
`access-control-allow-origin: *`，`plain()`（404/405/500）没有 ⇒ 跨源被 WebView 拦掉
⇒ 插件拿到 `status: 0` ⇒ 面板只能显示「宿主不可达」。真答案被文案吃掉，排查时白走一轮。
修法：`plain()` 统一补 CORS + `no-store`，405 也走它（保留 `allow: GET, HEAD`）。

**T-475（立单，未实施）· `cordis.patch.yml` 补丁行从不装载**

设置面板通了之后壁纸库依旧空。取证：出口明确回
`404 {"error":"没有插件认领 /wallpaper-engine/inventory"}`，而该插件当轮只注册了
**9 条**路由（`/settings`、`/diag`、`/diag-log`、`/client-diag`、`/glass-presets`、`/cache-dir`、
`/cache-dir/browse`、`/rope-art`）—— 全是**主包裸行**。

`/inventory`、`/media/*`、`/preview/*`、`/scene-frame`、字体集七端点、头像/立绘、
`/api/local-assets`、关于页两条腿、媒体状态族，全在 `cordis.patch.yml` 的 **8 个补丁行**
（about-notice / mascot-avatar / media-bridge / pet-link / fx / parallax / fonts / glass）里。
而全仓 `src/` grep `cordis.patch` **零命中** —— 我们从不装载补丁行，子包行既不起、也不报错。
这是插件生态的地基，动的是 loader 契约（行表真源 / 装载时机 / 行级启停 / 客户端半边），
已按三刀写进 [T-475](requirements/T-475.md)，等老大排期。

## 08:2x T-472 回归修复：口令前缀把市场打瘫，改成只读出口

老大原话：「在 dev 上安装了一个主题，然后显示安装失败」。查下来不是主题的问题，
是昨天 4.2 那刀的 `TOKEN` 路径前缀把**整个市场**打瘫了。

- **日志位置**：导出的那份在 `C:\Users\龚翼\Downloads\dsh-market-log.txt`，
  与市场自持的 `~\.wishful-work-dev\extensions\.dsh-market\log.ndjson` 同源。
  两份都停在 `11-24T00:19:31Z` 的 `agent-guard` —— **之后没有任何 `install-start`**，
  安装请求压根没到达市场后端；
- **真凶**：市场客户端的 `api()`（`dshmarket/client/client.js:3776`）是
  `new URL(path.replace(/^\/+/, ''), document.baseURI).pathname` —— 它**故意**锚 `document.baseURI`
  （上游修复 #345）且**只取 pathname**。我们把 base 指到 `http://127.0.0.1:2950/<token>/`，
  于是 `/dsh-market/install` 被拼成 `/<token>/dsh-market/install`，而宿主路由判据只认 `/dsh-market/…`
  ⇒ 全部落空 ⇒ 前端拿不到正常响应，报「安装失败」；
- **修法**：出口的 `origin` 改成 `http://127.0.0.1:<port>/`（pathname 必须是 `/`），
  口令改由方法承担 —— 只放行 `GET`/`HEAD`，其余一律 `405`。市场的写操作走注入的 shim → IPC，
  本来就不经过这个端口，安全性不降；
- **护栏**：`plugin-http-server.mjs` 文件头与 `installPluginAssetBase()` 各写一段
  「base 的 pathname 必须是 `/`，不许再加前缀」，附 `api()` 源码与 #345。

验证：出口 `http://127.0.0.1:54008/`；`document.baseURI` = `http://127.0.0.1:54008/`、
`location.href` 仍 `127.0.0.1:5273`、`new URL('dsh-market/installed', document.baseURI).pathname`
= **`/dsh-market/installed`**；`GET /media-desk/assets/hills.jpg` → **200 image/jpeg 88797**；
`GET /dsh-market/installed` → **200 application/json 3960**；`POST /dsh-market/install` → **405**；
`GET /nope/assets/x.png` → **404**。
单测 `test:extension-http-timeout` **10/10**（原「口令 404」那条改成「写方法一律 405 且叫不到 handler」）；
`ci:checks` **121/121**；`check-file-size` 无标记超行 0；`check-mojibake` 3433 文件干净。

教训写进验收判据了：**动 `<base>` 这类全局量，必须同时跑一遍市场读写，只看图不算过。**

## 18:0x T-472 4.2 实施 + dev 真机验收：图真的出来了（25/25）

T-472 4.1 只修了「字节不被 UTF-8 弄坏」，请求还是到不了宿主。这刀把最后一截接上：

- **宿主真监听一个本机 HTTP 端口**（`src/sidecar/runtime/plugin-http-server.mjs`，新增 130 行）：
  绑 `127.0.0.1:0` 由系统分配端口，路径带一段**每进程随机**的 `TOKEN` 前缀 ——
  这张路由表里有市场的安装/卸载入口，不是「知道端口就能使」，不知道口令只能摸到 404；
- **页面用 `<base>` 指过去**（`client-plugin-boot.ts` 的 `installPluginAssetBase()`）：
  一次设定盖住 `<img>` / `<video>` / CSS `url()` / `<a download>`，与「逐张改写 `img.src`」相比不会漏类型，
  也不动窗口 URL —— Tauri IPC / 权限 / HMR 一条都不用重配；
- **合成 `res` 换成真 `Writable`**（`extension-http.ts`）：上一轮现场回的是
  `{"error":"dest.on is not a function"}` —— 插件的 `sendFile` 写的是
  `createReadStream(file).pipe(res)`，而 `pipe()` 不认「有 `write`/`end` 就算可写」；
  顺带一个坑：`pipe` 是异步的，handler 却多半**同步返回** `res`，所以只对「真的有人 pipe」等 `finish`，
  同步 `res.end(json)` 一秒都不等。`error` 事件必须接住，否则一个读盘失败就带走整个 sidecar。

验证：

| 项 | 结果 |
|---|---|
| 单测 | `test:extension-http-timeout` **10/10**（新增：本机出口字节一致 + `no-store`；口令前缀 404 且只绑环回；`pipe` 延迟 20ms 的图必须等流写完） |
| 门禁 | `ci:checks` **121/121**；三份 typecheck 0 错；`check-file-size` 无标记超行 0；`check-mojibake` 3426 文件干净 |
| curl | `/media-desk/assets/hills.jpg` → **200 image/jpeg 88797 B**；`Range: bytes=0-999` → **206 / 1000 B**；魔数 `255,216,255,224` |
| CDP | 看板 **25 张封面 `naturalWidth` 全 > 0**（此前 19 张全 0）；`baseHref` = 出口 |

一个假警报记在这儿，免得下次又追：首轮探针报 3 张破图，查下来是 `loading="lazy"` 且在视口外**还没开始加载**
（`complete:false`）；同 URL 在页面里 `fetch` 28–53ms 拿全字节，改 eager 后 25/25 有像素。

同一轮登记了残余缺口 **T-473**（插件写 `/` 开头的绝对路径时 `<base>` 盖不住）—— 当前无插件受影响，
不现在动启动架构，等现场证据。

## 17:4x T-472 登记：插件里的图全是破图（只取证，未动代码）

老大截图：自媒体工作台看板四列封面全是破图。CDP 实测把链路走通了 ——

- dev 页面 origin `http://127.0.0.1:5273`（Vite），`document.images` **19 张全 `naturalWidth = 0`**；
- `curl /media-desk/assets/hills.jpg` → **200 `text/html` 569 B**，就是 Vite 的 `index.html` 兜底；
- 宿主日志里 `dsh-media-desk 注册路由 prefix /media-desk` 一切正常 ⇒ **路由没坏，请求没到**。

根因：`dsh-host-routes.ts:116` 的 shim 是**注入给插件脚本闭包**的（文件头 `:20-24` 自己写明了），
`<img>/<video>/CSS url()` 由 WebView 自己发，根本不进这层；于是落到页面 origin 的静态服务。
正式包 `frontendDist: dist-renderer` 的 origin 是 `tauri.localhost`，**同样到不了宿主**，不是 dev-only。

附带的第二处硬伤：`extension-http.ts:196-203` 的 `res.body += chunk` 收 `string`，
插件 `sendFile` 给的是 `Buffer`，`+=` 走 UTF-8 解码 ⇒ 就算请求送到了，JPEG 也会被改成乱码。

单见 [`requirements/T-472.md`](requirements/T-472.md)：4.1（二进制通道）已实施 ——
`extension-http.ts` 的响应体改成按 `Buffer[]` 累积，`write/end` 收 `string \| Uint8Array`，
`PluginHttpResult` 增 `bodyBase64`（判据是「UTF-8 解完再编是否等值」，不猜 `content-type`）；
`extension-js-handlers.ts` 透传；`client-plugin-routes.ts` 的 `forwardToHost` 先判 `bodyBase64` 再读 `body`。
`test:extension-http-timeout` **7/7**（新增 JPEG 头字节往返与「文本不走 base64」两条）。

4.2（请求怎么到宿主）给了三选一，推荐「宿主真监听 HTTP 端口 + 页面同源」（= 上游 dsh 的形状），
否决 Rust `on_web_resource_request`（回调同步、宿主在另一个进程，会阻塞 WebView 事件线程）
和渲染层改写 `img.src`（CSS/视频/后插节点全漏）。**4.2 未点单前不动 —— 图还不会出来。**

## 11:0x T-469～T-471：上游基线落地 + 两张由它派生的短板单

老大 11-23 14:14 定口径：「`D:\claw\deepseek-harness` 多看源码，包括需要更新最新源码，
我们相当于是自定义的 dsh 客户端了」。

**T-469 先把事实落到盘上**：上游副本此前停在 `4878cdabd8`（`0.2.0-rc.1`），落后 origin/master
**8689** 个提交，而我们实际用的是 `0.2.2-rc.5` —— 代码早就不在那个 commit 上了。
直连 `fetch` 180s 超时 → 按发布流程口径自己起 Clash（7897）、`curl` 校验 200 后带 proxy 重试成功 →
`reset --hard origin/master` = **`4b399c39a6` / `dsh-v0.2.3-alpha.2`**；用完按进程名关代理。

新建 [`docs/upstream-baseline.md`](../../../docs/upstream-baseline.md)：仓库/基线/依赖版本/vendor 映射/
已盘点差异/同步流程（含代理与「用完就关」）/常用查看指令。配 4 个可重跑探针（座位差集、token 差集、
组件引用缺口、插件引用缺口 + fallback 抽取）。

**T-470 把「补 token」从凭感觉改成有分母**：上游 237 个 `--dsw-*`，我们 70 个。但真缺口不是「188 个上游独有」——
vendor primitives 组件引用的 60 个**全部有定义**；真缺口是**已装插件引用了而缺失的 22 个 / 120 次引用**，
其中只有 6 个上游有定义，16 个上游也没有（插件作者自造，都带 fallback）。22 条按上游语义补齐，
定义数 70 → **92**，探针复跑 `missing: 0`。

**T-471 逐个点名座位**：上游 131 个 key，我们 11 个 dsh 名里 **1 个是自造名** —— `chat.frame` 的
`dsh: 'conversation'`，上游根本没有裸 `conversation`（会话区是 `conversation.*` 52 个）。
刀 1：`SlotSpec` 加 `upstream?: false`，`implementedDshSlots()` 不再把它算成「已实现」（反查保留）。
刃 2（会话区 52 个只覆盖 3 个）按「至少 1 个已装插件要才补」推进，不预铺 131 个座位。

**验证**：`typecheck:web` 0 错；`ci:checks` **121/121**（`test:dsh-module-loader` 27/27，新增一条
「自造名不计入已实现座位」的断言）；`check-file-size` 超行 66 / 豁免 60 / 待拆分 6 / 无标记 0；
`check-mojibake` 3424 文件干净；探针三绿（座位差集 1、token 插件缺口 0、组件缺口 0）。

**刃 2 取证**（`probe-slot-demand.mjs`）：白名单取上游 131 个 key，扫已装插件实际引用 ——
**28 个上游座位被要而我们没实现**，但其中 24 个全落在「已知不支持」的 `dsh-composer-plus` 上
（它 host 半缺会话引擎，口径已定不接），`settings.general.item` 是老大已裁定撤掉的，
真正值得下一步做的只有 **dshmarket 的 4 个**（`plugins.tab` / `plugins.detail.section` /
`plugins.add.actions` / `settings.section.icon`）—— 那要插件中心先有分页签/详情段，属功能活，下一轮开单。

**服务面补一课**（`probe-service-parity.mjs`）：上游 `super(ctx, '<name>')` 共声明 **130** 个服务
（剔 fixtures），我们 provide **14** 个 —— 差 **122**。这不是「缺 bug」而是产品面取舍
（会话引擎 / 终端 / MCP / 子代理 / plan mode / workflow 都在缺口里），但它解释了 T-464～T-468
为什么全是一类现场。以后插件报「等某服务」，先跑这条命令确认上游有这个服务，再决定接不接。


## 14:0x T-468：插件读不到宿主的模型列表

老大「现在还是提供的不足，我看到插件自媒体工作台需要获取模型列表，然后拿不到我们的模型列表」。
查下去不是插件的问题，是我们**少给了一整面服务**：`dsh-media-desk` 照 dsh 的契约读
`ctx.get('llm').listProviders()/listModels()`（`host.js:315` 的 `models` 路由）和
`ctx.get('agentDefaultModel').currentSelection()`（`ai.js:30`），而 `HOST_PROVIDED_SERVICES` 里
没有 `llm` —— `ctx.get('llm')` 一直是 `undefined`，选择器就只能空着。

**修法**（[T-468](requirements/T-468.md)）：挂 vendor 的 `LlmRuntime`（`ctx.plugin`），
再注册一个宿主 adapter —— 目录面读 `<dataDir>/ai-provider/`（过滤停用 provider / 停用模型 /
缺 type / 缺 baseUrl / 缺密钥），HTTP 那一跳交给 Worker 的 `provider/complete`（密钥不出宿主，
插件进程拿不到）。provider 快照变了就 `handle.replace()` 原子换表，不用重开插件。

拍平成文本：`image` → `[图片]`、`tool-call` → `[调用工具 x]`；**不桥工具、不桥图片、不做真流式**
（`provider/complete` 一次性返回，当一整块 `text-delta` 发出去，协议合法）。

**验证**：`test:host-llm-adapter` **6/6**；`ci:checks` **121/121**（新增 1 套）；
dev 壳日志 `[extension] dsh-media-desk llm 服务：vendor LlmRuntime + 宿主 adapter`；
`GET /media-desk/models` 返回 7 个 provider（含各自模型）且 `default` 非空；
`POST /media-desk/chat` 实测 `modelOk=true`、`modelError=null`、`answer.engine=deepseek-flash`，
`answer.text` 是一句完整中文 —— 人在界面上能看到模型真的在说话。

> 中间误判过一次「模型出文为空」：探针从 chat 响应的顶层读 `reply`，而插件真正把文本放在
> `answer.text`（`host.js:152-165`），顶层 `reply` 恒空。教训记在 T-468 §7.1。

## 12:0x T-467：侧栏「插件市场」排第一

老大一句「插件市场我希望排序在第一」。查下去不是市场插件的 `order` 写错了，是**侧栏位置一直归插件说了算**：
`sidebar-plugin-items.tsx` 直接 `resolveList(entries)`，而它按插件声明的 `priority` 升序排 ——
media-desk 把市场挤到了第二。

**修法**（[T-467](requirements/T-467.md)）：新 `lib/extensions/sidebar-order.ts`，
官方市场那条在宿主侧固定提到最前（`isOfficialMarketId` 认 pluginId / pluginName，与 T-434 / T-464 同一把尺），
稳定排序保证其余条目一个字不动。

**验证**：`test:dsh-market-entry` **16/16**（+5 条排序用例）；`typecheck:web` 0 错；
dev 壳 `aside button` 顺序：`新对话 / 免费对话 / 插件市场 / 自媒体工作台 / 扩展`。

## 12:1x T-466：自媒体工作台「工作台加载失败：未授权」

老大截图 `自媒体工作台` 面板正文只有一行红字。先看是谁拒的：响应链上 IPC 层是 **200**，
是插件自己回 `401 {"error":"未授权"}`。

| 环节 | 结果 |
|---|---|
| 渲染层 `fetch('/media-desk/settings')` → `extension-js/http` | 桥 200 |
| `dispatchPluginHttp` 合成 req → 插件 `prefix /media-desk` 的 handler | 进到了 |
| 插件 `requestRejection(ctx, req)` → `connection.requestRejection({ headers })` | 回 **401** |

根因：上游那道门查两件事 —— Host/Origin 围栏（我们合成 req 时硬塞了 `host: 127.0.0.1`，过了）
和**浏览器登录 cookie**（`browser-auth.ts:366`，只认本进程激活时签发的 cookie）。这条请求是渲染层经 IPC
由宿主**代发**的，从来不是浏览器发的，也从来没签过 cookie ⇒ 第二道门必死。**是我们少了一档身份，不是插件的错。**

**修法**（[T-466](requirements/T-466.md)）：

- 新 `host-request-trust.ts`：`x-wishful-host-request` = 进程级随机 token（重启即换、不落盘）；
  `stampHostRequest()` **最后**盖章（渲染层传同名头盖不过），`trustHostRequests()` 把 `requestRejection`
  换成「带标记 ⇒ `undefined`，不带 ⇒ 原样转上游」。
- `extension-http.ts` 的 `createRequest` 盖章；`extension-vendor-services.ts` 在共享 connection 上打补丁。
- 第一版用的是「Proxy 包一层再 `provide`」—— **真机仍 401**：cordis 服务表里 `connection` 这个名字不归我们说了算，
  插件 `ctx.get('connection')` 拿到的还是原实例。改成打在实例自己身上（全进程就这一份，T-442）才生效。

**验证**：`test:host-request-trust` **4/4**（新）；`typecheck` 0 错。dev 壳重启到新 sidecar 后，
`/media-desk/settings` `/state` `/version` 三条全 **200**，面板出真实内容（「助手模型」「还有 13 个灵感 等你成稿」），
红字消失。**待老大**：判据 2、3。

## 11:2x T-465：市场「更多」菜单透明 + 已安装页卸载没反应

老大甩来两张图：菜单只剩文字、底下推荐语透出来；`dsh-chubby-whale` 点卸载没动静。
两件事**毫无关系**，各查各的：

| # | 根因 | 证据 |
|---|---|---|
| 菜单透明 | 我们 vendor 的 primitives 缺**组件级** token。`MenuSurface.module.css` 的 `.material` 读 `--dsw-menu-surface-fill` / `--dsw-menu-backdrop-filter`，而 `tokens.css` 只映射了 alias 那一层 ⇒ `background: var(<空>)` 整条作废 | 计算样式：`.material` `bg rgba(0,0,0,0)`；`document.styleSheets` 里命中该类名规则 **0 条**；token 体检 6 条「在用但算出来是空」；市场 `client.js` 对 `data-menu-material` `indexOf === -1`（不是它的锅） |
| 卸载失败 | 壳契约里 `desktopPnpm` 认 `remove`，但**从来没实现**：只往 stderr 回一句「卸载还没接到安装器」并判 `exitCode: 1`。市场只看 `exitCode`，于是表现成「点了没反应」 | `desktop-pnpm.ts:109` 自己写的注释；复现时市场只拿到 `done.exitCode=1`，插件仍在列表 |

**修法**（[T-465](requirements/T-465.md)）：

- `tokens.css` 一次补齐 6 条（含上游双写名字那条 `--dsw-alias-brand-primary-new-colorprimary-new-color`）；
  修后 `.material` `bg rgb(255,255,255)` + `radius 10px`，surface `shadow rgba(0,0,0,0.18) 0 12 32`，菜单项读到 `已屏蔽 / 高级 / 任务 / 导出日志`。
- `remove` 真接到 worker 的 `extension/remove`（那里已经把投影撤销、删目录、清 state/storage/密钥做全了，壳里再写一份只会分叉）；
  包名按 `extensionIdForSpec` 转 id，对不上就扫目录读 `extension.json.name` 兜底；**盘上没了才算卸掉**；成功后广播 `extension:state-changed`。
- 顺手修掉自己踩的坑：`remove` 分支早期版本没关 `stdout/stderr`，市场在 `done` 之后不再读 ⇒ 流程挂住（单测里表现为进程静默退出）。现在装/卸/拒收三路统一 `finally` 收尾。

**验证**：`test:desktop-pnpm` **13/13**（新增 4 条卸载用例，替掉原来那条「remove 必须被拒收」的旧契约）；
`typecheck` 0 错；`ci:checks` **119/119**。
**dev 壳实测（重启到新 sidecar 后）**：走完整 UI 路径卸 `dsh-chubby-whale` —— 页面已无它、「已安装」`(6)→(5)`、
市场 `GET /dsh-market/installed` 不再包含、盘上目录与 `extensions/package.json` 依赖、`node_modules/` 链接一并没了。
**待老大**：菜单人眼不再透、这算不算通过。

## 11:1x T-464：侧栏两扇门 —— 内置「DSH市场」给市场插件自己的入口让位

老大截图：左侧 `DSH市场` 与 `插件市场` 上下并排，「这就两份了」。查下去不是两个市场，是**一个市场的两扇门**：

| 入口 | 谁画的 | 点开 |
|---|---|---|
| `DSH市场` | 我们内置 `WorkspaceSidebar.tsx` `navItems`（T-432 的容器入口） | `PluginCenterDialog` 弹窗 |
| `插件市场` | 市场插件自己往 `sidebar.item` 注册 | `layout.main` 的 `dsh-market` 全页面板 |

dev 壳座位实测：`sidebar.item#10 pluginId=dshmarket panelId=dsh-market` + `layout.main#9 pluginId=dshmarket key=dsh-market`，两条配对着一个面板。

**修法**（[T-464](requirements/T-464.md)）：内置项改成**运行时判据**——`sidebar.item` 里有官方市场那条、且它没进 `crashedSeats`，就不放内置项；否则（没装 / 没启用 / client 半没起来 / 它的侧栏项崩了）内置入口自己回来，T-432 的一键安装与兜底仍在。

**验证**：`typecheck` 0 错；dev 壳 HMR 后侧栏含「插件市场/DSH市场」的按钮 **count=1**（只剩插件自己那条）；点击后 `activeKey` 落 `dsh-market` 并保持，主区出现 `dsh-market v1.80.0 … 发现 主题 收藏 已安装`。
**待老大**：停用市场插件后内置入口是否回来（判据 3/4）。

## 10:5x T-463：补上 `configForms` 服务 —— 但市场那行提示不会因此消失

老大贴的市场提示：「它按「locale」读取…插件客户端应该改成读那个——这是插件自身的问题，市场无法代改」。
先查这句话是谁写的：`src/`、sidecar、`dshmarket` 的 `lib`/`client`、`dsh-composer-plus` 自身——
当时全无此串（那台机器上市场还是 1.73.23）。

**市场升到 1.80.0 后找到了原文**（`dshmarket/lib/verify.js:847 findUnservedConfigNamespaces`，
文案在 `client/client.js:1068` 的 `checkConfigNamespaces`）。它的判据是**静态扫描**：
读每个已装插件的 client bundle，抽出 `configForms.get('<名字>')` 的名字，再拿
**profile 组合里的 loader 条目 id** 去比对；对不上就报这一行。`locale` 不是我们
任何一条 loader 条目 id（那是 dsh 官方桌面里 `dsh-client-locale` 的条目名），所以这行会一直亮——
**它量的是条目 id，不是服务**，我们渲染层补什么都不会让它消失。

反过来，**服务确实是我们缺的那一块**（真 bug，与那行提示无关）：

```js
inject: ['slots', 'sessions', 'locale', 'remote', 'remote.commands', 'configForms'],
languageForm: ctx.configForms.get('locale'),
```

官方 `@deepseek-ai/dsh-client-locale` 同样 `inject` 它并 `ctx.configForms.get(LOCALE_SETTINGS_NAMESPACE)` ——
`locale` 就是 dsh 语言表单的 id，插件借它是对的；「改成读 composer-plus」才是错的。
而 `sharedDshServices()` 一直只给 `locale / remote / remote.<ns> / uiConversation / inputTriggers / theme / sessions`，
门面（`client-host.ts`）又是「表里没有就拒」——插件一碰就整段 apply 被拒。

**修法**（详见 [T-463](requirements/T-463.md)）：新文件 `lib/plugins/dsh-config-forms.ts`，
`get(ns)` 永不返回 undefined；`locale` 那条接 `sharedDshLocale()`（快照 `{ value: { preference } }`，
`set/unset('preference')` 真写、非法值返回 `false`）；其它命名空间给惰性空表单（`value` undefined、
`set/unset` 返回 `false`，不抛）。同一份快照只广播一次（`preference|active` 去重）。

**验证**：新单测 `test:dsh-config-forms` 7/7；`ci:checks` 119/119；真机（dev 壳 5273）探到
`sharedDshServices()` 实值 = `configForms, inputTriggers, locale, remote, sessions, theme, uiConversation`，
`configForms.get('locale').getSnapshot()` = `{ value: { preference: 'system' } }`。
**不做**：不往 profile 里伪造一条 `locale` 条目 id 去消那行提示（那是骗市场，也是骗用户）。

## 21:1x T-462：市场「已安装」页空着 —— 门面登记没人补

市场判「装没装」只读 `extensions/package.json` 的 `dependencies` + `node_modules/<pkg>` 里的真包
（`dshmarket/lib/profile.js:56 readInstalled`）。而我们那份门面**只有一条** —— 写它的是 T-438 的安装投影，
**只在安装那一刻**补；装在 T-438 之前的那批（`dshmarket`、`dsh-todo`、`dsh-chubby-whale` …）从来没登记过，
T-460 的卸载又会摘掉，于是门面长期只剩「最后一次安装的那条」，市场里连「停止」按钮都不给。

真源（`extensions/<id>/extension.json`）与门面之间只有**单向**同步 —— 这是根因。

**修法**（详见 [T-462](requirements/T-462.md)）：启动对账补齐，两步分工

| 一半 | 做法 |
|---|---|
| 账（worker C#） | `ReconcileProfileRegistration()`：只补 `source.kind=registry` + `source.spec` + 真实包目录存在的条目；只写 `dependencies`，不覆盖用户改过的版本号 |
| 链接（TS） | `profile-links.ts` 的 `ensureProfileLinks()`：`symlinkSync(target, link, 'junction')` 补 `node_modules/<pkg>`，已有（含悬空）一律跳过，失败只 WARN |

否决「每次 `List()` 都写门面」（高频调用，会和市场的并发写打架）与「安装管线里补一遍了事」（老插件的账永远补不上）。

**验证**：dev 壳打开市场后 `extensions/node_modules` 补齐 7 条（`dsh-chubby-whale` / `dsh-composer-ease` /
`dsh-composer-plus` / `dsh-media-desk` / `dsh-plugin-image-workbench` / `dshmarket` / `@linxin666/dsh-client-ui-session-id`
全是 Junction），市场「已安装」页显示 **已安装 (6)**。人眼逐行验收待老大。

## 21:0x T-461：市场里「停止」停不掉 —— entry 补 `update`，状态改由宿主落盘并广播

老大两句：「侧栏还显示未启用的生图工坊」+「市场里两个已启用插件停不了」。同一病灶。

市场停用走的是 loader entry 的 `update`（`dshmarket/lib/themes.js:183`），我们给的 entry 只有只读字段：
没有 `update`、`fiber` 是构造时的快照。市场自己把结果记进 `.dsh-market/state.json` 的 `disabled[]`，
`log.ndjson` 两行并排看着特讽刺 —— `entry update failed — entry.update is not a function`，紧接着 `-> off ok=true`。
而宿主只认 `extensions.json`（T-457），于是侧栏座位照旧、插件照跑。

**修法**（详见 [T-461](requirements/T-461.md)）：

| 刀 | 做法 |
|---|---|
| entry 补写口 | `LoaderEntryView` 加 `update(patch)`；`options.disabled` 与 `fiber` 改 getter 实时问 `isActive` —— 市场回滚时读的就是它 |
| 宿主落盘 | `setExtensionEnabled`：只改 `enabled`，其余字段不动，写临时文件再 `rename`（与 C# 同一形状），文件坏了抛错**不覆盖** |
| 真启停 + 通知 | `extension-js-runtime` 注入 `setEnabled`：落盘 → `releaseRuntime`/`ensureRuntime` → 广播 `extension:state-changed`；渲染层收下重拉 store，侧栏入口当场消失 |

没注入 `setEnabled` 时 `update` **明确抛错**：以前那种「静默成功、实际没停」比报错更难查。

**验证**：`test:extension-loader-entries` **11/11**、`test:extension-enablement` **12/12**、`ci:checks` **117/117**、
行数门禁无标记 0。真机（市场点停止 → 侧栏消失 → `extensions.json` 变 false）待老大。

## 20:5x T-460：卸载不清投影 —— 悬空 junction 是「装了又卸」留下的尸体

查 `backlog` §六-1 那条「`dsh-progress-nudge` / `dsh-evokit` 目录缺失，原因未查」时撞见真 bug：
它们**根本不在 `extensions/` 下**，而是 `extensions/node_modules/` 里两条悬空 junction（`Test-Path` 为 True，
`<它>/package.json` 为 False），根 `package.json` 里还留着两条幽灵依赖。

真因是两处叠加：T-438 的投影（`install-projection.ts`）只加不减；卸载路径 `ExtensionManifestStore.Remove()`
只删 `extensions/<id>`，门面（根 `package.json` + `node_modules` junction）没人管。
而 dsh 市场的安装判定读的恰恰是这份门面 —— 它看到的是一具尸体。

**修法**（详见 [T-460](requirements/T-460.md)）：

| 刀 | 做法 |
|---|---|
| 卸载前 | `Remove()` 先读 manifest 拿包名 → `UnprojectFromProfile`：只删「确实是链接」的那一层，不递归进目标；删成了才摘 `dependencies` |
| 对账 | `List()` 每进程跑一次：链接目标**落在本仓 `extensions/` 下且已不存在** ⇒ 清。市场自己 pnpm 装的、checkout 的，目标不在这下面，一条不碰 |

**没在 TS 侧加对称的 unproject**：投影是安装流程最后一步、而且自己会抛 —— 它之前任何回滚时投影还没建，
加了就是死代码。

**验证**：现场两条脏数据被启动对账清掉；手造悬空 `dsh-probe-stale` 被清；手造**真实目录**
`dsh-probe-real` 重启后原封不动（「不误删」判据）。`build:worker` 0 警告、`ci:checks` **117/117**、行数门禁无标记 0。

## 20:3x T-459：插件（含市场本体）终于有更新通道

老大问「市场本身怎么更新」。三刀：

1. **记来源** —— 安装器一直在 `extension.json` 里写 `source{kind,spec}`，但宿主 normalizer 白名单把它整条丢了，
   渲染层从来没看见过。补透传 + 详情页来源徽章（`来源：dshmarket@1.73.23` / `来源未知（手动拷入）`）；
2. **检查更新** —— 新增 `lib/extensions/update-check.ts`（`packageNameOfSpec` / `updateSpecOf` / `compareVersions` /
   `decideUpdate` / `checkExtensionUpdate`）。**只有 `registry` 来源去查 npm `dist-tags.latest`**，
   `git` / `tarball` / `path` / 无 source 一律回 `unknown` 并给理由 —— 不编「已是最新」。`tests/update-check` 30 项；
3. **执行更新** —— 复用已经跑通的 `extension-js/install-from-spec`，不自建下载器；
   终态收 `:install-progress` 广播（按 `requestId` 过滤）。市场本体也是 registry 插件，同一条路。

**dev 实测**（CDP）：dshmarket 显来源 → 点「检查更新」→ `v1.73.23 → v1.78.0` + 「更新」按钮；
`dsh-todo`（手拷进来的）显「来源未知」且**不渲染按钮**。真点「更新」会换掉用户的插件版本，留给老大。

## 20:2x T-458：市场弹窗透明 —— dev 浅色下不复现，按「补 token + 宿主兜底不透明」收口

CDP 读数：弹窗根 `[role=dialog]` 背景为 `rgb(244,247,251)`（**不透明**），906 张卡里 painted 55 / transparent 145。
也就是说那条红框截图里的「透明」在 dev 浅色主题下测不出来。

不硬猜一个根因（工作流不放行），改成两层都堵：

- `tokens.css` 补上插件引用却没人定义的那批 `--dsw-*`（`--dsw-static-deepseek-400` 等 6 项）；
- 弹窗内容区与市场宿主自带 `bg-background` 兜底；
- `style-registry.ts` 新增 `HOST_RESERVED_TOKENS` —— 插件覆盖宿主保留 token 时**只告警不硬拦**。

验收判据里写明「待正式包真机看」，没把「dev 没复现」当成「已修」。[`T-458`](requirements/T-458.md) §七 有完整读数表。

## 19:5x T-457：没装过的插件也占座 —— 「有目录」不等于「已启用」

老大原话：「未启用的插件怎么也占用了插槽，只有安装并且启用的插件才可以」。

三处一起翻：

- `ExtensionStateStore.cs`：补登记改 `enabled: false`，并把 `ContainsKey` 提到 `GetOrCreateState` **之前**
  —— 原来的 `changed` 判断写在 `GetOrCreateState` 之后，恒为 false，永远不落盘；
- `extension-enablement.ts`：判据翻成**只有显式 `enabled === true` 才算启用**；
  **坏 JSON 例外**（读不出来按启用兜底，避免竞态把全量插件一起打死）；
- `tests/extension-enablement` 重写成 9 条，9/9 通过。

dev 实测：`extensions.json` 里 4 条新登记的都是 False，装载只剩启用中的三条（image-workbench / dsh-todo / dshmarket）。

## 19:4x T-456：一处原因不该糊满屏 —— 崩溃按「插件 × 座位」收敛

老大指着截图问：「页面显示崩了的好多，这个是之前的不知道你修复了没」。

红条是真的（`T-391` 的兜底在挡白屏，不是回归），问题在**同一个原因被画了 N 次**：
`dsh-composer-plus` 在 `message.bubble.tail` 和 composer 工具栏各注册了一串部件，
每个都因为 `useSession is not a function` 崩，于是每个都画一条红条、每个都打一条 ERROR，
一次启动 12+ 条。

**原先拟的方案被实测否掉了**：本打算「装之前算缺不缺服务，缺就不挂座位」。翻遍装了 client 半的 7 个插件，
`inject` 里写的全是平台表没有的 dsh 服务名 —— 连现在好用的生图工作台、dshmarket 也一样。
按它拦会把能用的插件一起打死。`inject` 是声明式依赖顺序，不等于「宿主必须供」。

**改成按「插件 × 座位」收敛**：

- `dsh-slot-names.ts` 新增 `crashedSeats` 账本，形状照 `unimplementedSlots`（`note` / `has` / `first` / `countFor` / `entries` / `forget` / `reset`）；
- `slot-outlet.tsx` 的 `renderEntry` 先查账：该插件在该座位已崩过，除「第一条崩掉的」以外一律不渲染，红条上写「共 N 个部件未加载」；
- `ErrorBoundary` 增可选 `onError`，传了就由调用方记账，自己不再 `console.error` —— 成片崩溃时日志只说一次；
- `client-host.ts` 在 `dispose` 与失败路径 `forget` 掉该插件的账，与 `unimplementedSlots.forget` 并列，否则重装后永远不再试。

**不假装修好了它**：`dsh-composer-plus` 确实需要本壳没有的 dsh 会话服务（`sessionQuery` / `sessionController`），
少几个按钮是它的真实状态。这一刀解决的是「糊满屏」，不是让它跑起来。

验证：`test:slot-registry` **21/21**（新增 2 条账本用例）、`typecheck` 三面 0、`ci:checks` **116/116**、文件行数门禁无标记 0。
真机人眼判据在 [`requirements/T-456.md`](requirements/T-456.md) §五 等老大。

## 13:2x T-454 刀 1：`list_global_dispatches` 分页，1MB 那次截断不再可能发生

老大拍板：「把分页搞起，避免被截断，然后其它按照你的推荐来登记」。

**先拆完手头那个红灯**：`client-plugin-boot.ts` 的拆分落定（267 行 + `client-plugin-routes.ts`），
`check-file-size` 回绿（无标记 0），才动 C#。

**刀 1 的做法**（详见 [T-454 §七](requirements/T-454.md)）：

| 层 | 改动 |
|---|---|
| `DbGlobalTaskDispatchTools.List` | 可选 `limit` / `offset`。**传了 `limit` 才回分页对象**（`dispatches` + `total` + 实际 `limit` + `offset`）；不传保持裸数组。四个过滤条件抽 `BuildFilter`，COUNT 与 SELECT 共用一份 WHERE。`limit` 硬夹到 500 |
| `AgentRuntimeGlobalTaskExecutor` | 模型入口不传 `limit` 时补 **50**；`limit: 0` 是「要全量」的显式逃逸口 |
| `GlobalTaskToolsProvider` | schema 加 `limit` / `offset`，描述里写清默认值、上限、翻页方式 |

**为什么不一刀子改成对象**：`db/global-task-dispatches-list` 的第二个调用方是渲染层任务板
（`task-board-store.ts:203-219` 按数组读，拿到对象会被 `Array.isArray` 静默换成空数组）。
旧测试也是按数组读的（`ResultArray`）。所以形状切换挂在「传没传 `limit`」这个显式信号上，
默认路径的行为一个字没变。

**刀 3 形态定案**（老大授权按推荐登记）：只新增 `get_project_status`，**不给
`list_global_tasks` 加 `summary: true`** —— 两套并存等于两套口径。按**项目**聚合，字段：
`stage` / `progress{done,total}` / `lastCommit`（读刀 2 的 `artifacts`）/ `activeDispatches` / `updatedAt`。
刀 2 / 4 仍待做。

**验证**：

| 项 | 结果 |
|---|---|
| `dotnet build`（测试项目连带 runtime） | 0 错 0 警 |
| 新增 `RunDispatchPagingSuite` | 120 条造数 / 10 条断言全过（旧形状 120 条、`total=120`、`offset` 跳过最新行、`limit` 夹到 500） |
| `npm test` | **160/160**（SessionTaskCascade 261 断言） |
| `npm run typecheck` | exit 0 |

## 10:1x T-452 遗留：`client-plugin-boot.ts` 拆分清掉文件体量红灯

T-452 加完「宿主判归属」的转发辅助，把 `client-plugin-boot.ts` 顶到 508 行，
`node scripts/check-file-size.mjs` 从迭代 9 收尾的全绿变成「无标记 1」红。

**拆法（逻辑等价，不改行为）**：把与「启动时装插件」不同一件事的两块 handler 搬到
`src/renderer/src/lib/extensions/client-plugin-routes.ts` —— 它们读的是宿主路由表，
不在启动编排的职责里：

| 搬走的 | 留下的 |
|---|---|
| 路由表缓存与叫醒冷却、`requestBody`、`forwardToHost`、`fallbackRouteOwner`、`createPluginRouteHandler`、`createConnectionRouteHandler`、`base64ToBytes` | 安装线 `runInstallAndWait`、市场目录、宿主座位装配、`startClientPluginLoading` / `runClientPluginBoot` |

两边无反向依赖（新文件只 import `ipcClient` / `extension-store` / 路由匹配与类型），
不存在循环引用，也没有新增中间层。

**验证**：`check-file-size` → 超行 66 / 豁免 60 / 待拆分 6 / **无标记 0**（exit 0）；
`npm run typecheck` 三面全过；`npm test -- --ts-only` **115/115**。

**顺带改的文档坐标**（拆分后旧行号全部失效）：`backlog.md` / `plan.md` / 本文件里
a 条（T-444）的 `client-plugin-boot.ts:246`、`:438-440` → `client-plugin-routes.ts:204`、
`client-plugin-boot.ts:197-200`；`backlog.md` §2.1 那处「再单独立单（T-453）」是笔误，
T-453 已给了 f 条，改为「用下一个可用号」。

---

## 09:5x 三条真 bug 立单（T-453 / T-454 / T-455），a 条查出来早修好了

老大一句「真 bug 已经登记成需求文档了么」点到痛处：上一轮我只在 `backlog.md` 里列了张表，
没按模板立单。登记不是列清单 —— 需求单必须六节齐备（现象 / 根因 / 影响面 / 修法 / 验收判据 / 不做什么），
否则下一个人拿到的只是一句「以后要修」的备注。

**立单时先查历史单，救了三条里的两条**：

| 原记项 | 查证结果 |
|---|---|
| a 宿主路由没兜住插件 `/api` 子路径 | **已被 T-444 修掉**。`client-plugin-routes.ts:204` 的 `createConnectionRouteHandler` 就是干这个的，`client-plugin-boot.ts:197-200` 挂在 `/api/*` 最后一遭；T-444 真机三判据 2026-11-20 全过。**不立单，在台账里标已阴** |
| d 插件压缩会话 no-op | **链路早随主仓 S-292「删命令」删除**，本仓全 src 零命中 |
| b 微信重复投递 | 老大口径：不处理 |

剩下三条才是真的欠账：

| 单号 | 项 | 根因取证程度 |
|---|---|---|
| T-453 | `uiConversation` 桩被门面误判成 Cordis Context | **已定位到行**。`dsh-ui-conversation.ts:30-47` 的 Proxy 对所有属性返回函数，恰好凑齐 `guard.ts:129-137` 的三件套判定；dev 日志 2026-11-20 共 3 处同一句实证 |
| T-454 | 全局任务无单一事实源 | 四项逐条定位（`:53` 只拼排序无 LIMIT、`:17-18` 无产出物列等）；刀 3 聚合视图形态必须老大先拍，不自己发明 |
| T-455 | `DbCronTools.List` 偶发 `ObjectDisposed_Generic` | **未定位**。已排除「旧 DbService 被换」（`DbService` 无状态、Query 每次新建连接）；候选假设与取证手段写进单里，**不编根因** |

**一条要记住的教训**：台账里写「待开单」不等于「真没修」。
不查历史单就开工，第一天就会把 T-444 的活重做一遍。

## 21:4x T-452 市场目录「carried no data」：归属改由有表的那一侧判

老大装上正式包 2.0.4、装好官方市场，界面渲染出来了，目录却报
`the catalog response carried no data`。dev 里同一个插件、同一份 `client.js` 是好的。

**先纠一个自己给自己挖的坑**：一开始拿「正式包日志里没有 `注册路由`」当「路由没注册」的证据，
推了两轮。真相是正式包 `logLevel = error`，`src/host/lib/logger.ts` 的 `writeLog` 把 `logInfo`
全过滤掉了 —— **没有日志不等于没有注册**。能落盘的 `[INFO] [worker] [sidecar]` 是 sidecar 的
stderr 桥，绕过了级别过滤。

**根因**：渲染层把归属判定押在「先读一张跨进程的运行时路由表」（`pluginRouteTable()` →
`extension-js/routes`）。这张表是 host 半 apply 完才有的副产物，读它有四种失败方式，每种都静默
退化成「没人认领 ⇒ 透传」：表没热 / 读表 IPC 失败被 `catch` 吞 / 空表缓存 1s + 叫醒冷却 10s /
判空后只剩 `fallbackRouteOwner`（而 `dshmarket` ↔ `dsh-market` 对不上）。一透传，请求就落到静态
兜底：`index.html` 冒充 200 JSON，市场 `.json()` 拿到 `{}`，`registry === undefined` —— 正是那句
`carried no data`（上游 `dshmarket/client/client.js:7463-7472`）。

**改法**：归属交给**有表的那一侧**判。宿主侧 `dispatchPluginHttp` 早就不传 `extensionId` 时会扫
全部已注册路由，没人认领才回 `notFound` —— 渲染层只要把请求转过去、把 `notFound` 透传即可。
另加 `looksLikePluginPath`（第一段含连字符）兜住静态资源，宁可漏判退化成旧行为，也不误判成
「每个静态请求都拖一次 IPC」。`client-plugin-boot.ts` 里顺手把重复的转发代码抽成 `forwardToHost()`。

**顺带两处日志改走 stderr**：`registerPluginHttpRoute` 与「host 半注册了 N 条路由」原来用
`logInfo('main')`，在正式包里等于不存在；「零路由」以前一声不咕，与「本来就没路由」长得一模一样，
而它正是目录永远空的直接前兆 —— 现在两种结局都出声。

**验证**：

| 项 | 结果 |
| --- | --- |
| `npm run test:dsh-plugin-route-match` | 14/14（新增，`tests/dsh-plugin-route-match`） |
| `npm run typecheck` | exit 0（node / web / test） |
| `npm test -- --ts-only` | 115/115 |
| 宿主侧落盘 | dev 启动有 52 条 `[extension] dshmarket 注册路由 exact /dsh-market/*` |
| dev 真机 | 侧栏「DSH市场」→ 目录出来，**第 1 / 509 页，每页 24 条** |

**一条可复用的取证手法**：WebView2 窗口的 `DesktopScreenshot` 拿到的是花屏，验 UI 只能走 CDP ——
dev 壳把调试端口开在 **9334**，`/json/list` 取 `webSocketDebuggerUrl`，再发 `Runtime.evaluate`。
**坑**：别在页面上下文直接 `fetch('/dsh-market/registry')`，插件路由垫片 `createDshHostFetch` 只注入
插件闭包、不 patch 全局，那样拿到 `200 text/html` 是正常现象而不是复现。

**没验的**：正式包本身还没重出包装机（要等这一轮整体收尾出包）。

## 14:5x T-454 刀 2：dispatch 加 artifacts，产出物不再只能靠一句「我做完了」

`global_task_dispatches` 加了 `artifacts`（TEXT，JSON 数组文本）。老库由 `EnsureColumn` 补列，
老行留 NULL —— 不回填，一个空答案就是当时唯一诚实的答案。

**存文本不存结构体**：这一列写什么由目标会话决定（commit / 文件路径 / 实核结论都在用），
我们不做语义解释，只保证读的人能 `JSON.parse`。与 `global_tasks.tags` 同一种存法，库里不长出第二套规矩。

**写入要校验**：`Create` 与 `Update` 都过 `ValidateArtifacts`，非 JSON 数组当场拒掉。
宁可让调用方看见一句错误，也不要在库里留一段谁也解析不了、日后还得回头猜的文本。
`patch.artifacts = null` 是明确的「清空」，与「没传」区分开。

**只在任务派活表加列**：`global_message_dispatches`（S-279 的普通消息派活）不动，
`MapGlobalMessageDispatch` 也不读这一列 —— 那张表没有它，硬读会抛。

**踩坑（写进单里了）**：wire 序列化开着「null 不写字段」，空 `artifacts` 在 `get` 回包里根本没有这个 key，
测试第一次用 `GetProperty` 直接 `KeyNotFound` 崩。改用 `TryGetProperty`，这不是丢列，是这一行诚实的「没有」。

**验证**：`dotnet build` 0 错 0 警；SessionTaskCascade 274 条断言（新增 `Program.Artifacts.cs` 9 条）；
`npm run ci:checks` 116/116。

## 14:5x T-453：门面不再把 uiConversation 桩当成 Cordis Context

`dsh-composer-plus` 装得上却激活不了，dev 日志里三处同一句
`服务 "uiConversation" 返回了一个 Cordis Context`。

**根因**：`guard.ts` 的 `looksLikeContext` 拿 `plugin` / `provide` / `get` 三件套判真假；
`dsh-ui-conversation.ts` 返回的 Proxy「访问任何成员都当场抛」，恰好对这三个属性都返回函数 →
三件套齐 → 判成真 Context → 拒绝。桩自己长得像它要冒充的东西，那是我们的桩，不是插件的错。

**改法**：桩挂一个 `Symbol.for('wishful.dsh-stub')` 标记（用 `for` 而不是 `Symbol()`，HMR 重新求值后
新旧实例同键），`guard` 先认标记再判三件套；拒绝文案改成说清「拦的是宿主 Context」并给出误报自查方向。

**验证**：`npm run test:ui-conversation-stub` 5/5；`npm run ci:checks` 116/116。
**待真机**：dev 起壳看日志，不再出现那句拒绝。

## 15:1x T-454 刀 3：`get_project_status`，进度不再靠印象拼

新增只读工具 `get_project_status`（`db/project-status-get`）。**没有**给 `list_global_tasks` 加
`summary: true` —— 两套并存等于两套口径，以后没人说得清该读哪个（这条 11-21 就定过，实施时没改）。

按**项目**聚合五个字段：`progress{done,total}`、`stage`、`last_commit`、`active_dispatches`、`updated_at`，
wire 用 snake_case（与库里其它 DTO 一致）。

**几条写死的口径**：

- `done` 只认 `completed` 与 `completed_implicit`；取消、失败、阻塞都不算做完 —— 宁可让进度条停着。
- 零派单的项目 `stage` 是 `null`，**不编「未开始」**。
- `last_commit` 只认产出物里 `kind=commit`，且不跨项目借；脏数据解析失败跳过，不让整次查询失败。
- 聚合口径只放在 DB 层一份，executor 只转发 —— 这里算一遍、渲染层再算一遍，就是下一个对不上的事故。

**验证**：`dotnet build` 0 错 0 警；新增 `Program.ProjectStatus.cs` 18 条断言（造 5 条本项目 + 1 条隔壁项目，
逐项对账数字：done=2 / total=5 / stage 取在跑的那件 / last_commit=bbb222 而非隔壁的 ccc333）；
SessionTaskCascade **297** 条断言全过。

## 15:2x T-454 刀 4：压缩前落一份进度快照，压缩后不靠记忆

`ContextCompression.CompactAsync` 在压缩前调用一次 `ProjectProgressSnapshot.TryWriteAndAnchor(sessionId)`：

- 文件写到 `<项目工作目录>/.wishful-work/notes/progress-snapshot.md`（路径固定，不看摘要也找得到）；
- 压缩摘要正文里多一段【项目进度快照 · projectId】：阶段 + 进度 + 最后 commit + **文件路径**，
  只带「到哪一步 + 去哪读」，不把整份快照塞回上下文。

**三条硬约束**：①绝不抛（写盘失败只 warn，压缩照走）②非项目会话与 SSH 远端项目直接跳过
（前者没有项目进度可言，后者写本地盘没人会读）③不自动建库（no-arg `EnsureInitialized()`，
库没初始化就跳过，免得纯逻辑测试凭空冒出用户数据目录）。

**口径不重算**：快照直接调刀 3 的 `DbProjectStatusTools.Get`。

**验证**：`dotnet build` 0 错 0 警；`Program.ProgressSnapshot.cs` 19 条断言；
SessionTaskCascade **316** 条全过；压缩链路动了就必须复跑 `CompactionSnapshotRegressionTests` ——
278 条断言全过（直接跑 exe exit 0；`dotnet run` 那个 exit=1 是 PowerShell 把 stderr 的 WARN
当 NativeCommandError 的假象，别被它骗）。

## 15:4x T-455：那两行日志根本不是人话，是资源键

取证结论先摆这儿：`ObjectDisposed_Generic` 不是消息，是 `ObjectDisposedException` 的资源键；
`ObjectDisposed_ObjectName_Name, SQLitePCL.sqlite3` 是带 ObjectName 那条资源键的展开。
AOT 打包把 CoreLib 的本地化资源裁掉，`ex.Message` 就只剩键名 —— 所以这条日志**照着也查不出东西**。

排除面收紧（全部可复核）：`src/**` 里 `new SqliteConnection` 只有 `DbService.cs:26` 一处、
所有 `Query/Execute/Exists` 都是 `using var conn`、`ExecuteReader` 的 8 个调用点全部 `using`、
全仓 `ClearPool` 调用 0 次、`Initialize` 全程在 `InitLock` 内。

新增并发压测（`Program.ConcurrencyStress.cs`，子模式 `--stress-dispose`）：16 路 `cron-list` +
4 路 `Update` 同库打 3 秒 → `reads=10046 writes=1724 disposed=0 failures=0`。
日常并发竞争不复发，假设 A 的触发条件不在并发而在进程生命周期边界。

新增诊断点 `WorkerLog.ErrorException`：`type=` + `message=` + `innerMessage=` 链 + `stack:`，
不强依赖本地化资源；消息长得像资源键时标 `[resource-key]`。
`DbCronTools.List` 的 catch 改用它。`Program.Diagnostics.cs` 7 条断言钉住这个形状。

**没做**：没关连接池（`Pooling=False`）。压测 10k+ 读 0 复发，为一个 P3 偶发拿全仓每次查询
建连的代价去换一个未证实的假设，不值。根因仍开放（最可能是退/重启窗口 B），
等一次真实复现的堆栈来收口。Cron 回归全量 50 条 parent checks 过。
