# t3-iter-8 变更日志

> 本迭代从 2026-11-17 起。此前的日志在 [`../t3-iter-7/changelog.md`](../t3-iter-7/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

## 18:4x 迭代收尾：版本 2.0.3、两份台账回填、门禁 103/103

**版本号 `2.0.2` → `2.0.3`（六处位置）**：`package.json`、`package-lock.json`（顶层与
`packages[""].version` 两处）、`src/tauri/Cargo.toml`、`src/tauri/Cargo.lock`（只改
`name = "wishful-work"` 下一行）、`src/tauri/tauri.conf.json`、`src/tauri/nsis/installer.nsi`
（`!define VERSION` / `VERSIONWITHBUILD`）。

踩过的坑记一笔：先用 PowerShell 全文件 `Replace('2.0.2','2.0.3')` 批量改，**误伤依赖版本**
（`Cargo.lock` 里 `thiserror 2.0.21` → `2.0.31` 等 29 行、`package-lock.json` 10 行）；
`git checkout --` 两个 lock 后用 node 精确改。另一次门禁红在「守卫:版本号」——
`dist-renderer` 里还写着 `2.0.2`，重跑 `npm run build:frontend:tauri` 后 103/103 全绿。

**台账回填**：

- 能力账 `platform-ledger/detail/03-terminal-pty.md` 追加「pty 的生命周期不只归终端」——
  sidecar 空闲回收时挂在它身上的 pty 陪葬（T-380）、重连后状态不回灌就出幽灵选项卡（T-378）；
  回收决策与状态重同步属于「壳 ↔ sidecar」协议，号脉在 `09`。
- 能力账 `platform-ledger/overview.md` 的「最后核对」从 `2026-11-17`（t3-iter-7）更到
  `2026-11-19`（t3-iter-8）。
- 验收账 `manual-verification.md` 新增两条：**A 节**「内置浏览器的设备栏不被页面盖住」
  （T-417，👁）、**E 节**「复用面板时回执的 `load=` 不许冒充 `loaded`」（T-410 §11.6，🤖，
  已标 `✅ dev 2026-11-19`）；总览表 A 4→5、E 2→3、合计 22→24（人眼 16→17）。
- `docs/PROGRESS.md` 的 t3 表补上 t3-iter-8 整行。

**移交下一迭代**（本迭代不开工，已在各自需求文档里留痕）：

- T-410：「挂起导航时给上一帧」要壳在 `on_navigation` 记 per-pane `inFlight` 并透出到
  `pane:nav-state`；「进程全灭」未定位；端到端 Rust → bridge → handler 未验。
- T-373：全局快捷键钩子车道的手按验证。T-398：`/` 与 `@` 候选弹层的真机验收（刀 A+B+C+D 已落地）。
- T-417：判据 2/5/6（切 iPad 是否真生效、正式包同效）待真机。

探针 `scripts/probes/t410b-pane-loading.js` 随本轮入库（钉住「挂起期间收不到
`did-start-loading`」这个事实，下一次修壳时直接拿它复核）。

**未跟踪遗留（本轮不裁定）**：根目录 `pnpm-lock.yaml` / `pnpm-workspace.yaml`（11-18 有人拿 pnpm
试过，前者 281 KB，后者是 `allowBuilds` 真配置）。仓库仍以 npm 为准、文档里也没提 pnpm，
所以本轮既不删也不提交 —— 下次定下包管理器再一并处理。

---

## 18:3x T-410 续：「假图」两版都想拦，两版都会谎报 —— 回退，认清是壳的缺口

截图卡死（120s 无回执）早修完了，剩下的是「面板复用 ⇒ `load=unknown` ⇒ 照样给上一帧」。
本轮试了两版，都被真机打回来：

- **问 store 的 `browserLoading`**：`t410b-shot-hook.js` 实测挂起导航期间
  `storeLoadingDuringNav: false`（工具自己建的 detached pane 没有 `BrowserPanel` 挂监听器），
  照它判会把「还在加载」说成 `loaded` —— 比 `unknown` 更糟。
- **问 shim 自记的 `isPaneLoading()`**：`t410b-pane-loading.js` 实测挂起期间一律 `false`，
  `did-start-loading` 到 **5130ms** 才来（壳的它来自 Tauri `on_page_load(Started)`，
  `pane/create.rs:136-139`，TCP SYN 无应答根本走不到那个回调）。

两版全部回退（`api-shim.js` / `browser-native-ui.ts` 无残留 diff），回执维持 `load=unknown`：不冒充。
真修要壳在 `on_navigation` 记 per-pane `inFlight` 并透出到 `pane:nav-state`，留下一迭代。
细节与探针时间线在 `T-410.md` §11.6。顺带把 `t410b-shot-hook.js` 的取证修了 ——
它原来只取字符串 `content`，数组形态全被抹成 null，`load=` 一直没被看见。

---

## 18:2x T-410 续：「C 类地址」其实从未发出过导航，截图卡死是队列无超时

用户现场图里面板写着 `Invalid browser URL: localhost:5273 (-10)` —— 那句文案在
`browser-access.ts`，那张错误页是我们自己画的。§十 把这类地址归成
「端口活着、页面不 finish」，完全错了。

**断点一（URL 归一化）**：`/^[a-z][a-z0-9+.-]*:/` 把 `localhost` 当协议名 ⇒ 不补 `https://`
⇒ `new URL().hostname` 空串 ⇒ `getBrowserAccessDecision` 判非法 ⇒ `blockNavigation(code:-10)`。

改法**收窄过一轮**：第一版我写成「协议名白名单 + 按内网段/单段主机名猜 http」，用户当场拦下
—— 主仓本来就有本地路径的处理（`localPathToFileUrl`），别自己再发明一套、也别补过头；
他以前踩过「agent 给本地静态 html 地址被强行补成 http://」的新 bug。现在是五档：
① 写了 `scheme://` 原样；② **裸本地路径 → 复用主仓 `localPathToFileUrl`**；
③ `about:` / `data:` / `file:` 不带 `//` 的原样；④ `host:port`（冒号后是数字才是判据）→ 补 scheme，
**只回环用 http，其余维持 https 默认**；⑤ 其余不变。access 判定入口先归一化。

**断点二（队列无超时）**：`waitForNativePane` 里的 `await isPaneReady()` 走的是无超时 `__send`，
它不返回时那个 `while` 永不迭代，3s deadline 一次都没被检查过 ⇒ 工具调用永不结束（截图卡死、
进程最后没了）。四处已改：`__send` 默认 20s 超时（改走 `__sendTimed`，超时拔队头让队列前进）、
`isPaneReady` 单独 1.5s、renderer 侧 `Promise.race(…, 1500ms)` 两道保险。

**真机实测**（dev 壳 CDP 9334）：

| 输入 | 回车后 | 错误页 |
| --- | --- | --- |
| `localhost:5273` | `http://localhost:5273` | 无（不再 `Invalid browser URL`，也不再「页面加载失败」） |
| `baidu.com` | `https://www.baidu.com/` | 无（公网仍补 https） |
| `D:\…\t410-local.html` | `file:///D:/…/t410-local.html` | 无（裸路径没被补成 `https://D:\…`） |

探针：`scripts/probes/t410b-url-normalize.js`（三条地址矩阵）、`t410b-shot-hook.js`（三状态截图计时）。
本地页是否真的渲染出来（而不是错误页）要人眼，标签页标题读不到原生子窗口 —— 标 ⬜。

**「截图卡死」的实锤（用户提醒后补）**：dev 日志里有一条现成的
`17:31:40 WARN reverse request timeout id=8 method=browser/tool-request limit=120s` ——
卡死量级是 **120 秒**，而且 bridge 自己那层 60s 的错误响应也没发出去
（走同一个 `bridge_invoke`，一起挂了）。链条：pane 命令永不回执 ⇒ `__chain` 停住 ⇒
`waitForNativePane` 的 await 不返回 ⇒ handler 永不 settle。
修复后真机三状态计时：正常页 **201ms** 成功 / TCP 挂起地址 **227ms** «成功» /
右栏收起（pane 0×0）**59ms** 报错 —— 一次没挂。

但 227ms 那条拿到的是上一帧（面板已存在 ⇒ `load=unknown`，只拦 `timeout`）—— 假图，
与卡死是两件事，**未修**，已列在 T-410 §11.5 待办。

---

## 18:0x T-417 落地：设备面板改成工具栏第二行，pane 自己让位

**用户问「dev 里还是有遮挡」—— 因为 T-417 之前只登记、未开工。现在开工。**

**一、选 A 的第二种写法。** `BrowserPanel` 外层是 `flex h-full flex-col`：工具栏 → loading bar →
`relative min-h-0 flex-1`（`<webview>`）。只要让工具栏自己变高，pane 容器就被顶下去，
壳同步 `set_bounds` —— 第二行内容天然落在原生窗口矩形之外，不需要碰原生层，也不碰 z-index。

**二、改了什么。** `browser-device-picker.tsx`：拆掉 `Popover`/`PopoverContent`，
入口只留一个按钮（`aria-expanded`，展开态由工具栏持有），新增 `BrowserDeviceBar` ——
28px 一行横向排开 5 个模式 + 两个尺寸输入 + 范围提示（`overflow-x-auto` 兼顾窄面板）；
`browser-toolbar.tsx` 外层改成 `flex shrink-0 flex-col`。

**三、实测（dev，CDP 9334，`scripts/probes/t417-device-bar.js`）。** 工具栏 80–145（高 65），
第一行 80–116，第二行 116–144，pane 容器 top 从 117 → **145**（下移 28px），
**第二行 ∩ pane 重叠高度 = 0** ⇒ 判据 3 通过。判据 2（点 iPad 真切）、5（回归面）、
6（正式包）待真机点一轮。`typecheck:web` 干净。

---

## 17:5x T-410 §10.8 现场口径修正 + 甲/乙 落地：超时不再截旧图

**一、用户澄清现场。** 第三现场的地址是 `localhost:5273` 这类 —— **端口活着、有应答、但页面出不来**。
我此前实测的两组（DNS 立即失败、不可路由 TCP 挂起）都不是这一类，所以 §10.2 那句
「加载失败/加载中都不是卡住的充足条件」只能说成「A、B 两类不是」；C 类没被排除，
且它恰好是「一直卡住」最像的一类（`did-start-loading` 到了、`did-stop-loading` 永远不到）。

**二、C 类我这台测不了。** `<webview>` 不是 DOM 元素了（T-402 之后是原生 WebView2 子窗口 `wv-*`）：
`querySelector` 返回 null，`/json/list` 只有一个主窗口 page，`capturePage()` 只是 shim 把
`pane:capture` 发下去，ref 只在 React 组件内部。⇒ 必须 dev 壳里的 agent 实跑。

**三、拍不拍板都先改的理由。** A/B/C 三类的错法完全相同：超时后仍然截，截到的是上一帧，
却当成本次结果返回（实测三次指纹完全相同 `608fbc04`，而 `getURL()` 已换）。
- 甲：`waitForLoad` 返回 `BrowserLoadOutcome`，`executeBrowserScreenshot` 见 `timeout` 就**不截**，
  报「页面在 30s 内没有加载完成，截图已取消」；复用已有面板时给 `unknown`，不冒充 `loaded`；
- 乙：截成功的回执追加 `capturedAt: <ISO> (load=<outcome>)`。
其它调用点忽略返回值，goto / 取 DOM / 跑脚本行为不变。

**四、验证。** `typecheck:web` 干净。判据 1（C 类真报错）/ 2（正常页回执带 capturedAt）
要 dev 壳里 agent 实跑，已标 ⬜，没写「通过」。新增探针
`scripts/probes/pane-shot-local-port.js` 存档（它的前置在当前架构下不成立，不作为判据）。

---

## 17:45 T-419 落地：扩展工具执行器有两份同名类，实际跑的一直是旧的那份

**一、怎么发现的。** 收 T-414 的尾时想给 `dsh-fs` 补 cwd，结果发现 `new` 那个 `IsRuntimeToolAsync`
永远不执行—— `Select-String` 全仓看引用，两个调用点（`ToolDispatchRouter.cs:302`、
`AgentRuntimeUseCapabilityExecutor.cs:374`）都在 `namespace WishfulClaw.Agent` 里，
而两个同名类分属 `WishfulClaw.Agent` 与 `WishfulClaw.Agent.Modules.Extensions`，
C# 先解析同命名空间。没有 `using ...Modules.Extensions` 的文件根本看不见完整版。

**二、代价。** （1）T-414 里「manifest 未命中不等于工具不存在，去问宿主 `extension-js/list-tools`」
这条分支从没执行过 —— dsh（Cordis）插件的工具全在 apply 里注册、manifest 无条目，
走的既然是简化版就一直发 `execute-js-tool`；（2）`CreateJavaScriptToolRequest` 不带 `cwd`，
`dsh-tool-fs` 的 `sessionCwd()` 拿 `undefined`，相对路径实测报 `reading 'cwd'`（绝对路径能过，所以一直没露）。

**三、改动。** 删旧文件；完整版 `context` 从 `WorkerRequestContext` 放宽到 `IWorkerRequestContext`
（`AgentRuntimeReverseRequests.RequestAsync` 收的就是它，收窄类型正是旧版能编译、这份不能的原因）；
`ExecuteAsync` 新增 `workingFolder` 并写进请求体 `cwd`；两个调用点补 `using` + 传参。

**四、链路逐跳核对。** `request.cwd` → `reverse.rs:534` `extension:execute-js-tool`
写死映射 `extension-js/call-tool`、**整份透传** → `extension-js-handlers.ts:148`
`readString(record,'cwd',…)` → `callTool(cwd)` → `createExec(cwd)` → `agent.session.header.cwd`。

**五、验证。** `dotnet build` **0 警告 0 错误**；全仓只剩一份类；`ci:checks` **103/103**；
`check-file-size` / `check-mojibake` 干净。判据 3~6（相对路径真读、绝对路径不回归、
manifest 未命中转发）必须由 **dev 壳里的 agent 实跑**触发，我这里给不了，已标 ⬜。

---

## 17:15 T-418 落地：卡片单位是插件，不是条目 —— T-403 把单位写错了一级

**一、用户说的。** 「550C 不是一个插件么，怎么外观那里给了那么多卡片给它，理论上是一个卡片」；
「不能为插件单独去处理，这个地方是统一的处理方式」；「多块也是一个卡片，中间用分隔线」。

**二、错在哪。** T-403 的 `cardEntries` 是**按条目**套壳：`settings.general.item` 上
550C 注册了 6 条，于是变成 6 张长得一样但各自独立的卡；而 T-401 的锚点本来就是
「每插件第一条」，一条一卡时只有第一张带锚点，右侧目录因此只认识其中一块。
同一个错误的两个面。

**三、改法（无插件名判断）。** `SlotOutlet` 在 `cardEntries` 下先按 `pluginId` 分组，
一组一张卡；组内多条走 `divide-y divide-border/60` + 每块 `py-3`（首块 `pt-0`、末块 `pb-0`），
单条不加 divide；锚点 id 挂到卡片上，组内条目不再自己包壳（`renderEntry(..., withAnchor=false)`）。

**四、实测（dev，CDP 9334）。** 六块全部命中 `#sec-slot-settings-general-item-3`，
`children=6`、`class` 含 `divide-y`、卡壳仍是
`rounded-xl border border-border/60 bg-card/40 p-4`；`typecheck:web` 干净、
`test:slot-registry` 17/17。`Page.captureScreenshot` 抓图确认：一张卡从「550C 开机动画」
包到「开机音乐」，块间细分隔线，外框只有一圈。

---

## 16:58 T-410 第三现场实测：卡住的不是截图，是「等到超时之后给你一张旧图」

**一、用户报的。** 访问不存在的地址 → 让 agent 截图 → 一直卡住 → 过一阵进程消失。

**二、本机复现结果。** 三次直调 `capturePage()`（和工具链同一条 `pane:capture`）
全是 ok：DNS 立即失败的 `.invalid` 错误页 90ms；不可路由地址（TCP 挂到超时、页面在加载中）
101ms；再跑一次 71~85ms。壳日志进出一应俱全。
⇒ **「加载失败」与「加载中」都不是卡住的充分条件**，护栏 A 之外本机没有第二条必挂路径。

**三、但抓到了一件真事：截图会给旧帧。** 三次截图的 `toDataURL()` 指纹（FNV-1a）
**完全相同**（`608fbc04` / 106242 字节），而 `getURL()` 已经从 `example.com` 变成黑洞地址、
又等了 6 秒 —— 新页面首次呈现前，compositor 里还是旧帧。
对 agent 来说这比报错更坏：它会把上一张成功的图当成本次结果去判断。

**四、为什么工具链不拦。** `waitForLoad(…, 30000)` 超时是 **resolve** 不是 reject
（注释的取舍：抛出去会让慢加载变成工具失败），于是最坏叠加
`10s 等面板 + 30s 等加载 + 3s 等 pane + 10s shim` = 53s。
用户体感的「一直卡住」在时间量级上对得上这条链。

**五、那次「进程消失」不是崩溃。** 取证：`壳退出（3221225786）`，即 `0xC000013A`
`STATUS_CONTROL_C_EXIT`；P0 事件日志窗口干净（无 `0xc0000005` / WER）；
直接原因是起 dev 的那个 Terminal 会话已被关掉。这条写进 §10.5，防止后来人把它误算成 R1 复现。

**六、候选修复（未开工）。** 甲：`waitForLoad` 超时后不截图、直接报「页面没加载完，截图已取消」；
乙：回执带 `capturedAt` + `liveUrl` 让模型自己判新旧。倾向甲 + 乙，都得先跟用户确认取舍。

---

## 16:46 T-417 登记：设备模式面板压不住的是原生窗口，不是 z-index

**一、现象。** 内置浏览器右上角点「设备模式」（PC / iPhone / Pixel / iPad / 自定义），
面板会打开，但被页面内容压住，只剩边缘一条，看不见也点不到。

**二、定位。** 面板是 Radix Popover（`ui/popover.tsx:27` 的 `z-50`、portal 到 `body`），
浏览器主体是 `<webview>` —— 壳里映射成**原生 WebView2 子窗口**（T-402 的 `wv-*`）。
两者不在同一个坐标系，`z-index` 调到多少都压不过去；所以这不是「层级不够高」，
是「换了一层平面」。同 T-399 那次「片头晚于主页」的错觉结构。

**三、候选与禁区。** 倾向「躲开」（面板偏出 webview 矩形，或干脆做成工具条内联一条）；
明确不做「弹层期间把 pane 缩成 0」（T-410 已把零尺寸定性为不可用态），
也不打算靠调 `z-index` 收工。

**四、状态。** 🆕 已登记未开工，未改任何代码。判据 1~6，其中判据 3 用
「面板矩形 ∩ webview 矩形 = ∅」把「有没有躲开」变成可判事实。

---

## 19:50 T-416 落地：`import()` 回来的是 namespace，不是插件 —— 一个包的失败暴露的是调用面的通病

**一、症状。** 每次启动都有一行 `client-resume-button 加载失败: invalid plugin, expect
function or object with an "apply" method, received object`，而其它插件都 ready。

**二、看包才知道不是包的错。** 它 `lib/index.js` 尾部是
`export default ClientResumeButtonService`（`class extends TypertRemoteService`）。
我们 `await import(pathToFileURL(...))` 拿到的是 **ESM namespace**
（`{ default, Config, …命名导出 }`），整个塞给 `ctx.plugin()` —— cordis 只认函数或带
`apply` 的对象。所有写 `export default class Xxx extends Service` 的 dsh 插件都会这样挂，
只是先撞上的是它。

**三、修法。** `extension-cordis-loader.ts` 加 `pickPluginModule(mod)`：函数 > 自身 `apply`
> `default`（函数或带 apply），四档都不中就原样返回，让 cordis 报它自己的错。
不搬 `Config` —— cordis 自己从插件对象取，`Service` 子类的 static 跟着 `default` 走。

**四、验证（dev 真机）。**

| 判据 | 结果 |
|---|---|
| 1 不再报 invalid plugin | ✅ 日志消失 |
| 2 变成如实状态 | ✅ `waiting \| 依赖未提供的服务：agents（宿主只提供 tools/sessionProjections/systemPrompt/webServer/commands/skills/fs）` |
| 3 已有插件不回退 | ✅ 七个 ready（market / dsh-fs / dsh-todo / dsh-550c-boot / dsh-composer-ease / demo-panel / http-legacy），`toolCount` 仍 5 |
| 4 门禁 | ✅ typecheck + 500 行门禁 + ci:checks 103/103 |

**五、下一个洞自己浮出来了：`agents` 服务。** 但不给空壳 —— 假 agent 注册表比没有更坏，
与 T-414 拒假 `fs` 同一条裁定。另：`linxin666-dsh-client-ui-session-id` 仍是
`failed \| 加载成功但没注册任何工具`，它只有浏览器半，是「纯 UI 插件被当服务端插件判失败」的
分类问题，与本题同源不同刀。


**一、卡点一句话：工具能看见，调不动。** T-414 之后 `list-tools` 里明明有
`dsh-fs:read`/`write`/`edit`，`use_capability` 也把它们列成 `extension-tool:dsh-fs/read`；
但 `AgentRuntimeExtensionExecutor` 先拿 `extension.Manifest.Tools` 找条目 ——
dsh 插件的工具是**运行时注册**的，manifest 里没有 ⇒ 一句
`Tool "read" not found in extension "dsh-fs"`。发现层和执行层对「工具从哪来」的理解不一致。

**二、修法：manifest 未命中时问宿主。** 反向请求 `extension-js/list-tools`（带 `extensionId`，
只碰目标那一个扩展），`extensionId + name` 双匹配成立就转发 `extension:execute-js-tool`；
不成立报原错；询问本身失败一律当「没有」——不拿「宿主没答」冒充「工具存在」。不缓存：
只有 manifest 未命中的调用才走这条，多一跳本地 IPC 比引入一份会陈旧的缓存干净。

**三、验证（dev 真机、真实模型 turn，不是探针模拟）。** 在 dev 里发一句
「请用 read 工具读取 …t414-read-target.txt，只回复第一行内容」，结果：

| 判据 | 结果 |
|---|---|
| 1 回复与磁盘一致 | ✅ `line-1: alpha` |
| 2 走的是真工具调用 | ✅ 消息区出现「查看了 1 个文件」卡片，`16:37 · 22s`、`45 Tokens` |
| 3 错名字仍报 not found | 🟡 没在真机上构造（模型不主动编工具名）；双匹配不成立即走原分支，无旁路 |
| 4 构建与门禁 | ✅ `dotnet build -c Release` 0 警告 0 错误；`ci:checks` 103/103 |

**四、顺手碰到的两个环境事实**（记下来免得下次白浪费一轮）：
`dotnet build` 在 dev 壳跑着时会因 `wishful-work-worker` 锁 dll 失败（MSB3027）—— 必须 `dev:stop` 后再编；
CDP 探针可以真的发消息给 dev 里的 agent（`.composer-editor-content` + `execCommand('insertText')` + 合成 Enter），
这是验「模型能不能调工具」最直接的办法，不用另写拆测。


**一、照 T-413 的路子再走一遍就行。** `dsh-fs` 要的是 `ctx.fs`，而 vendor 里
`@deepseek-ai/dsh-fs-local` 导出的 `LocalFileSystem` 就是官方本地后端（`FileSystem extends Service`，
构造里 `super(ctx, 'fs')`）。所以 `extension-service-stubs.ts` 里加 `provideFsService(ctx)`：
拿到就用 `ctx.plugin()` 挂上，拿不到就**不 provide**（假 fs 让插件转绿、一读就炸，比「等 fs」更坏）。

**二、`systemPrompt.section` 那个坑又踩了一次。** `dsh-fs` 转入 ready 立刻
`failed: ctx.systemPrompt.section is not a function` —— T-248 §8.5 坑 3 的原样复现。
我们的桩只有 `append`，补 `section({ name, order, text })`（片段仍进同一个 `state.sections`，不另开账）。

**三、`exec.agent.session.header.cwd` 缺一层就静默坏。** 探针第一次调 `read` 报
`Cannot read properties of undefined (reading 'cwd')` —— `dsh-tool-fs` 的 `sessionCwd()` 读的是
`exec.agent?.session.header.cwd`，我们的 `createExec()` 只给到 `session`。补 `header: { cwd }`，
`callTool` 与 `extension-js/call-tool` 多接一个可选 `cwd`（缺省 `process.cwd()`），写进注释免得下次又踩。

**四、验证（dev 真机，三个工具真跑）。**

| 判据 | 结果 |
|---|---|
| 1 `dsh-fs` 转 ready + 工具可见 | ✅ `list-tools` 出现 `dsh-fs:read` / `write` / `edit`，`toolCount` 2 → 5 |
| 2 真读一次 | ✅ `read` 回 `line-1: alpha / line-2: beta / line-3: gamma`，`totalLines: 3`，与磁盘一致 |
| 3 真写一次（独立复核） | ✅ `write` → `Get-Content` 独立读到 `written-by-dsh-fs / SECOND-LINE`；`edit` 把 `second-line` 换成 `SECOND-LINE` 也是磁盘上看出来的 |
| 4 其它插件不受影响 | ✅ market / dsh-todo / dsh-550c-boot / dsh-composer-ease 仍 ready |
| 5 门禁 | ✅ `typecheck:node` 过、500 行门禁 `无标记 0`、`ci:checks` 103/103 |

**五、标题里的「15 条工具」要打折。** `dsh-fs` 实际只注册 `read` / `write` / `edit` 三个名字
（子能力没单列成工具）。15 条是 `dsh-tool-fs` 整个包的能力面，其中搜索那部分要的是 `subprocess`，
不在这一刀 —— 已在 T-414 §四「不做」里写清。

**六、剩下的洞（下一刀）：** C# 侧 `extension__<id>__<tool>` 走
`ExtensionManifestStore` 的 `Manifest.Tools` 校验，而 dsh 插件的工具是**运行时注册**的、
manifest 里没有 ⇒ 模型直接调会被判「Tool not found」。宿主侧 `list-tools` 已经知道有这些工具，
差的是把「运行时工具」这条校验口子开到位。


**一、刀 1 的答案比原计划小一半。** §三 原本想走 external + 动态 import（还得处理
「首装第一秒 vendor 不在」的空窗）。实际只需要换顺序：插件 `import '@deepseek-ai/cordis'`
的解析路径 T-412 已经回落到 vendor 了，缺的只是「宿主 ctx 用哪份」。把
`loadContextClass` 改成 **扩展自带 → 宿主 vendor → bundle 内联**，ctx 直接用 vendor 那份，
两者自然同一实例。不动打包、不改启动时序。

顺带把这块抽成 `extension-cordis-loader.ts` —— `extension-js-runtime.ts` 已 526 行过门禁，
而且「用谁的 cordis」是契约，值得独立一处看全。

**二、`commands` 不给，市场连兜底都进不去。** 原以为它自己有「本 profile 不支持命令」
的兜底分支就够了 —— 但 cordis 的 `inject` 缺服务时插件**永远停在 pending、`apply` 一句都不跑**，
兜底也长在 `apply` 里。所以 `commands` 必须 provide，空壳 `register() => () => {}`
等于「接受注册但不执行」，与它自己的兜底等价。这一条写进了代码注释，免得下次有人
又把它当「假装实现了」。

**三、`skills` 用 vendor 的真实现。** `@deepseek-ai/dsh-skill` 的 `default` 导出就是 cordis
`Service` 子类（`name=SkillRegistry`、无 inject、有 Config），`ctx.plugin()` 一挂 `ctx.skills`
就有了。拿不到才退到最小桩，且桩的 disposer 会真 `abort` 掉 provider 的 signal。

**结果**（dev 真机）：

| 判据 | 结果 |
|---|---|
| market `ready` + 工具可见 | ✅ `report_market_issue` 进清单 |
| cordis 单实例 | ✅ 日志「cordis 来源：宿主 vendor」，而 `dsh-todo` 仍是「扩展自带」 |
| reload 后干净 | ✅ `ready` → `ready`，工具不多不少 |
| 判据 2（路由出真 JSON） | ⬜ 它根本不走 `webServer.register`，无适用对象 |
| 门禁 | ✅ 103/103 |

**没动的**：`fs` 服务面（`dsh-fs` 仍 `waiting fs`，那是 T-407 的量）；市场的客户端 UI 能不能
真画出来归 T-390/T-407 刀 3；`client-resume-button` 的 `received object` 是导出形状问题，与本次无关。

---

## 17:45 T-412 刀 1+2 落地：dsh 平台包终于有人答，市场插件从「找不到包」变成「等服务」

四件事，最后一件是前面三件茻出来的。

**一、vendor 装的是一棵树，不是 25 个包。** 首版把插件声明的 peer 一个个 `npm i`，
结果 `@deepseek-ai/dsh-error`（`dsh-llm` 的 peer，**精确版本**）没落地，市场的 `import`
在解析它的依赖时炸。改成装 `@deepseek-ai/dsh@<range>` 这一棵（0.2.2-rc.5，672 包，
首次 1 分钟），npm 自己解成一树自洽的。

**二、不降级。** `dsh-fs` 那一代插件要 `^0.0.1-rc.x`，跟它退回去会把市场拖下水，
下次市场再拉回来 —— 来回拉锯。改成「已装代际更新就保留」，老插件到时候缺导出就缺导出。

**三、`satisfies` 自己写。** 不引 `semver`：只需要 `^ ~ >= > <= < =` 和裸版本，
预发布比较才是必需的（`>=0.2.2-rc.3 <0.3.0-0`）。`tests/dsh-semver` 10/10。
首版就错在这 —— `plain` 在剥前缀前就 parse，`>=0.2.2-rc.3` 整串 parse 失败，
`expand` 返回 null → `satisfies` 当「范围不认识」放行 → 0.0.1 被当成满足。

**四、hook 不限 `@deepseek-ai/*`。** 实测 `client-resume-button` 卡在
`Cannot find package 'zod'`，而 zod 就在 dsh 树里。判据改成「vendor 顶层有没有这个目录」。

实测（dev 壳，9334）：market **`waiting skills, commands`**（不再是 `Cannot find package`），
`dsh-todo` / `dsh-550c-boot` / `dsh-composer-ease` / `http-legacy` / `demo-panel` ready，
`dsh-fs` waiting `fs`。两条硬缺口移交 [T-413](requirements/T-413.md)：
`skills`/`commands` 服务本身，以及 **cordis 两实例**（插件 import 到 vendor 4.1.0，
宿主 bundle 内是另一份 4.1.0 —— 两个 `Service` 基类，stub 服务也可能只能跑一半）。

门禁：`typecheck:node` 过、`test:dsh-semver` 10/10、`build-sidecar` 633 模块（`dsh-loader.mjs`
拷到 `dist/` —— hook 跑在 loader 线程，不能是 bundle 的一部分）。

---

## 15:55 T-407 刀 1+2 落地：dsh 插件的 host 半第一次真的跑起来

三件事，一件比一件藏得深。

**一、`ctx.webServer.register` 有了真实现。** 新建 `extension-http.ts`（路由表 + 分发）与
`extension-service-stubs.ts`（服务面：`tools` / `sessionProjections` / `systemPrompt` 桩，
`webServer` 真实现）。插件的 `fetch('/<包名>/…')` 从此有人答，不再是 index.html 冒充 200。
桥是新增的两条 sidecar 通道 `extension-js/http` / `extension-js/routes` +
`installDshPluginRouteHandlers()`（不吃 `/api/` 前缀限制）—— **Rust 侧零改动**。

**二、cordis 回落到宿主。** `dsh-composer-ease` 目录里根本没有 `@deepseek-ai/cordis`，
`import` 直接炸。T-297 那句「谁的插件谁装 cordis」对**从市场装的 dsh 插件**不成立：
它不认识我们，凭什么替宿主装运行时？改成「扩展自带的优先，没有就用宿主那份
（`npm i @deepseek-ai/cordis@^4.1.0`）」。回落安全的依据还是 T-248 §八：`Context` 是普通类。

**三、两处判定与构建的假阴性。**

- 状态分级只数工具，于是**只注册路由**的 host 半被报成「加载成功但没注册任何工具」；
  `resolveRuntimeStatus` 加 `routeCount`，改成「工具和路由都没有」才算坏。
- `npm i` 重装 `node_modules` 把 ssh2 的可选原生加速 `sshcrypto.node` 重编出来，
  esbuild 当场拒绝：`No loader is configured for ".node" files`，sidecar 一行也建不出。
  `build-sidecar.mjs` 加 `nativeBindingStub`：`.node` 一律换成**模块顶层抛错**的替身，
  让上游自己那个 `try { require() } catch {}` 兜住（丢的只是 AES-GCM 硬件加速）。

**实测（dev 壳，CDP 探针）**：

| 扩展 | 之前 | 现在 |
|---|---|---|
| `dsh-composer-ease` | 不可用（无工具） | **ready**，2 条路由 |
| `dsh-550c-boot` | 不可用（无工具） | **ready**，3 条路由（含 `/ueg` prefix） |
| `dsh-todo` | — | **ready**，工具 `todo_write` |
| `dsh-fs` | — | `waiting`：等 `fs` 服务 |
| `dsh-agent-plugins-market` / `client-resume-button` | — | `failed`：缺 dsh 平台包 |

`GET /dsh-composer-ease/words?prefix=&words=1&lang=zh` → 200 + 8 条候选（不再被
`.catch(() => [])` 吞成空数组）。

门禁：`typecheck` 三段绿、`check-file-size` 65/59/6/0（`extension-js-runtime.ts` 434 行）、
`check-mojibake` 3240 文件干净。

未完成移交：`fs` 服务面（解锁 `dsh-fs` 的 15 条工具）、dsh 平台包（`dsh-llm` / `dsh-session`）
的解析兜底、纯客户端插件的 bundle 注入。

---

## 15:15 T-410 实测钉死因果 + 护栏 A/B 落地

前端 `capturePage()` → `pane:capture` → CDP `Page.captureScreenshot`，dev 壳实测对比：

```
-> pane:capture wv-1
wv-1 capture 开始 size=575x1236
wv-1 capture 完成 119ms 图 576x1236     ← 正常尺寸
<- pane:capture wv-1 ok 123ms

wv-1 set-bounds 零尺寸 0x0 @(1057,116) —— 收起/隐藏路径
wv-1 set-visible=false size=0x0
-> pane:capture wv-1
wv-1 capture 开始 size=0x0              ← 之后什么都没有（8s 超时）
```

三件事实：

1. **R2 成立**：零尺寸 + hidden 的 WebView2 上 `Page.captureScreenshot` 不回调，
   `wait_with_pump(rx)` 永久等；没有 panic、没有进程退出，事件日志两次都是空窗口。
2. **壳没堵，是 per-pane 堵**：挂死期间 `api.ping()` 立即回；另开面板 `pane:create` 241ms。
3. **一次挂死 = 这个 pane 永久失能**：shim `__send` 把所有命令串在 `this.__chain` 上，
   而 `this.__chain = op.catch(() => {})` 只挡 reject；挂住是「永不 settle」⇒ 后续每条命令
   都排在它后面永不发出（实测：面板重开后新元素 `wv-11` 的 `__chain` 同样 PENDING）。

两处修复：

- **A 壳侧护栏**（`pane.rs`）：`pane:capture` 尺寸任一为 0 就不进 CDP，直接回
  「面板已收起（尺寸为 0），没有内容可截图；请先展开右侧面板再截」。
  零尺寸本身在收起路径上是**对的**，要防的只是「零尺寸还去截图」这一个动作 ——
  护栏放在动作那一端，几何不动；
- **B 前端断链**（`api-shim.js`）：新增 `__sendTimed` —— 队列前进条件从「op 落定」
  改成「**op 落定或超时**」；`capturePage` 改用 10s（正常 119ms，agent 侧兜底 30s）。
  A 生效后已造不出挂住现场，**B 未实测**，明确标注为保险而非已验项。

实测三件：正常截图 124ms ok；`--rounds 2` 收起后 `refused-collapsed` × 2（**5~11ms 就回**，
之前是 8000ms 超时）；连跑 3 轮后壳日志 `capture 拒绝` +3 ⇒ 一次拒绝不再让后续命令集体哑掉。

顺带修了探针自己两个坑：P3 选 `webview` 在 Tauri 壳里恒为空（实际标签是 `wishful-webview`）；
`shotScript` 没接壳的拒绝，一颗 reject 就成了 `Uncaught (in promise)`。

**「所有后端进程全灭」仍未在本机复现** —— 不能当已经好了，要同事那台跑 P0 + P1。

---

## 14:35 T-411 常驻终端：上下键翻历史后输入像丢了焦点 —— 登记

用户 14:31 口述：`↑` 能翻出上一条命令（按键确实进了 shell），但紧接的 `Backspace` /
字母全无反应，删不掉也改不了；鼠标点一下终端就恢复。

轻量摸底（未复现、未改代码）：

- `LocalTerminal.tsx:96` 的 `term.focus()` 只在挂载跑一次；:329-351 又补过
  `focusIfVisible`（`IntersectionObserver`）—— 「焦点在切 tab / 折叠后丢」这类毛病以前出现过；
- `:182` `onData` 在 `readOnly` 时不订阅（「pty 已退出，只留历史」的开关）；
- 全渲染层 grep 不到任何 `ArrowUp` / `ArrowDown` 拦截 ⇒ 翻历史是 shell 自己（PSReadLine）吃的。

⇒ 问题不在「有没有送到 pty」，在「送第二下时还在不在同一条通道上」。
三个候选 F1 焦点被抢 / F2 选区与鼠标模式残留 / F3 `readOnly` 翻转。

判据 1~6 里最关键的是判据 2：`↑` 之后立刻读 `document.activeElement` 还是不是
xterm 的 `.xterm-helper-textarea` —— 那是 F1 的正面/反面证据；判据 4 是「鼠标点一下
就好不好」的分叉（好了 ⇒ F1；不好 ⇒ F2/F3）。**不许先加「每次 keydown 都 focus」
的兜底**，那会把「谁抢的焦点」永久掩盖。

---

## 14:15 T-410 内置浏览器「收起右栏 → 截图 → 后端全灭」：先落四件探针，不动行为代码

用户 13:58 报的同事真机事故：内置浏览器开页面 → 收起右侧面板 → 调浏览器截图 →
**所有后端进程都没了，只剩壳**。

先把事实链摸清（写进 [requirements/T-410.md](requirements/T-410.md) §二）：

- `shim/api-shim.js:1330` `__syncPaneFromLayout` 用 `getBoundingClientRect()` 直接算几何，
  右栏收起 ⇒ `width/height` 归零 ⇒ 壳收到 `pane:set-bounds {0,0}` + `pane:set-visible false`；
- `pane.rs:88` 原样 `wv.set_size(LogicalSize::new(0.0, 0.0))`，**没有下限，也不记日志**
  （对比：建窗那条路 shim `:1355` 是知道零尺寸会出事、用 `FALLBACK_PANE_*` 兜底的）；
- 之后 `browser-native-ui.ts:375` → `capturePage()` → `pane:capture` →
  `cdp.rs:246 capture_png` 的 `Page.captureScreenshot` 就发生在 0×0 且 hidden 的 WebView 上。

三个候选根因（R1 零尺寸打崩 browser 进程 / R2 `call_cdp` 等不到回执把主线程堵死 /
R3 unmount 与截图撞车）**一个都还没被证据排除**，所以这一刀只加观测：

- **P0** `scripts/probes/pane-shot-crash-forensics.ps1`：事件日志（Application Error / WER，
  唯一带退出码和故障模块的来源）+ 壳日志窗口内 `[crash]/[pane]/[worker]/[sidecar]` 行 +
  进程树。`context compression DIAG` 刷屏行计数静音。
- **P1** `scripts/probes/proc-survive-watch.ps1`：250ms 全进程快照看门狗，只认「从壳 pid 往下」
  的父链（`In-Tree`）—— 「有爹」不等于「是我们的娃」，不然会把整机 279 个系统进程都算进来
  （第一版就踩了这个坑）。
- **P2** 壳侧打点（`pane.rs`）：`set-bounds` 零尺寸留痕、`set-visible` 全记（次数很少）、
  `capture` 前后各一行（尺寸 + 耗时 + 图大小）。**不加守卫** —— 零尺寸照截，行为一字不改。
- **P3** `scripts/probes/pane-shot-collapsed.mjs`：CDP 重放四步，N 轮统计
  `ok / shot-timeout / disconnect / empty`，`--restore` 做「不收起」对照组。

两个 `.ps1` 刻意纯 ASCII：PowerShell 5.1 读无 BOM 的 `.ps1` 按系统 ANSI（GBK）解码，
中文会把紧随的 `]`、`,` 一起吞掉，整个脚本解析失敗（这一版就是这么坏一次的）。

验证：`cargo test --bin wishful-work` 567 全绿、`npm run ci:checks` 102/102、
`check-file-size` 65/59/6/0、mojibake 3237 文件干净；P0/P1 在正式包 21804 上实测跑通
（树成员 13：壳 + worker + 1 browser + 5 renderer + 3 powershell + 2 conhost）。

---

## 13:53 T-409 三处全局快捷键的默认值统一成 Alt+Space / Alt+V / Alt+B

用户 11-19 13:40 的要求：「快速搜索 默认快捷键 alt+空格 剪贴板 alt+v 快速唤起 alt+b」。
三处默认值此前各写各的：launcher 被 T-197 的「与主仓错开」迁成了 `Alt+Shift+Space`（dev）/
`Ctrl+Alt+Space`（打包版）；剪贴板照主仓是 `Ctrl+Shift+V`；主窗口干脆是 `enabled:false` + 空数组。

改了四处：

- `launcher/config.rs`：新增 `DEFAULT_ACCELERATOR = "Alt+Space"`（`Config::default()` 用它）；
  T-197 的两个错开值变成 `LEGACY_DEV_ACCELERATOR` / `LEGACY_PROD_ACCELERATOR`，只作迁移判据；
  `migrate_default_accelerator` 方向掉头 —— 只认那两个历史值，命中就拉回 `Alt+Space`；
  `Store::load(dir, is_dev)` 顺手去掉那个已经没用的 `is_dev` 形参（`main.rs:198` 同步改）。
- `clipboard_history/model.rs` + `disk.rs` + `store.rs`：默认 `Alt+V`，新增
  `migrate_default_accelerator`（只认恰好 `["Ctrl+Shift+V"]`），在 `Store::load` 里命中即落盘留痕。
- `main_window_config.rs`：`Default` 改成 `enabled: true` + `["Alt+B"]`；**不做空数组迁移**
  —— 文件里显式写 `[]` 仍然尊重「一个都不绑」（模块头那条有意的不一样保留）。
- `clipboard/main.tsx:413`：面板脚注的兜底文案 `'Ctrl+Shift+V'` → `'Alt+V'`。

预期外的收获：dev 数据目录的 `launcher-config.json` 正好存着 T-197 的 `Alt+Shift+Space`，
所以那次迁移在真机上直接跑到了 —— `~/.wishful-work-dev/logs/2026-11-19.log` 05:52:21 留下
「默认键位迁移：T-197 的错开值 → Alt+Space（T-409 三处统一）」，文件同步变成 `["Alt+Space"]`；
同一轮里剪贴板的 `Ctrl+Shift+F9`（用户自己设的）没被动，主窗口的 `Alt+B` 也没被动。

验证：`cargo test --bin wishful-work` 567 通过 / 0 失败（新增 8 条：launcher 4 条迁移/默认值、
剪贴板 3 条默认值/迁移、主窗口 1 条改写）；`npm run ci:checks` 102/102；dev 壳真机跑过迁移（判据 4/5）；
判据 1/2/3 的「按下去真能出来」要真人按 —— 合成按键会被钩子的 `LLKHF_INJECTED` 过滤掉，
只能用户手测。

---

## 12:3x T-408 实测：退避与 success 落账在 dev 上真跑了一遍

dev 里 workbuddy 没登录（`oauthAccounts: []`、无顶层 `oauth`），签到会正确地被 provider 过滤
—— 所以真账号路在 dev 不可达。用合成 provider（假 token + 死端口 `127.0.0.1:9`，后来换成
假签到服务 `:18099`）把两条路都跑了一遍，验完 provider 文件已原样还原、状态文件已删。

结果（日志原文）：

- `04:26:01` 「签到失败（error sending request for url 127.0.0.1:9/…）」+「本轮没签成，30 分钟后再试
  （今天第 1/8 次，还剩 7 次）」；状态落到 `attemptsToday:1 / lastSuccessDate:2026-11-04 / retryAfterMs:+30min`；
- 之后两分钟余无第二次请求，`attemptsToday` 仍为 1 ⇒ 退避真的挡住了「一分钟一打」；
- `04:29:01` 换真回 200 的假端点后「签到成功」，`lastSuccessDate=2026-11-19 / retryAfterMs=0`；
  再等 75s 无新请求 ⇒ 签成后整天不再打（判据 3）；
- 旧格式状态（`{lastAttemptDate: 2026-11-04}`）被读成 `lastSuccessDate=2026-11-04`，
  **没被当成今天已签**，且写回的是新四字段格式 ⇒ 判据 5/6 一起过。

另记一条不是 bug 的核实：前端登录后靠 `buildAccountProjectionPatch`
（`provider-auth.ts:79`）把当前账号 token 投影回顶层 `oauth`，所以签到模块读 `oauth` 是对的，
不必改读 `oauthAccounts` —— 以后别再被 dev 里那个空 `oauthAccounts` 带沟里。

判据 1（真账号首跳就签）与判据 8（正式包 2.0.3）待出包；dev 壳已用 `npm run dev:stop` 停掉，
正式包 21804 存活、lock 无残留。

---

## 12:2x T-408 签到判据从「尝试过」改成「签成功过」

用户报的是「电脑一宿不关就一直好，8 点后开机就白丢一天」。先从正式包的数据目录取实值：
`~/.wishful-work/logs/2026-11-19.log` 里 `00:19:39Z`（北京 08:19，壳 08:19:36 启动）就是
「签到成功」，11-18 同拓。所以「开机就签」一直是好的 —— **它靠的是首跳立即执行，
不是判据；而旧判据（attempt）一遇上失败就把当天烧掉，正好把用户真正要的那条弄丢**。

口径变了，先记账：

- **原来的算法**：`lastAttemptDate == 今天` ⇒ 今天不再发请求；该字段在**发请求前**写入，
  失败分支日志写死「今天不再尝试」。开机那一瞬网络/续期没好 ⇒ 一败毁一天。
- **现在的算法**：状态文件分两层 —— `lastAttemptDate`（防 hammer）+ `lastSuccessDate`（要不要再试），
  加 `attemptsToday` / `retryAfterMs`。失败只退避 30 分钟，当日最多 8 次；签成才停。
- **旧状态兼容在 `read_state` 里做**：没有 `attemptsToday` 字段的文件视为升级前格式，
  把 `lastAttemptDate` 折成 `lastSuccessDate`。不放 `satisfied_today` 里 —— 否则
  「新格式今天试过没成」跟「旧格式今天已完成」长得一模一样，没法区分。
- **不改**：08:00 + 抖动这个窗口、`pick_checkin_providers` 默认开、不加界面。

单测：`cargo test --bin wishful-work workbuddy_checkin` **14/14 通过**（新增 3 条：
`t408_legacy_state_does_not_recheckin` / `t408_satisfied_only_after_success` /
`t408_roll_day_resets_attempts_and_backoff`；`t356_state_round_trip` 改成新结构往返）。
真机判据 1~6 待 dev/正式包：删状态文件能签、改坏 token 变成「30 分钟后再试」而不再是「今天不再尝试」。

---

## 12:3x T-407 登记：插件 host 半才是「能用」的最后一道门

做刀 D 时撞到的：消费端全通、候选却一条都没有。追下去是 `/<包名>/*` 这类
**插件私有路由**没人答 —— 壳只拦 `/api/*`，其余落到开发服务器的 index.html，
插件自己 `catch` 成 `[]`，于是静默降级。登记 T-407（三刀：cordis 最小宿主 + 路由收口、
peer 依赖与三档分类、拿 composer-ease 的 `@` 做回归），**未开工**。

顺带把一条旧反馈结清：dev 报的「退出码断在 .NET 层」已经不成立 ——
`AgentRuntimeTerminalExecutor.cs` 的 `ProjectStartResult`（236-253 行）与 `ReadAsync`（195-206 行）
两处都已写 `commandExitCode` / `commandRunning`（T-304 收尾时补的）。剩下的终端问题是
PSReadLine 折行重绘把哨兵 token 盖掉、包装变量碎片漏进 `tail`（T-336/T-346 的尾巴）。

---

## 12:2x T-398 刀 D：`@` 把插件候选并进文件菜单同一张表

`@` 以前是文件专用的：`use-file-search` 里 `fileMenuRows` 不存在，上下键与回车都按
`fileSearchResults` 的下标算。这一刀把「插件候选行」并进同一张表，索引只算一次。

- `use-file-search`：新 `FileMenuRow`（`{kind:'file'} | {kind:'trigger', row}`）、`fileMenuRows`、
  `applyFileMenuRow`；`fileMenuOpen = 有 @ mention && (projectScoped || 有插件行)` ——
  没开项目、插件也能自己把 `@` 菜单弹出来（插件给的是词，不依赖工程目录）。
- `use-dsh-trigger-candidates` 多一个 `position` 形参（`'/'` 走 `leading`，`@` 走 `inline`），
  插件靠它决定候选范围；`request` 与 `pick` 都用同一个值。
- `composer-flyovers`：文件行 / 插件行同一套高亮与 `onMouseMove`，插件行用 `Puzzle` 图标，
  第二行显 `hint || sourceName`；`needsWorkingFolder` 提示只在「一行都没有」时才占位；
  底部多一行 `triggerCandidatesTimedOut`（超时的源名）。
- `use-composer-keydown`：`fileSearchResults` / `insertSelectedFile` 两个形参退场，
  ArrowUp/Down 与 Enter/Tab 全部只认 `fileMenuRows` + `applyFileMenuRow`。
- 插件那条 `onPick` 返空串（开关型）时按同一口径只清掉 `@query`，不插字。

验证（dev 实例 + CDP 真敲键；`dsh-composer-ease` 的 `@` 源要打自己的 HTTP 路由，
而壳只代理 `/api/*`，所以实测用「注入一条假 `@` 源」验消费端）：

| 判据 | 结果 | 证据 |
|---|---|---|
| `@` 空 query 就弹，且含插件行 | ✅ | 弹层两行 `probe-alpha label probe` / `probe-beta label probe` |
| 上下键在合并表里移动 | ✅ | 选中从 alpha 移到 beta |
| 回车调 `onPick` 并把 `@pro` 整段换成返回文本 | ✅ | 文本变 `PICKED:probe-beta`，`onPickCalled = probe-beta`，弹层自关 |
| 没有 `@` 不弹 | ✅ | 打 `hello` 后弹层 0 个 |
| 注销源后 `@` 源列表只剩插件自己的 | ✅ | `sourcesAfterOff = ['便捷输入框']` |

typecheck 0 错；`check-file-size` 不变（超行 65 / 豁免 59 / 待拆 6 / 无标记 0）。

**遗留（归 T-392）**：插件自己的 HTTP 路由（`/dsh-composer-ease/words` 这类，非 `/api/`）
壳还没代理，所以真插件那条 `@` 源在 dev 里 `fetch` 到的是开发服务器的 index.html，
候选落空。消费端既然已通，等 T-392 的 host 半跑起来、壳把插件路由桥过去，真候选就直接上屏。

---

## 11:51 T-398 刀 A+B+C：`/` 的插件候选弹层接上了

`dsh-composer-ease` 的 `/` 源从「注册了但没人调」变成「真出现在输入框弹层里」。

- 新 `lib/plugins/dsh-trigger-candidates.ts`：调 `candidates(session, { query, position, signal })`，
  同步数组/Promise/抛错/超时四种都收口；单源 400ms 超时，坏源记一笔、不拖死整张菜单；
  候选归一化留 `raw`，回填时原样交回插件（`rescue` 这类私有字段不能被吃掉）。
- 新 `InputArea/use-dsh-trigger-candidates.ts`：订阅全局 `inputTriggers` 单例；query 去抖 120ms；
  带序号丢弃过期结果；`trigger='/'` 的源一个都没有时整条链是死的（没装插件的人看不到任何变化）。
- `use-slash-commands.ts`：插件候选排在**内置项前面**（dsh 按 `order` 升序，插件常用 0）；
  选中走 `onPick` 回填，落点由 `replaceLeadingTriggerToken` 算（`leading` 语义）。
- Esc 现在只关菜单、不动文本（闩在文本一变就解）—— 原来 Esc 在 `/` 菜单里什么都不做。
- 插件面板那句「补全源 N · 菜单未接」改成「/ 已接，@ 未接」，不再说假话。

实测（CDP 真敲键，dev + 真插件）：① `/` 弹层首条是插件候选（徽章「便捷输入框」）→
② 上下键移动、能回到原位 → ③ Esc 关菜单且 `/` 还在 → ④ 点中插件开关行，`onPick` 返空串，
`/` 被清掉、弹层自关（插件设置真被翻转，事后手工还原）→ ⑤ 纯文本不弹。
`test:dsh-input-triggers` 11 → 18 条全绿（runner 改成会 await 异步用例）；`typecheck:web` 0 错；
`ci:checks` 102/102。

**没做（同一单里的下一刀）**：`@` 的插件源。`@` 现在是文件搜索菜单，插件行要插进同一张列表就得连
键盘选择模型一起改（文件行 + 插件行的统一索引），单独一刀做。

---

用户：「免费对话的已经验收通过」。
收起/展开、移入即展开、4px 细线三件一口气过了。单据与表格状态改成「已验收」。

---

## 11:22 T-406 续二：移入即展开、移出**不**收回，细线压到 4px

用户：『再细一点都可以，本身改成是移入就展开，不要移出又收起了，收起只能点击收起，移入直接展开』。

- 细线 8px → **4px**，箭头 `size-2`；`onMouseEnter` 设 `tabsHoverExpanded`，**删掉 `onMouseLeave`** ——
  移开就待在展开态，收回只剩「点收起」一条路。
- 上一版那层共同容器随之删掉（它只是为了「两层互换不抖」的 hover 收回，现在不收回了）。
- 展开仍是本地 `useState` 不写库：转一下鼠标不改「我要收起」的偏好，关窗重开还是收起。

实测（CDP 真鼠标，①~⑤ 全 PASS）：收起 `h=4` → 移入出现 tab 条与 4 个站点按钮 → 移开 900ms
仍展开 → 点收起回 4px → 静置 700ms 不自展开。`typecheck:web` 0 错。

---

## 11:20 T-406 续：细条悬停就展开预览

用户：『增加移入到细条的时候可以展开预览』。

- 预览状态用**本地 `useState`**，不进 store、不落盘 —— 只是「看一眼」，不改用户「我要收起」的偏好。
- 细条与 tab 条包进**同一个容器**，`onMouseLeave` 只挂容器：两层互换时指针仍在容器内，
  不会刚展开就自己收回（挂细条按钮上就会描抖）。
- 点细条 = 真展开（写回偏好）；预览态点「收起」= 预览结束回细条（否则偏好本就是收起，点了没反应）。

实测（CDP `Input.dispatchMouseEvent` 真鼠标）：收起→移入细条 36px、站点按钮 4 个；移入正文回 8px；
可重复；预览态点收起回细条；点细条真展开后又能复位 —— 七步全 PASS。
**查证过的坑**：正文是原生 `<wishful-webview>`，原先担心鼠标移上去收不到事件、预览永远收不回；
埋捕获监听实测 `mouseleave` 正常派发到容器（`related: WISHFUL-WEBVIEW`），不需兜底。
另：CDP 连续 `mouseMoved` 偶发被吞一次 —— 判据要轮询到稳态，不能固定 sleep 后读一次。

---

## 11:40 门禁转绿：i18n 缺 3 个 key + 座位期望表（T-395/T-396 的欠账）

收尾跑 `npm run ci:checks` 时 102 项里红了两项，都是我接手前就红的：

- **`test:i18n-coverage`**：`plugin-center-installed.tsx` 引的 `pluginCenter.triggerSources` /
  `triggerSourcesHint` / `unimplementedSlots`（T-395/T-396 那两个待办绶笔）只写了 `defaultValue`，
  语言包里没有 —— 界面能看，门禁不认。补齐 zh/en 两份 `settings.json`。
- **`test:dsh-module-loader`**：T-396 新开的 `settings.general.item` 座位没同步到测试里的
  `implementedDshSlots()` 期望表（表是手写数组）。补一项 + 正反查两条断言。

两处都是「当时为了赶功能没回头补」，不是我本轮改出来的。现 102/102 全绿。

---

## 11:20 T-406 免费对话的站点 tab 栏能收起 / 展开

用户截图：那排站点 tab 常驻占一条 36px 横带，压在别人网页上「有点出戏」。

- 状态进 `settings-store`：`freeChatTabsCollapsed`（初值 `false`，进 `partialize`，走 `ipcStorage`），
  **关窗重开记得上次收没收**。
- 收起态 = 8px 通栏细条 + 正中 `ChevronDown`（点它展开）；展开态 = 原 `h-9` tab 条，右端在
  「站点设置」后加第三颗 `ChevronUp`（28px）。**不做 hover 长高动画** —— 用户在 T-376 之后对内容
  跳动极敏感，8px→36px 就是一次位移，宁可硬切。
- 只动两个文件（`settings-store.ts`、`FreeChatPage.tsx`），老 JSX 一行没重排。

实测：`typecheck:web` 0 错；CDP 探针量到三颗按钮 x=1020/1052/1084、各 28×28 可见、内含 16px svg；
收起后细条 `h=8`；关窗重开仍收起。
**坑**：`PrintWindow` 抓这扇窗不画 SVG —— 截图右端空白，差点以为按钮被改没了；验图标一律走
CDP `Page.captureScreenshot`。

---

## 11:50 T-405 停 dev 走固定脚本（`npm run dev:stop`）

用户：『dev 是你自己起的，不是我起的。我希望停止 dev 也能走固定的脚本，这样是否可避免你误杀自己』。

- **判据换成机器能验的**：只有 `<仓库>/src/tauri/target/debug/wishful-work.exe` 算 dev 壳
  （`ExecutablePath -ieq`，路径经环境变量传进 PowerShell，不拼字符串）。正式包
  `D:\tools\WishfulWork\wishful-work.exe` —— agent 平常就跑在它里面 —— 不在白名单。
- **第二道闸**：脚本自己算一遍父进程链，目标出现在自己祖先上就**拒执行**（退出码 2），
  一个进程都不碰。这才是「不会误杀自己」。
- **没有「优雅关闭」**：T-054 之后壳点 X 只是藏托盘，`WM_CLOSE` 不会让它退出
  （`taskkill` 不带 `/F` 正是发 WM_CLOSE）。`/T` 必须带，worker 是壳的子进程。
- **不碰 vite**：壳一死 `dev-tauri.mjs:411` 的 `shell.on('exit')` 自己会关 vite + 清 lock；
  本脚本只兜底清那次来不及清的孤儿锁，且必须先确认锁里的 pid 已死透。

实测：`--dry-run` 只报 29620（没把 21804 列进来）；真停后正式包存活、5273/9334 不再监听、
`shell.lock` 无残留、vite 与 dev-tauri 跟着退干净；随后 `npm run dev:full` 重新起 dev 成功。

**坑**：PowerShell 输出按行切分时空行 `Number('')` 等于 `0`，首版凭空多报一个 `pid=0` 的「dev 壳」。

---

## 11:15 T-404 免费对话窗的系统标题栏被强调色染成暖米色

用户截图：免费对话窗的标题栏是一条暖米色横杠，下面内容区是白的，其它窗口都没这问题。

- **这不是 CSS 能修的东西**。这扇窗是普通窗口（有系统边框与标题栏），标题栏由 DWM 绘制，
  属于**非客户区**；主窗/剪贴板/快速搜索的标题栏都是前端自绘的纯白。Win11「个性化 → 颜色」
  默认勾着「在标题栏和窗口边框上显示强调色」，于是只有这一扇窗被刷成了用户主题色。
  与 T-307（四角白块）同一类：轮廓/非客户区的所有权在系统手里。
- 建窗后 `DwmSetWindowAttribute` 钉三条：`DWMWA_CAPTION_COLOR=白`、`DWMWA_TEXT_COLOR=黑`、
  `DWMWA_BORDER_COLOR=白`。第三条不能省，否则标题栏下留一条系统默认灰边（与 T-307 只关圆角
  忘关边框同款）。**返回值一律忽略**：`CAPTION_COLOR` 是 Win11 才认的属性，Win10 返
  `E_INVALIDARG`，硬解会让 Win10 用户打不开这扇窗。
- **没有复用 `overlay_window::square_off`**：那个是「关掉系统圆角 + 去掉边框」，服务于浮层；
  这里要的是「保留系统圆角、把底色钉死」，方向相反。

门禁：`cargo check`（独立 target 目录）`Finished`，0 错 0 警告。重启 dev 后实测：
`PrintWindow` 抓窗，标题栏九个采样点（y=4/10/16/24/30 × x=45%/55%/70%）**全为 `#FFFFFF`**，
标题黑字与图标正常，内容区不受影响。

两个值得记的坑：①`CopyFromScreen` 按窗口矩形抓屏会把盖在上面的别的窗口抓下来，
改用 `PrintWindow` + `PW_RENDERFULLCONTENT`（还不用抢前台）；②`.ps1` 必须纯 ASCII，
PowerShell 5.1 按 GBK 读脚本，无 BOM 的 UTF-8 中文会被解成破坏语法的字节。

---

## 12:xx T-403 设置页里插件画的内容也进卡片

用户提的：设置页里插件带来的那两块（550C、便捷输入框）裸在内容列上，上面「朗读」却是卡片。

- `SlotOutlet` 新增 `cardEntries`（默认关，只 `settings.general.item` 开）：非内置条目包一层
  与 `SettingsSection` 同款壳（`rounded-xl border border-border/60 bg-card/40 p-4`），
  且与 T-401 的锚点容器**合并成同一层 div**——多包一层出过 1px 塔陷的事故。
  类名两侧写死并互相注明（`lib/slots` 不能 import `components/settings`，会把 lucide/Radix
  拖进 esbuild 单测包）。
- **第一版只套壳不够**：实测内置卡片 648/left449、插件壳 712/left417 —— 差 64px 是
  `GeneralPanel` 根节点自己那层 `px-8`。座位外再补一层 `px-8` 后两边完全对齐（648/449）。
- **顺手挪了一处留白**：`GeneralPanel` 尾巴 `pb-16` 在不装插件时是「到底了」，装上插件就成
  两张卡中间的秃地——改 `pb-4`，留白挪到滚动容器 `pb-12`。

验证（dev/CDP）：两条插件壳类名与内置一致、宽 648 / left 449 对齐、`hasHorizScroll:false`、
壳内子元素 615 = 648−2×16；锚点 `id` 仍在卡片上。`typecheck:web` 0，`slot-registry` 17/17，
`check-file-size` ok。未验：卡片内崩溃横条（需一个会崩的插件）、拉窄窗口。

---

## 11:xx T-402 实施：免费对话开自己的窗，单例判断踩了 tauri 的表差异

侧栏「免费对话」不再调 `openFreeChatPage()`，改 `invoke('free-chat:open')` → `free_chat_window::open()`；
新入口 `free-chat.html` + `src/renderer/src/free-chat/main.tsx`，只渲染 `<FreeChatPage standalone />`，
不拖 i18n/插件/路由整棵 `App`。`capabilities/default.json` 的 `windows` 白名单加 `free-chat`，
vite `input` 加一对入口。旧全屏页与 `openFreeChatPage` 保留当回退（建窗失败时用）。

- **单例第一版写错，等于把病演了一遍**。`app.get_webview_window("free-chat")` 恒返回 `None`，
  于是第二次点按钮走 `build()` → `a webview with label `free-chat` already exists` → 前端 catch 回退全屏页，
  主窗内容被顶掉，还多一条渲染层 error。把表打出来才看清：`webview_windows() = ["main"]`，
  而免费对话窗明明在（CDP target、进程窗口都在）。查 tauri 2.12.5 源码：查重在 `webviews` 表
  （`manager/webview.rs:461`），而 `get_webview_window`（`lib.rs:603`）/ `webview_windows`（`lib.rs:615`）
  额外要求 `window.is_webview_window()`（`window/mod.rs:1257`）—— 那个判定是「本窗口下所有 webview
  的 label 都等于窗口 label」，对这扇窗不成立。改走窗口表 `app.get_window()` 才命中。
- **子 WebView 归属改成参数化**：`pane/create.rs` 原来写死 `get_window("main")`，现在读 `windowLabel`
  （缺省 `main`）；`api-shim.js` 的 pane id 带宿主前缀（`free-chat-wv-N`），否则两扇窗各自从 `wv-1`
  数起抢同一句柄与 `pane:event`；窗口 `Destroyed` 时 `remove_by_prefix()` 摘掉残留句柄。

验证（dev/CDP 9334）：点按钮 → 新窗（title 免费对话）+ 主窗 aside 仍在 + `consoleErrors: []`；
连调两次 → `{existed:false}` / `{existed:true}`，`/json/list` 里 `free-chat.html` 恒 1 条；
WM_CLOSE 关窗后页面数 0，再调 → 重新建出、再调 → 置前。`typecheck:web` 0，`check-file-size` ok。
未验：站点全套回归、主窗退出无孤儿、尺寸记忆（本单没做）、正式包真机。

顺手记两条不在本单的问题（写进 T-402 §七）：`window:*` 通道写死主窗语义（在免费对话窗里调
`window:close` 会关主窗）；`<webview allowpopups>` 触发 React 非布尔属性警告（既有）。

---

## 10:05 T-402 免费对话改成独立窗口（登记）

用户 10:01 提的：开着免费对话就看不到操作，操作就看不到免费对话。

查了现状，不是错觉也不是性能问题 —— 它就是**一页**，而且写死了互斥：
`WorkspaceSidebar.tsx:184` → `ui-store.ts:299 openFreeChatPage()` → `freeChatPageOpen:true` +
`leftSidebarOpen:false` + 把绘页/任务/任务板全关 → `content-area.tsx:47` 直接 `return <FreeChatPage />`。

登记了 [T-402](requirements/T-402.md)，推荐 A：独立 `free-chat.html` 入口 + `label="free-chat"`
单例窗，建窗照 `clipboard_window.rs`（但普通窗口，不抄 `decorations(false)/shadow(false)/transparent(true)`），
共用 `data_directory` 保站点登录态；侧栏那条按钮从跳页改成开窗，旧全屏页留着当回退。

证据边界先写进判据里了：**「互不影响」指 UI 与可见性，不是进程隔离** —— 两窗同进程、同
`index.db`、同 WebView2 数据目录，这是故意的。未开工。

---

## 09:5x T-400 / T-401 插件设置行不再竖排，锚点导航也不再是盲区

用户截图：「非常崩坏的显示」+「右侧导航条缺少当前这个插件的」。

**T-400（布局）**

- 取证：`#dsh-550c-boot-row-style` 里 `.dsh550c-row-text` 出现两遍 ——
  `{flex:1;min-width:220px}` 在 L4299，`{min-width:0}` 在 L4335，后者覆盖，220px 兜底没了。
- CDP 宽度扫描：host `max-w` 720/880/960 → 内容列 ≤776，控件整行折下、text 拿满宽（正常）；
  1040/1120/1200+ → text 只剩 60/140/214，**加宽永远到不了 220**（因为兜底被插件删了）。
- 所以只能收窄：`general` 分支 `max-w-5xl` → `max-w-4xl`。实测 text 44 → 712，无横向溢出。

**T-401（锚点）**

- `SlotEntry` 加 `title`（插件报名字）+ `pluginName`（清单名，`client-plugin-loader` 一路带下来，
  **不让 `lib/slots` 反向依赖 store** —— 第一版就是这么写的，把整个 store 树拖进测试打包，`@shared/*` 解不开）。
- `pickSlotAnchors` 三级兜底：`title` → 清单名洗过 → `pluginId`；同插件同座只取第一条。
- 只有被选为锚点的那条包 `<div id="sec-slot-…" class="scroll-mt-6">`，其余不包（多一层 div 就可能改插件排版）。
  **默认关，`anchorEntries` 才开** —— 第一版给所有座位都包，真机立即看到
  `sec-slot-composer-input-right` 宽 **1px**（一排按钮被包成 1px 的 flex 子项）。
- 导航 `t(label, { defaultValue })` —— 插件名字不是 i18n key。

**dev 实测**：导航 6 → 8 条（多出 `550c boot` / `composer ease`），点「composer ease」`scrollTop` 0→1962、
目标 `top=64`、高亮唯一。门禁：typecheck web/test 0、`test:slot-registry` 17/17（+1）、
`test:plugin-client-host` 13/13、`check-file-size` 0。

顺带记一笔：这轮 `location.reload()` 把 dev 壳弄挂了两次（9334 无监听、终端也消失），
两次都是 `Terminal` 重起 `npm run dev:full` 拉回来的。

## 09:4x T-399 启动门帘：把「片头先、主页后」的先后顺序摆正

用户真机反馈：装了 `dsh-550c-boot` 后**主页先亮出来，约 1 秒后片头才盖上来** —— 顺序倒挂。

- 根因不在插件：主界面在 `i18nReady` 后立刻渲染，而 UI 插件要等 `initExtensionStore()` + 逐个取 bundle + 求值
  （片头插件 286 KB、市场插件 1.8 MB，串行）才 `apply`。
- 修法：新增 `BootCurtain`（`fixed inset-0 z-[9999] bg-background`）挡住像素，`settled` 或 1200ms 超时后淡出。
  片头 overlay 是 `z-index: 2147483000`，天然盖在门帘之上 —— **不需要判断哪个插件会画片头**。
  首帧照旧渲染（布局/字体/图标都在那一帧定下来），所以启动总时长不变，改的只是顺序。
- 顺带修 `startClientPluginLoading` 的 StrictMode 语义：第二遍调用返回**同一个 promise**，
  不再 `loader !== null` 就立即 resolve（那会让调用方以为装完了）。

**dev 真机时间线**（CDP 每 60ms 采样）：门帘 2356ms 出现 + 片头 3156ms 盖上来 + 门帘 3686ms 淡出 →
底色 → 片头 → 主页，顺序对了。门禁：`typecheck:web` 0、`test:client-plugin-loader` 7/7、`check-file-size` 0。

## 09:3x T-395 / T-396 收尾：已安装页说出「装了但壳没接」的两件事

T-395 判据 1/2 已在真机过了（`__DSE_TRIGGER_SOURCES__` 从 0 到 **2**），差的是判据 3「面板说句实话」。

- **为什么不能在服务里记归属**：`inputTriggers` 是全局单例（插件 A 注册的源，插件 B 的控制器也要看得见），
  服务自己那份列表没有「这条是谁的」；归属只能在注册那一刻由宿主记。
- 新增 `lib/plugins/dsh-input-trigger-ledger.ts`（`note` / `entriesOf` / `countOf` / `forget`）；
  `client-host` 包门面的 `registerSource` 成功后 `note(pluginId, …)`，`fail()` 与 `dispose()` 都 `forget`。
- 已安装页（`plugin-center-installed.tsx`）插件名旁两个徽标：**「补全源 N · 菜单未接」**（蓝，悬停说清弹层还没做）
  与 **「N 个座位没实现」**（琐，悬停列座位名）—— 后者顺手把 T-396 §八 留下的面板缺口一并收了，同一行同一机制。
- 真机：插件弹窗 → 已安装，`dsh-composer-ease` 行读作 `补全源 2 · 菜单未接`。
- 门禁：`test:dsh-input-triggers` **10/10**（新增账本 2 条）、`test:plugin-client-host` 13/13、
  `typecheck:web` / `typecheck:test` 0、`check-file-size` 0。

## 09:2x T-396 卡点定位：`window.React` 一直是 `undefined`

座位、记账、DOM 挂点前两刀都对了，但「主题外观」页里**还是没有**「便捷输入框」那一行。今天的定位：

- dsh 渲染层把 React 当 externals 挂在 `window` 上，所以市场插件的组件写的是**裸 `React`** / `window.React`。
  `dsh-composer-ease` 的 `SettingsSeatRow` 开头：`const R = (typeof React !== 'undefined' && React) || window.React; if (!R) return null`。
- 我们的壳只有 `require` 表（`sharedPlatformTable` 里 `register('react', React)`），全局一个都没有 ⇒ 组件返回 `null` ⇒ 座位注册成功、界面空白。
- 顺手发现 `createClientPluginLoader` 一直没传 `React` —— 老式（非 dsh 产物）插件的 `factory({ React })` 同样拿到 `undefined`。

改法（`9e60be8`）：`sharedPlatformTable()` 建表后 `installGlobalReactAliases()` 挂 `React`/`ReactDOM`/`ReactDOMClient`（**只占没被占的键**、幂等）；boot 补传 `React` 座位。

真机：reload 前 `window.React` 是 `undefined`，reload 后是 `object`，同一时刻设置页出现那一行与 7 个开关
（`引号模式：自动补对` / `候选类型：全部` / `全角括号：打成半角 ()` / `行内建议：关` / `词典兜底：开` / `严格配对` / `重置插件设置`）—— 因果闭合。
门禁：`typecheck:web` / `typecheck:test` → 0；`check-file-size` → 0。

**留给下一刀**：插件面板里看不到「这个插件的 N 个座位没实现」（账本已经有数据）。

## 09:0x T-397 刀 A/B：命令进 shell 之前先过一道 gate（把自己杀不掉）

昨夜 22:02 的结论（TerminateProcess，凶手是我那条单行命令）落地成代码 —— **不再是再加一条禁令，而是让那条命令根本执行不了**。

- **刀 A（gate）**：新增 `Tools/ShellTools/ShellSelfGuard.cs`（427 行）。禁杀集**运行时算**：自身 pid / exe、自身 exe 目录**向上 4 层**扫 `wishful-work*.exe`（worker 在 `<壳目录>\worker\` 下，dev 与正式包同一形状）、加环境变量 pid（壳将来注入，现在不依赖）。识别 `Stop-Process -Id/-Name/$PID/管道`、`taskkill /PID|/IM`（含尾随通配）、`kill/pkill/killall`（信号参数吃 `-9`/`-TERM`），外加「整条命令带终止语义 + 出现自身进程名」的兜底。
- **两个挂点**：`ToolDispatchRouter.DispatchAsync` 最顶部（`Terminal` 走 reverse 回主进程、`Bash/Shell/PowerShell` 走 registry，两条路都在分发前挡一次；`ShouldRouteToSsh` 为真放行 —— 远端不是我们的壳）+ `ShellExecuteTool` 出口再挡一道（将来新路径直调 executor 也拦得住）。
- **刀 B（审计）**：全量命令原文 `[tool-audit] <tool> cwd=… cmd=…` 进 INFO；**命中自身的那条另走 WARN**。为什么不全靠 INFO：正式包 worker 默认 `warn`（`native-worker.ts:501`），纯 INFO 在正式包里根本不落盘 —— 那等于「装了但从不响」。把我杀死的那条命令必然带终止语义，所以必然留痕。
- **测试**：新增 `tests/WishfulClaw.ShellSelfGuardRegressionTests`（40 条断言），判据 1–6 全绿。只读管线（`Get-Process wishful-work` / `tasklist | findstr` / `Get-CimInstance`）各占一条 —— 挡错了等于把 agent 的手脚捆住，也是 bug。
- **门禁**：`dotnet build src/runtime/WishfulClaw.sln` → 0 警 0 错；`check-file-size` → 0。
- **未验**：判据 7（正式包日志能 grep 到）与判据 8（真机发一条 Stop-Process）要出包。判据 8 验的时候用安全代理 `Write-Output "Stop-Process -Name wishful-work"` —— 文本带终止语义，但即使 gate 失效也不会真杀。这一点已写进 T-397 §七。

## 08:3x T-395 / T-396 收尾（昨夜崩在半路的两刀）

昨晚 22:02 崩时，这两刀的代码已经落盘、测试没跑完、文档只有登记没有实施记录。今早补齐：

- **T-395 `inputTriggers`**：新增 `lib/plugins/dsh-input-triggers.ts`（154 行，注册/去重/disposer/`listSources`/`sessionOf` 最小壳），`sharedDshServices()` 挂上，`client-host` 按插件包一层记账 —— 插件忘存 disposer 也不会在全局源表里留尸。测试 **8/8**。
- **T-396 `settings.general.item`**：座位补进 `registry.ts`，设置「主题外观」页挂 `<SlotOutlet>`；`createSlotSeat` 首次拿到 `onUnimplementedSlot`，未实现座位不再「静默收下」，卸载时 `forget` 销账。测试 **16/16**。
- 顺手修掉昨晚死前没修完的 3 个 `typecheck:test` 错误（`SlotSeat.inject` 可选类型没窄化）。
- 门禁：`typecheck:web` 0、`typecheck:test` 0、`check-file-size` 0；`dsh-client-services` 29/29、`plugin-client-host` 13/13。
- 两刀的真机判据（`__DSE_TRIGGER_SOURCES__ >= 1`、设置页出现「便捷输入框」一行）**都还没验**，如实记在各自 §七。

## 08:2x 22:02 那次「崩了」查清了：不是崩溃，是我把自己的壳杀了

用户早上问「怎么昨晚又把自己弄死了」。查完给结论：**TerminateProcess，不是崩溃**。

证据（这条链下次还能照走）：

| 证据 | 值 |
|---|---|
| `crash/crash-live.txt` | 0 字节，11-12 —— panic hook + SEH filter 一次没触发 |
| `logs/2026-11-18.log` | 最后一行 22:02:47 后硬截断（正常每 5–6 秒一条 DIAG） |
| Application 日志 21:40–22:30 | 无 Application Error / WER |
| System 日志 21:55–22:10 | 零事件 |
| `request_usage_logs` | 22:02:47→22:02:54 success out=256，`index.db` 22:02:55 落盘 |
| PowerShell `40961` | 22:02:44、**22:02:54** 各起一个 console —— 22:02:54 我又发了一条命令 |
| PowerShell `4104` | 22:02:45 后无新增 ⇒ **那条命令是单行，不是脚本** |

单行命令不进 4104、正式包 INFO 日志不记工具调用、崩溃轮次的消息整轮未落库 —— 三层同时缺位，所以只能靠 `40961` 这个巧合定案。

**根因**：`AGENTS.md:249` 的禁令 + `.gitignore:97` 的事故注释都没拦住，这是第三次。文档不是判据 → 登记 [T-397](requirements/T-397.md)（工具层 gate 拒绝 + 命令原文进 INFO 审计）。

---

## 21:52 T-394 刀 J：从市场真装一个第三方 ui 插件，它在我们壳里跑起来了

市场能画不等于能用。这一刀走完整条：在市场搜「便捷输入框」→ 点安装 → 确认框 → 「已启用」。

- 装上了：`extensions\dsh-composer-ease` 落地（21:44:38），`loader.loadedIds()` 里有它。
- 活了：`window.__DSH_COMPOSER_PRO_APPLIED__ === true`，`apply` 跑完装完监听。
- **功能真生效**：在输入框键入 `(`，编辑器里出现 `()` —— 括号自动配对是它自己的 keydown 逻辑，不是我们的。
- 缺一口：`__DSE_TRIGGER_SOURCES__ === 0`，`capabilityOf` = `needs-missing-service: ['inputTriggers']`。
  它 `ctx.inject(['inputTriggers'], …)` 等这个服务，我们没有 ⇒ 补全源一个没挂上（括号配对不受影响）。

取证方式（**都是真实鼠标 / 真实按键，`element.click()` 打不动市场和确认弹窗**）：
`Input.dispatchMouseEvent` 点「安装」与「确认安装」，`Input.dispatchKeyEvent` 逐字符键入。
这也解释了上一轮为什么看着「点了没反应」——`element.click()` 静默无效，连确认框都不弹。

同一轮暴露两条宿主缺口，已登记：
[T-395](requirements/T-395.md)（`inputTriggers` 服务）、[T-396](requirements/T-396.md)（`settings.general.item` 座位）。

---

## 21:31 T-394 刀 I：座位不再「空手套插件」—— 标准 props 到位, 市场插件自己画进弹窗

刀 G/H 之后市场插件是 `loaded` 的，但弹窗里一片空白，控制台只有一行
`插件 dsh-550c-boot 崩了（座位 settings.section）`。根因不在插件，在我们自己的座位：
`SlotOutlet` 只塞了 `key`，插件拿到的 `props.renderSlot` 是 `undefined`，
`dsh-550c-boot` 的 `applySurface` 第一句就 `props.renderSlot('settings.section', …)` ⇒ `TypeError`。

- `slot-outlet.tsx`：`renderSlot` 从「渲染期临时造一个」改成 **按 seating 记账、两次渲染同一引用**
  （插件会把它塞进 `useEffect` 依赖，每次换引用等于每帧重挂）；名字先过 `dshSlotToOurSlot` 认 dsh 座位名，
  认不出的**安静返回 null 并记进 `unimplementedSlots`**，绝不抛；渲染自己所在的座位直接 null（否则栈打穿）。
- 新增 `plugin-center-market-host.tsx`：市场 tab 里**插件在场就让插件自己画**，我们那张自制市场退成兜底。
  兜底只两条触发条件 —— 座位里没有插件条目、或插件渲染崩了（崩了给兜底 + 一句实话告警，不静默留白）。
- `SettingsPage.tsx` 撤掉 `settings.section` 座位：撤座后 `dsh-550c-boot` 立刻换了个崩点，说明它对座位有硬依赖，
  所以先把标准 props 补齐再谈撤座 —— 这条顺序当时判错了，现在按「先补齐、后撤座」重来。
- 真机（dev）：弹窗 head 变成 `已装插件 · dsh-market.com 外观 550C 开机动画 UEG 登录界面 … 全部来源 141 DSH 市场 141`，
  141 张套件卡、占位图标 0；`550C 开机动画 / UEG 登录界面` 这两项正是 `dsh-550c-boot` 注册到 `settings.section` 的，
  它活了就是 `renderSlot` 真的通了。

门禁：`test:slot-registry` 15/15（新增 1 条：dsh 名能映射、认不出返回 null 并记账、自我递归返回 null、两次渲染同一引用）、
`test:plugin-client-host` 13/13、`test:dsh-client-services` 29/29、`test:client-plugin-loader` 7/7、
`test:dsh-module-loader` 27/27、`test:i18n-coverage` 2/2；`tsc` web/test 双 0；`check:file-size` 0。

顺带：`test:slot-registry` 的 esbuild 少了 `--jsx=automatic`，脚本一跑就 `React is not defined` —— 补上，
否则这条测试等于只在我手敲的命令里能过。

遗留（未做，等裁定）：`settings.section` 是 list 座位，dsh 用注册项的 `label` 把它做成侧边页签，
我们的 `SlotOutlet` 不消费 `label` ⇒ 市场的「市场/技能/专家…」和 550C 的「外观/开机动画/登录界面」并排平铺在一行。
要做对得先定「座位条目怎么表达页签元数据」。



`client-resume-button` 从「按钮都不显示」到「点下去真重发一轮」，中间是四个独立的断：

1. **`ctx.remote.resumeButton` 是 undefined** —— 命名空间没长在 `remote` 上，插件 `TypeError` 写进 `title`，外面看不见。
   `createDshRemote` 改 Proxy，未声明属性按命名空间取；builtin 键不盖。
2. **`remote.resumeButton` 带点服务名解析不到** —— `client-host` 新增 `resolveService`（整名 → 按点拆层）。
3. **投影拿不到「上一轮被中止」** —— `loop_end` 写的是 `messages.find(m => m.id === envelope.runId)`，
   真机上常年不命中，`runEnd` 静默丢掉 ⇒ 按钮永远 `data-visible=false`。
   store 新增 `lastRunEnds[sessionId]`（loop_end 盖一笔，新一轮开始删），投影改读它。
4. **「已受理」不等于「发出去了」** —— 改用 `dispatchQueuedMessageWithReplay`（S-202 那个竞态），并给 toast 回执。

真机（dev 20:18）：4 个插件全 `loaded`、`failed` 空；造中止后 `data-visible=true`；
点击 500ms 内 `toast「继续：已把上一句接着往下发」` + 按钮收回 + 聊天多一条「继续」+ 新一轮在跑。

门禁 101/101；typecheck 三份过；`test:dsh-client-services` 28/28（新增一条 `remote.<ns>` 属性）。
`tests/dsh-client-services/program.ts` 因这条到 512 行，已挂「超标待拆分」标记。

## 20:05 T-394 刀 E：`ctx.inject` 的回调参数是 ctx，不是服务字典 —— 成对插件终于真跑起来了

一条单行根因把判据 4 打通了：清掉加载器失败记忆后，真因是 `ctx.effect is not a function`。
`client-resume-button` 的 `applySurface` 第一句就 `ctx.effect(...)`，而这个 `ctx` 是 `ctx.inject(names, cb)`
回调收到的参数 —— 我们塞的是「服务字典」（只有值、没有动词），cordis 里那个参数是 **ctx 本身**。

- `createDshLifecycleSeat` 加 `composeScope(scope, names)` 钩子；`client-host` 用「再造一个门面」实现：声明位临时扩容到 `injected + names`，其余动词照旧。
- 真机（dev）：`loader.sync` → `loaded: ["client-resume-button"]`、`failed: []`；造一次「发送→停止」后，DOM 出现
  `button[aria-label="继续上一轮未完成的任务"]`，位置正是 `composer.input.right`。**刀 A/B/C/D + 刀 E 全链路到顶了。**
- 还没好：点下去没有新一轮跑起来（handler 是「再发一遍」路径，`dispatchNextQueuedMessageForSession` 大概返回 false，错误被插件吞了）。下一刀把它做成「看得见的失败」。
- 门禁 101/101，`typecheck` 三份过，`test:dsh-client-services` 27/27、`test:client-plugin-loader` 7/7。

## 21:40 T-394 刀 A/B/C：`$mount` 真挂上了，`resumeButton` 有了第一个真 handler

刀 4 的清单摆着，但成对插件不是「补两个服务」的事 —— `apply` 第一句就是 `ctx.remote.$mount(...)`，
`$mount` 挂不上，后面一行都不会跑。所以这把刀先把链路造出来：

- **刀 A**：新建 `dsh-remote-service.ts`，`createDshRemote(handlers)` + `installDshRemoteHandlers()`。
  handler 表由宿主填，**表里没有就整批 reject 并点名**；descriptor 的 `id` 带包名前缀
  （`client-resume-button#resumeButton/resume`），所以先按 `id` 查、再退回 `namespace/method`。
  原来那个一律 reject 的 `createDshRemoteStub` 删了。
- **刀 B**：座位表新增 `composer.input.right`（`conversation.input.right`），输入框右侧真挂了 `<SlotOutlet>`；
  `useProjection` 作为座位标准 prop 注入；`ClientPluginLoadInput` 增 `servicesProvider`（活查）——
  插件是**先** `$mount`、**后** `ctx.inject(['remote.<ns>'])`，装载前的快照永远等不到。
- **刀 C**：第一个真实宿主能力 `resumeButton/resume`。语义差异写进单据：dsh 是续同一轮，
  我们是「把上一句再发一遍」，**聊天里会多一条「继续」**，看得见。

门禁：`npm run typecheck` 三份干净、`npm run ci:checks` **101/101 通过**（含 500 行上限、mojibake）。
单测补了三条（缺能力点名 / 真挂上+位置传参+dispose / 座位双向反查）：
`test:dsh-client-services` 27/27、`test:slot-registry` 14/14、`test:dsh-module-loader` 24/24。

**未验**：判据 4（真机上 `client-resume-button` 出按钮、点了真续一轮）—— 要 dev 复验。

---

## 20:20 T-393 刀 4：服务图清单出来了，先定「最小可跑集合」再动代码

扫了 dsh `packages/**` 的 `export const inject`（98 个服务名）与 `super(ctx,'…')` / `reflect.provide`（112 个定义点），
按「定义文件在 `src/client/` 还是宿主包」分成两堆，写进 `T-393.md` 的刀 4 张表：

- **已有 5 个**：`slots` / `locale` / `remote`（形状）/ `sessions`（只有 `list`）/ `theme`；
- **client 侧缺口 ~25 个**，高频前三：`configForms`(17) `sidebarRight`(10) `uiWorkspace`(9)；
- **host 侧缺口 ~78 个**，分四族：agent 运行时（`tools` 38 / `systemPrompt` 20 / `agents` 16）、
  `invariants`(38)、会话对象层（`sessionProjections` 14…）、21 个 `remote.*` 命名空间。

三条结论（已当约束写进单据）：

1. 纯 client 路能走，成本可控 —— 下一步只先补前三个高频 client 服务，每补一个拉一条真插件验；
2. 成对插件不是「补两个服务」的事：`remote.<ns>` 要么用壳自己的语义实现（如 `resumeButton`
   就是「从历史会话继续」），要么把 dsh host 搬进来（无边界的，不遑）；
   **刀 5 = 挑 `resumeButton` 一个 ns 做第一个「成对也能跑」的样本**；
3. `invariants`(38) 不当指标：给空实现就能过 inject 检查，但那是在重造「静默成功」。

本刀是取证刀，不动运行代码。

## 20:05 T-393 刀 3：一条市场插件真画进我们的侧栏了

装了 `@linxin666/dsh-client-ui-session-id`（市场「会话 ID」，纯浏览器、只读），
**装完不重启**，它自己画在左侧栏底部：图标按钮 → 点开是搜索框 / 会话列表 / 「当前」标记 /
完整 ID / 复制按钮，样式也是它自带的 CSS module。

三处真缺口（都是红条与分类器告诉我们的，不是猜的）：

1. **`sessions` 服务**：只做 `list` 一个 SnapshotStore（照 `SessionListState`），
   数据源是聊天 store，活动会话记 `retainedBy.mainView = 1`；二十来项 `ISessions` 一项不假装。
   按签名去重 —— 否则流式帧会把插件按帧重渲染。
2. **`sidebar.footer.action` 座位**：座位表加 `sidebar.footer`，落点是侧栏底部设置按钮上方。
3. **组件 props**：`slots.register({ inject, locale })` 以前收下就扔了，于是组件里 `t(...)` 是 undefined，
   整块崩成「t is not a function」。现在 `SlotEntry.composeProps()` 渲染期现算 `{ ...inject(), t }`。

分类也跟着变了：同一条插件从 `needs-missing-service ['sessions']` → `client-only`。
单测 4/4（`test:dsh-sessions`）。

## 19:20 T-393 刀 1：市场卡片能说出「它缺哪一半」

以前只有执行后才知道（`$mount` 抛错落日志）；现在拿到产物源码、**求值之前**就分三档：
`client-only` / `needs-host-runtime` / `needs-missing-service`。

真机（dev 9334，`__wcDshClient.capabilities()`）：

```
client-resume-button      needs-host-runtime   ['resumeButton']
dsh-550c-boot             client-only
dsh-agent-plugins-market  client-only
```

市场页上「断点续跑按钮」同时挂「可运行」+「需要 dsh 宿主服务」，
「550C 开机动画」「Agent Plugins 市场」只挂「可运行」。

两个当场抓到的坑：

- **带点的服务名不能直接报缺**：市场插件 `inject` 里写的是 `remote.credentials`，
  第一版判成「缺服务」，但它要的根段 `remote` 我们有 —— 改成「根段在就不算缺」。
- **CDP 取证拿不到跑着的实例**：HMR 后 `import()` 是另一份模块，`clientPluginLoader()` 回 null
  （第一次验证还能读到三条，重载后就成空数组）。现在 boot 把 loader 挂到
  `globalThis.__wcDshClient`，取证一律读它。

单测 9/9（`test:plugin-capability`），门禁 100/100。

## 19:05 T-393 方向调整：不把「成对插件」当不支持

用户定调：市场里不能给一大批插件打「仅 dsh 可用」然后完事。所以 T-393 §四/§五 改口：

- 不再把「不移植 dsh host 运行时」写成结论；改成「不搬源码」，因为**这些包 npm 上都有**：
  `dsh-typert-protocol@0.1.0-rc.6`（只依赖 cordis + invariants）、`dsh-session`（无依赖）、
  `dsh-llm`（只有 schemastery）；真正的成本在服务图（`agents` 来自 dsh `packages/core/agent`）。
- 新增刀 4：先出「最小服务图清单」，再决定怎么接 —— 不先写代码，否则就是无边界的移植。

## 23:45 T-393 刀 2：装上没激活不再「什么都没发生」

`ctx.remote.$mount` 以前静默返回，插件以为挂上了，真正炸点跑到第一次调用；
而 boot 又不传 `onFailure` —— 用户看到的就是「装完了，屏幕没变」。

现在：`$mount` 抛人话错（指名 namespace + 「插件已装上，这一半用不了」），
boot 默认把它落日志。真机第一轮只剩一条：

```
[dsh-client] client-resume-button 装上但没激活：需要 dsh 宿主服务「resumeButton」…
```

顺手治了两处噪音（都是真机日志里看出来的）：

- 「同一 id 重复注册」不再当失败 —— StrictMode 双跑 / 热更 / 重装都会命中，
  报了就让每个正常插件都显示「没激活」。
- `onFailure` 归属改用外层 extensionId —— 以前用产物自报 id，
  日志里真的出现过「market 装上但没激活：client-resume-button: …」这种张冠李戴。

单测 26/26 + 24/24，门禁 99/99。

## 23:15 T-393 立项：「能用」要拆开说 —— 成对插件卡在 host 半

期 2 收口后在真机上装了两个 `ui` 类套件（都走市场插件自己的 `install` 路由，200 + 自动启用）：

| 套件 | 结果 | 原因 |
| --- | --- | --- |
| `client-resume-button` | 装上了，composer 没按钮 | `apply` 第一句 `ctx.remote.$mount()`；host 半 `extends TypertRemoteService`、`inject: ['agents']` |
| `dsh-550c-boot` | 装上了，没片头 | client 半要 `dsh-client-ui-settings`（我们没这个服务） |

所以「从市场装一个插件，我们能用」不能当一句笼统判据：**纯 client 插件能跑，
成对插件（host 半要 dsh 运行时）跑不动**。而把 `dsh-typert-protocol` / `agents` / `llm` 搬进来
等于在壳里跑半个 dsh，不属这个迭代。

定三刀：装前分类（扫产物源码判 `client-only` / `needs-host-runtime`）、
`$mount` 不再静默成功（改成「缺宿主服务」状态让面板看得见）、
纯 client 类跑到真画出来（截图判据）。明确不做：不移植 dsh host 运行时、不写假 remote。

## 22:40 T-392 期 2：「安装」不再打到 404 —— 从市场插件自己的界面装上、启用、概览当场变绿

四条写入路由上真机（dev 9334，CDP 直接调垫片，一轮卸→装）：

```
tab-layout/set   200  { ok: true, hidden: [lsp], order: [9 项完整] }
install 假 id    400  "市场目录里没有「does-not-exist-anywhere」"
uninstall 假 id  400  "没装「does-not-exist-anywhere」，无从卸载"
install client-resume-button  200 { ok: true }  693ms
再读 store：enabled=true   overview: installed 1→2, enabled 1→2
```

**装完先 `loadExtensions()` 再回 ok** —— 插件拿到 ok 立刻重读概览，晚一拍就会把刚亮的
「已安装」闪回「安装」。**装完自动启用** —— 装配线落盘默认停用，市场卡片写「已安装」
而面板里什么都没有，dsh 装完即生效，照它来。

**仍然不假装**：没接能力回 501，没来源回 400，卸不存在的回 400，三条都带人话原因。

已知未接：`client-resume-button` 的 client 组件要 session 选择态，
`SessionEntry` 抛 `reading 'selection'` —— 属 T-390 客户端门面字段缺口，不在这道刀。
单测 25/25，typecheck 三份干净，门禁 99/99。

## 21:55 T-392 期 1：市场插件咬上真数据（141 张套件卡）

三条只读路由上真机：

```
overview     200  all=141 installed=1 enabled=1
tab-layout   200  hidden=[] order=[market,skills,…]
progress     200  idle
tab-layout/set 404  ← 写入是期 2
```

设置→主题外观底部：不再报「读不到状态 / tab layout failed: 404」，
列出 141 张卡（名称 + 描述 + 来源 + 「安装」），页签行也在。

**两个刻意的「不填」**：

- 卡的 `surfaces` 计数全 0 —— 我们没扫过套件内容，填个假数面板就会说「带 3 个技能」而点进去一个没有；
- 没实现的写入路由仍是 404 —— 假装成功会让用户以为装上了。

数据层由 `client-plugin-boot` 注入（市场目录 + 已装清单），`dsh-host-routes` 保持纯函数：
每请求现算处理器，插件先于注入被求值也不会掉。单测 21/21，门禁 99/99。

下一个动作很明确：卡上那个「安装」现在还是 404 —— 期 2。

## 18:30 T-391 市场插件真画出来了：白屏、`reading 'selection'`、座位叠三份全是我们的锅

三处错，一层套一层，都是先取证再动手：

| 表象 | 真因 | 修法 |
|---|---|---|
| 整壳白屏，栈里只有 `SessionEntry` | esbuild 的 `__toESM` 只拷 `getOwnPropertyNames`，我们的 primitives 是 Proxy 且没拦 `ownKeys` ⇒ 拷出一个没有任何图标的对象 | Proxy 加 `getPrototypeOf` → 另一层「任何名字都有」的 Proxy（原型链拘不到拷） |
| `reading 'selection'` | 插件直接 `fetch('/api/agent-plugins/extension-presets')`，相对路径落到静态兜底：**回 HTML 且 200** | `dsh-host-routes.ts` 接管 `/api/` 前缀，没实现的回 JSON 404 |
| 设置页三个一模一样的 section | 并发 `sync` 在 `installOne` 的 `await` 处同时看到空表 | `sync` 排队 + `installing` 集合 |

真机结果（dev reload）：座位兜底条 3 → 0；`sidebar / chat.frame / composer.input.left /
settings.section` 各一份；设置页底部**市场插件自己画出来了**（市场·技能·专家… 九行页签）。
它自己报「读不到状态 / tab layout failed: 404」—— 不是崩，是数据没有。

三刀分别提交（`__toESM` / `/api` 垫片 / 并发座位），单测 15 条，`typecheck` 三份干净，
`ci:checks` 全过。

**下一步不是 41 条路由（那是重写市场）而是 [T-392](requirements/T-392.md)**：
跑它的 host 半需整套 dsh 运行时（`probe-market-host-half.mjs` 实测缺 `@deepseek-ai/dsh-session`），
所以我们分期把「宿主对插件承诺的 API」补上：只读三件 → 装/卸 → mcp 族。

## 17:20 T-389 安装流水线真装验到失败路径（判据 3/4 先结一半）

真机（dev，`dsh-agent-plugins-market@0.15.3`）：点安装 → 进度条跑 → 装到
`~\.wishful-work-dev\extensions\dsh-agent-plugins-market\`；失败路径回 `failed` + 目录清理。
取消路径待 T-392 期 2 一起验（那时安装也从插件自己的界面发起）。

## 19:27 T-376 紧凑档收起抖动：过程块两个分支合并成一个折叠面板

**先取证，再动手**（dev 实机 1440×940，紧凑档）：

- rAF 采样外层滚动容器 58s / 3470 帧：`scrollHeight` 整段**只变了 4 次** —— `+413 / +249 / −227 / −100`，
  而且每条都满足 `Δst == Δsh`。**贴底跟随是精确的，不存在 `scrollTop` 回跳或离底穿越 0**。
  ⇒ 抖不是跟随策略的问题，是**高度本身在一帧内跳几百 px**。
- 20Hz 采样 DOM 里带 inline `transition` 的 div（即 `CollapsibleHeightPanel` 实体）：**全程 0 个**。
  ⇒ 那两次收缩根本没经过 0.2s 高度过渡。
- 根因坐实于 `execution-process-block.tsx`：`:68-74` 流式态直接把 `children` 裸渲染（无面板），
  `:76-107` 完成态才换成「汇总按钮 + 面板」。面板到完成态才第一次 mount、初始 height 0，
  「展开→收起」是**组件替换**而不是折叠，掉的那 227 / 100 px 就是它。

**改法（方案 A）**：合并两分支，只让 header 条件渲染，内容**始终**由同一个 `CollapsibleHeightPanel`
承载 —— 结束时 `expanded` 变 false，面板从当前像素高度过渡到 0（Closing 分支先锁 `measured` px）。
流式态视觉不变：header / 左边框 / 70vh 封顶仍按 `!isStreaming` 挂。

**验证**：同一会话、同一 prompt 重跑，最大单帧收缩 **−305 → −50**，收缩事件数 3 → 2。
`+413` 的**展开**仍是单帧（`CollapsibleHeightPanel` 的 open 分支写 `height: auto`，0→auto 不可过渡）——
那是面板自身的既有行为、影响四个调用方，不在本单范围，已记在 §八。

`npm run typecheck:web` 干净；`npm run ci:checks` **86/86**。

---

## 18:53 T-375 插件中心：弹窗放大到 1120×780，安装来源支持 GitHub / tarball

**窄的根因**：`ui/dialog.tsx:56` 的 `DialogContent` 基础样式带 `sm:max-w-lg`（512px）。我们原来写的是
无变体的 `max-w-[calc(100vw-4rem)]`，两者不是同一组，tailwind-merge 不覆盖 ⇒ 桌面端宽度恒被压成 512px。
改成同变体 `sm:max-w-[calc(100vw-2rem)]` 后实测 **1120 × 780**（视口 1440×940）。

**安装来源**：dsh 的安装入口本身就是 `pnpm add <spec>`，spec 除包名外还包括 GitHub 简写 / GitHub URL /
SSH / tarball（`guided-plugin-installation.zh.md:13`）。新增 `lib/extensions/install-spec.ts`：

- `parseInstallSpec()` 归一化成 `npm i` 认的写法，GitHub 一律折成 `github:owner/repo`（`/tree/<ref>` → `#<ref>`）；
  本地路径不在这里接（提示走「设置 → 插件 → 安装目录」），认不出来给**码**（`empty` / `local-path` / `space` / `bad`），文案在渲染端翻译。
- 市场页搜索框下面那一行就是它：填了就实时显示真正会跑的 `npm i …`，认不得就说明为什么、按钮禁用。
- `buildInstallPrompt(item)` 改为「有 `npm` 按包名、只有 `repo` 按 GitHub」——**推翻 T-370「27 条只有 repo 的不给装法」**
  的保守裁定：装不装得成由装完的实况决定，不该在列表里先判死。
- `extension.json` 的 `entry` 示例不再拼 `node_modules/owner/repo`（那路径不存在）：github / tarball 装进来的目录名
  由包自己 `package.json` 的 `name` 决定，留占位让 agent 看新出现的目录。

**真机（dev）**：`owner/repo` 与完整 GitHub URL 都显示 `npm i github:…`；`a b` 显示「地址里不能有空格」且按钮禁用；
点「安装来源」→ 弹窗关闭、跳到「插件安装」会话、草稿里正是那条指令且**未自动发送**（判据 5 的 T-371 §四 行为不变）。
`typecheck:web` 干净，`ci:checks` **86/86**。

## 20:35 T-374 快捷方式图标上的箭头（shell 自带，不是我们叠的）

先取证再动手：把 `launcher:search('chrome')` 的 `iconDataUrl` 解成 PNG 存盘，
**改前就带箭头**——而我们本来就没传 `SHGFI_LINKOVERLAY`。

结论：箭头是 shell 给 `.lnk` 图标自带的，那个标志只负责再加额外 overlay。
主仓没箭头是因为 `app.getFileIcon` 解析的是快捷方式的**目标**。这里照做：

- `launcher/icons.rs` 新增 `shortcut_target()`：`IShellLinkW` + `IPersistFile::Load` 拿到目标路径，
  `extract_icon()` 对 `.lnk` 改为对目标取图标。COM 用 `OnceLock` 只初始化一次，
  `RPC_E_CHANGED_MODE`（线程已是 MTA）不算失败；只处理 `.lnk`，`.url` 没有本地图标资源。
- `Cargo.toml` 新增 `Win32_System_Com`。

真机对比：Chrome 图标 48×48 纯 logo，箭头没了、主体未变；`plan.md` 这类普通文件的
编辑器关联图标照旧。缓存是进程内内存态，重启即新图。`ci:checks` **86/86**。

## 19:40 T-373 快捷键注册失败要能被看见（Alt+Space 在回退车道上是假成功）

同事机器上按 `Alt+Space` 弹系统菜单，作者本机正常。根因不在注册失败，而在**回退车道会假报成功**：
`RegisterHotKey` 对 `Alt+Space` 返回成功，但按键在消息队列里先被 `DefWindowProc` 解释成 `SC_KEYMENU`，
已无可抢（T-308 的注释里就写过这一条）。钩子车道没这个问题——它是按键进队之前就吞掉。

- `shortcuts.rs`：`SYSTEM_OWNED` 表 + `is_system_owned()` / `normalize_accelerator()` /
  `blocked_by_system()` / `with_blocked()`。`register_toggle` 在回退车道上遇到系统独占键**记失败并跳过**。
  `SYSTEM_OWNED` 只收实打实确认过的五个（`Alt+Space` / `Alt+Tab` / `Alt+Escape` / `Alt+F4` / `Ctrl+Escape`）——
  多收一个就多劝退一个本来能用的组合。3 个单测盖住归一化与判定。
- 三条 `launcher/main-window/clipboard` 的 `*-config` 通道统一回 `shortcutBlocked`（形状一致，前端不用分三套判法）。
- 设置页新增 `BlockedHint`：黄色提示条 + 列出组合 + 说明「Windows 自己占着这些键，换一个试试」。
- 诊断开关 `WISHFUL_WORK_NO_SHORTCUT_HOOK=1`：强制走回退车道。没它，「安全软件拦钩子」那类机器没法复现。

真机（dev，带诊断开关构造回退车道）：设 `Alt+Space` → `shortcutRegistered:false`、
`shortcutBlocked:["Alt+Space"]`，设置页黄色提示真的画出来了；改成 `Ctrl+Alt+Space` → `registered:true`、
提示消失，**按下后 `EnumWindows` 抓到 VISIBLE 的 `快速搜索` 窗口**。钩子车道上同样配置不误报（`blocked:[]`）。

未验：钩子车道「手按能唤出、不弹菜单」——钩子主动过滤 `LLKHF_INJECTED`（防递归），
`SendKeys`/`SendInput` 造不出可测按键，自动化到不了这一层，留给作者手验。
`ci:checks` **86/86**。

附记（未登记）：反复用注入的 `Alt+Space` 触发系统菜单后，dev 渲染层 CDP 连 `1+1` 都超时，
壳进程与窗口都还在，重启即恢复。

## 18:05 T-371 左侧栏「插件」入口 + 插件中心弹窗（已安装 / DSH 市场）

左侧栏原来的「搜索」改叫「插件」，点开是弹窗：两个 tab（已安装 / 市场），布局照 dsh 的
`ui/plugins/plugins_screen.dart` + `market_tab.dart`。搜素框不再在侧栏（`SearchDialog` 整块未动，退役留给单独裁定）。

- 市场数据：渲染端直连 `dsh-market.com`（上游 `Access-Control-Allow-Origin: *` 实测过），
  139 条、7 个分类、缓存 5 分钟（TTL 对齐上游 `max-age`）。排序用上游 `rank`——`api/npm-downloads`
  只覆盖 5 个包，按下载量排会把其余 134 条全挤到后面。
- 安装：不自写 npm 安装器（留给 T-370），也不替用户按发送键——把写准的指令**填进
  「插件安装」会话的草稿**，用户看过、改过再发。
- `category === 'ui'` 的条目带「仅 dsh 可运行」徽章：它们往 dsh 界面里插槽位，本壳跑不了，不装比装坏好。

真机验出来的两个问题（都当场修了）：

1. **刷新失败被静默吞掉**。`fetchDshMarket` 的 `catch: if (cached) return cached` —— 
   组件收到的还是「成功」，点刷新后看到的还是旧目录。改成回退时打 `stale: true`，
   面板给一条「刷新失败，下面还是上次的目录」，列表照旧可用。
2. **指令落不进输入框**。原本用 `pendingInsertText`，切会话时那块被**草稿恢复**冲掉了。
   改成直接写该会话的草稿（`setInputDraft` + `getSessionInputDraftKey`），水合时命中缓存。

验证：`typecheck:web` 干净、`ci:checks` **86/86**；CDP 探针逐条过——侧栏有「插件」无「搜索」→
弹窗两 tab → 已安装 4 条 + 开关切/复原免重启 → 市场 139 条 / 分类 7 个 / 搜「todo」剩 1 条 /
「安全」剩 4 条 → 断网无缓存整页错误 + 重试、有缓存给 stale 提示 → 点安装跳「插件安装」会话、
输入框拿到 1143 字符指令且**未发送**。

未验：真机把插件真装进去（会动本机扩展目录，属 T-370 端到端）。

## 17:35 T-368 / T-369 / T-367 三刀：执行面最后两个缺口收口

T-297 判据 4/7 那两个红，今天全部补上：

- **T-368**（判据 7 那一半）：插件缺 inject 服务不再静默。cordis 的 pending 语义不改，
  只把「等不到」如实报出 —— 错误文案点 inject 名（`依赖未提供的服务：fs`），
  另加一条「加载成功但没注册任何工具」。真机四条判据全绿。
- **T-369**（验证 T-368 时撞出的新 bug）：清单带 UTF-8 BOM 就解析失败。
  记事本 / PS 5.1 写出来的 `extension.json` 一律读不了 —— 这正是「用户自己装插件」这条路的入口文档。
  C# 三处收进一个 `ReadManifestDocument`，TS 一处剔 BOM。
  **反向验证过**：把剔除逻辑关掉，新加的用例立刻变红（`'0xEF' is an invalid start of a value`）。
- **T-367**（判据 4）：扩展的 `systemPrompt` 片段真正接进请求。
  出口 → `list-tools` 带 `sections` → `AgentLoop` 走反向通道取 → `PromptBuilder` 追加
  `<extension_prompt>` → 同时进 `ComputeKey`（不进键就是「装了要重启才生效」）。

两个决定的来由：

1. T-367 没有按单子写的去改 `mcp-capability-bridge`：那条路只服务 `use_capability` 的发现，
   进不了 C# 侧组装的 system prompt。改它等于多养一处。
2. T-369 只剔 BOM，不做容错解码 —— 静默修坏文件比报错更糟。

验证：`dotnet build` 0 警 0 错、`typecheck:node`/`web` 干净、`ci:checks` **86/86**；
新增 `WishfulClaw.ExtensionPromptRegressionTests`（10 条）+ `bom-tool` 用例（3 条）。

**执行面（判据 1~9）到此处全绿**；市场面（判据 10~13）仍未开始。

## 17:40 T-297 执行面实施＋真机验证：7 条绿，2 条红把两个真缺口顶出来了

执行面 8 处落点全部写完（Cordis 运行时、方法表、sidecar 接线、reverse.rs 真转发、bridge/Discovery/Executor/ToolProvider 四层）。
校验：`dotnet build` 0 警 0 错、`typecheck:node`/`web` 干净、`check:rust` 过、`ci:checks` **86/86**。
真机手段：dev 数据目录里直接装**上游真实 npm 包**（`@deepseek-ai/dsh-tool-todo` + `dsh-tool-fs`），
esbuild 打 CJS 探针直接调 handler（等价壳内 `use_capability` 那条路），证据写进 T-297 §九。

**判据 1/2/3/5/6/8/9 过，4/7 代价是两条新单：**

- **T-367**：`state.sections` 只写不读 —— `systemPrompt` 片段收集了却进不了请求。
- **T-368**：插件缺 inject 服务时 cordis  `fiber.state === 0`（pending），不报错、不出工具、`errors` 也空。

**判据定成可判定事实而不是「跑通了」，才是这轮真正的收获。** 两条红都不影响工具调用，
只看「能调通」的验收一定把它们放过去 —— 它们分别属于「收集了但没出口」和「该报的错没报」。

**执行面剩余工作就这两条**，做完判据 1~9 才算完整。市场面（判据 10~13）未开始。

## 16:05 T-366 验收清算：19 条「待真机」是收尾漏的回写，不是漏的验收

**开这个迭代时我以为是 19 条没验，翻完发现是验了没写。**

三条证据对不上：

- `t3-iter-7/plan.md` 表格：T-338「真机通过 2026-11-17 09:49」、T-339「五档列宽真机 0 残留，32 条」
- `requirements/T-338.md` 状态行：`✅ 已修（待真机验收）`
- `requirements/T-343.md` 状态行：`✅ 已修复（2026-11-16 20:10 实施，待下个包真机复测）`

同一个事实，总表是新的、单据是旧的。t3-iter-7 收尾把力气全花在出包链上（版本号六处、门禁、打包、合并、打 tag），单据回写排在最后就漏了。

老大 15:58 给了口径：「文档欠账直接处理了，那是上个迭代收尾欠的，不需要再去开 dev 测试」。所以这一刀**只改文档，不跑 dev、不碰代码**。

回写分四类，不是一刀切「全绿」：

| 类型 | 条数 | 写法 |
|---|---|---|
| 已有真机结论 | T-338 / T-339 | `✅ 已修（真机通过 <日期> —— <证据>）` |
| 断言级验完、随 2.0.2 出包 | T-343 ~ T-355（13 条） | `✅ 已修复（N 条断言；2.0.2 出包销账）` |
| 有外部依赖 | T-356 | 写清依赖：要登录 workbuddy 账号才观察得到真实签到请求 |
| 确有没跑的一条 | T-362（SSH 文件树）/ T-365（pty 40 列折行） | 写清没跑的是哪条、并入哪去，不硬签 |

连带把 `t3-iter-7/plan.md` 的 13 处「真机待下个包」和 `docs/progress/t3-iter-7.md` 接手清单里 T-330/T-331 一并改掉 —— 单据改了总表不改，等于白改。

`t3-iter-7/changelog.md` 里 11 处同措辞**按设计留着**：那是历史日志，记的是当时的事实，改它就是篡改历史。同理 `dev-feedback.md` 里那句叙述也不动。

**验证**：单据 `> 状态` 行 grep `待.*(下个包|真机|验收|复测)` → **0 条**；`plan.md` / `progress` 清零；只剩 changelog 的 11 处历史日志与 dev-feedback 的 1 处叙述，均为预期。代码零改动。

**顺带开的骨架**：`docs/plans/t3-iter-8/`（plan + changelog + requirements/T-366），分支 `dev/t3-iter-8` 从收尾后的 main `8437fde` 切出。

## 2026-11-18 · T-383 主题运行时（三刀）

- **覆盖单位定成「单个 token」，而不是整套预设**。理由：预设是编译期常量，插件只想改一个色就必須整套重写，
  等于把我们的配色推平。逐 token 胜出的代价只是多一层 Map，收益是「没声明的继续用基线」。
- **缺明暗档位不写空值**。试过写空，效果是没配 dark 的插件在暗色下把元素弄成透明 —— 比不生效更难看。
  现在的口径：缺档 = 不覆盖。
- **弹窗镜像走 `localStorage` 单写者**，不新增 Rust 通道。代价是 `storage` 事件能否跨 webview 传播没实测，
  所以判据降级为「重开弹窗必生效」，实时跟随当作加分项，不写进承诺。
- **取消原判据 4（弹窗 `settings:get` 降为 0）**。预设与明暗只能从设置里来，强去就是新开一条快照通道，不划算。

## 2026-11-18 21:xx · T-394 刀 G/H：市场插件自己画出来了

**这一刀之后「让市场自己画」不再是口号**：设置 → 主题外观页底部，141 张套件卡（套件名 / 描述 /
来源标签 / 安装按钮）全是市场插件的 React 组件画的，我们只给了 `settings.section` 座位和
一份 `--dsw-*` token 映射。`data-dsh-missing` 占位图标 = 0。

- **搬源码，不重写**。dsh 的 `@deepseek-ai/dsh-client-ui-primitives` 是 MIT、纯 React、Cordis-free，
  只认 `--dsw-*`；插件实际 require 到的成员 37 个，我们原来只补了 5 个。重写它等于拿自己的时间换别人的 bug。
- **token 映射只做单向**（`--dsw-*` → 我们的 `--background/--foreground/…`）。反向会让插件改我们的主题，
  那不是「适配插件」，是被插件改造。
- **HMR 后不认领旧账本**。刀 G 把 ModuleLoader 的账本提到 state 上、新 host 接管自家旧门面；
  但复用旧账本会让热更「看着成功、实际还是旧实现」—— 宁可让插件重新装载一遍。
- **`typeof === 'object'` 这类断言一律换成「能不能渲染」**。原版 `Button`/`Tooltip` 是 `forwardRef`，
  断 `typeof` 断的是实现细节，不是我们要保证的事实。
- **座位位置是我定的，不是 dsh 定的**：`settings.section` 现在挂在主题外观页底部；老大要的市场入口
  在左侧栏「插件」弹窗里。挪不挪，等裁定，不擅自改（记在 T-394 §九「还欠的」1）。


