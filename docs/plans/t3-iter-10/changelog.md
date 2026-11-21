# t3-iter-10 变更日志

> 本迭代从 2026-11-20 起。此前的日志在 [`../t3-iter-9/changelog.md`](../t3-iter-9/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

## 09:5x 三条真 bug 立单（T-453 / T-454 / T-455），a 条查出来早修好了

老大一句「真 bug 已经登记成需求文档了么」点到痛处：上一轮我只在 `backlog.md` 里列了张表，
没按模板立单。登记不是列清单 —— 需求单必须六节齐备（现象 / 根因 / 影响面 / 修法 / 验收判据 / 不做什么），
否则下一个人拿到的只是一句「以后要修」的备注。

**立单时先查历史单，救了三条里的两条**：

| 原记项 | 查证结果 |
|---|---|
| a 宿主路由没兜住插件 `/api` 子路径 | **已被 T-444 修掉**。`client-plugin-boot.ts:246` 的 `createConnectionRouteHandler` 就是干这个的，`:438-440` 挂在 `/api/*` 最后一遭；T-444 真机三判据 2026-11-20 全过。**不立单，在台账里标已阴** |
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
