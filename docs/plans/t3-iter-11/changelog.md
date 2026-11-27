# t3-iter-11 裁定与口径流水

> 只记「做了什么决定 + 为什么」。改哪个文件不用记，版本库里有。

## 2026-11-25

- **10:15 侧栏市场位置只归官方 dsh 市场，不存在「自制市场兜底」**。老大原话：「自制市场指的是设置页→插件→插件……插件市场这里就是给 dsh 官方市场的位置，不存在自制市场兜底一说」。据此把 T-432 判据 5、T-458、T-464 §六 里「崩了给兜底市场」的口径全部作废：崩了就报错。
- **10:16 官方市场由用户自己安装、自己启用，不内置、不代装**。核实过正式包确实没内置（`bundle.resources` 只有 worker/sidecar/es），`dshmarket` + `install` 在 renderer/rust/C# 里 0 命中，故本条是**守住现状**，不是拆掉什么。写进 T-488 §六 与 plan §五。
- **10:23 侧栏内置入口固定叫「插件市场(DSH)」**，官方市场装载后让位给插件自己的名字（T-464 让位逻辑不动）；**不做状态化改文案**（不叫「安装插件市场」/「启用插件市场」）。否决了「按状态改名字」的做法：名字一跳一变，用户找不着入口。
- **10:23 设置页那个位置叫「自定义扩展」**（`ExtensionPanel`），不是「插件」子项（`AppPluginPanel`，内置 Image/Browser/桌面控制）。后两个是两回事，agent 写出来的插件落在「自定义扩展」。
- **10:23 装完即启用，保持 T-459 不变**。原以为 10:16「自己启用」意味着装完要停在启用卡，问过老大后定为「装完肯定是启用」。代价记一笔：启用卡因此只服务「硬盘里早有、记录未启用」这一种情形（升级迁移、手拷目录）。
- **口径变更：`marketSurfaceCrashed` 那句「下面是内置兜底市场」删掉**。它当时在说真话（那时确实有兜底），现在已经是谎话；留着会让人以为还能兜底。
- **试过不行的做法：把 `dsh-market.ts` 数据层一起删**。不行 —— `client-plugin-boot.ts` 的宿主 API（`catalog()`、`specOfSuite()`、`write.install`）仍在用它，删了官方市场插件的安装路就断。所以只退役 369 行的界面，186 行数据层留着；`tests/dsh-market-entry` 因此也留着。
- **试过不行的做法：启用/重试直接用 `manifest.id`**。不行 —— `ExtensionInstance.id` 才是 `updateExtension` 与 loader 认的键，`manifest.id` 是插件自报名，第三方壳里两者可以不同（`a650d58` 改回实例 id）。
- **补一个形态：boot 未完成时先给 3 秒宽限**。否则开机秒开市场页会把「还在加载」报成「崩了」。这不是兜底，是同一态的时间下限。
- **11:00 T-489 根因不是「文件没打进包」，是 CORS**。exe 内嵌表里 `xterm-DOrYoP_4.css` 与 `FreeChatPage-nWtAUGwW.js` 都在，磁盘也在；真正的原因是 Vite 5 给动态 CSS 生成 `crossorigin=""` 的 `link`，而 `tauri.localhost` 不带 `Access-Control-Allow-Origin` ⇒ `error` ⇒ 整条 `import()` reject。据此否决了「重新打包就好」的判断 —— 重打多少次都一样。
- **11:10 修法选「静态化 + 全局兜底」，不选 `cssCodeSplit: false`**。一把梭会把 `override-bridge`（230 KB）与 `setup`（146 KB）全塞进首屏，与 T-026 正相反。改成：xterm 样式静态并入 index CSS（+5.2 KB），其余动态 CSS 交给 `vite:preloadError` 兜底降级。
- **11:12 兜底只管 CSS，不管 JS**。`vite:preloadError` 对 chunk 加载失败也派发；一律 `preventDefault()` 会把「JS 真没加载上」掩盖成白屏无日志。所以按 `Unable to preload CSS` 前缀精确放行。
- **11:14 两刀合并进一笔的诱惑被否掉**。刀 1（兜底）与刀 2（静态化）虽然同根因，但刀 1 改了启动路径、刀 2 只搬样式，回滚粒度不同，仍分 `e68fcbd` / `7787a9c` 两笔提交。
- **11:19 T-490 的定性：不是插件代码坏了，是取源码那一步没兜住**。查证后插件求值/`apply` 抛错早被 `client-host.ts:383` 接住并返回 `{ok:false}`，那层是对的；漏的是 `fetchBundle` 的裸 `await` 与 `syncOnce` 「只有 finally 没有 catch」——异常一冒就跳出整个 for 循环，后面插件全不装且失败账不记。
- **11:21 只修「不连累 + 有日志」，不做失败 UI**。给侧栏/设置页加「加载失败」提示要动 store 结构与三处消费方，属另一件事；本单按最小面收。
- **11:23 刀 3 不是重复劳动**。刀 2 之后 loader 已逐条兜住，但入口是 `void sync()`，任何漏网错误都会变成一条没有上下文的 unhandled rejection —— 最后一道网必须自己接。

- **13:47 纠偏：这不是缺函数的 bug，是我们在自己实现 dsh 已有的东西**。老大原话「现在我们好像是走错了路，把 dsh 所有的东西都打算自己实现去了」。同文件里 `fs`/`skills`/`credentials`/`connection`/`subprocess`/`llm` 全是 `ctx.plugin()` 挂官方包，只有 `webServer` 是手写桩 —— 违背我们早就写下的原则。方案改挂官方 `@deepseek-ai/dsh-host-webserver`（A1+B1），不补手写成员。
- **13:50 刀 0 探针实测通过**（`.wishful-work/notes/probe-webserver.mjs`）：vendor cordis **4.0.5** 挂 `dsh-host-webserver` **0.2.1-rc.5** 成功；`{host:'127.0.0.1', port:0}` ⇒ OS 分配端口（实测 16328/16345）；`tapIndex` 生效；注册路由 `GET /probe → 200 probe-ok`；`fiber.dispose()` 后端口释放。**待确认项「端口策略」关闭：官方原生支持 `port: 0`，不需要固定端口、也就没有端口占用这回事。**
- **13:50 约束一：`webServer` 必须挂进程级共享容器，不能按扩展一份**。理由与 T-442 处理 `connection` 完全相同 —— 按扩展挂会让路由表按容器分裂，插件 A 注册的路由在 B 的表里看不见。
- **13:50 约束二：每个扩展拿到的是记账代理，不是裸实例**。`resolveRuntimeStatus` 用 `pluginHttpRouteCount` 判「host 半到底起没起」；路由改挂真 server 后那张表恒为 0，所有插件会被判成「加载成功但没注册任何东西」——T-444 的原病。沿用 T-444 的 Proxy 记账做法。
- **13:50 约束三：刀 1 与刀 2 必须连着落，中间不许跑 dev**。官方的 `connection` 也会 inject `webServer`，它会把自己的 `/api` 前缀路由挂到真 server 上，与现有 IPC 分发并存就成了**双表**（正是方案 A4 被否掉的理由）。刀 2 把渲染层的假 `fetch` 切到真 HTTP 之后双表才消失。
- **14:10 记账不能靠 Proxy 包服务，得包实例上的 `register`**。第一版用 `Proxy` 包 webServer 再 `provide`，真机一条路由都没记到。取证：插件取服务走 `ctx.get('webServer')`，拿到的是官方 `Service` 实例本身，**根本不经过我们的代理**。改成「挂官方实例后，在实例上包一层 `register`」，记账改为「装载前后全局快照相减」（按扩展 id 分桶永远数不到 —— T-491 刀 1 实测）。
- **14:16 用户报「市场重连不上」时不回退**。判定是刀 1 造成的：dshmarket 的 63 条路由挂了真 HTTP，渲染层还打旧合成表，于是持续「正在重新连接…」。回退等于恢复自研假实现，违背本单定性；正确做法是赶紧把刀 2 落掉。
- **15:05 刀 3 的关键取证：官方 webserver **不做任何授权**。** `dsh-host-webserver` 里 grep `authorize|trust|origin` 只命中 `normalizeBindAddress` 与 loopback 文档注释。401 的真来源是**插件自己**调 `connection.requestRejection()`，而官方 `dsh-client-connection` 的实现是两道：① `isTrustedApiRequest` 对**环回 hostname 直接放行**（所以外部进程拿到 401 而非 403）；② `browserAuth` 只认「本进程 secret 签名、authority 绑定」的 cookie。
- **15:06 不伪造 cookie，也不给外部浏览器发凭证**。拿那张 cookie 的唯一正门是官方 `/connect?token=<launchToken>` 握手；但我们的请求是**宿主进程代发**，给它签一张 cookie 等于把插件路由对外开门。T-466 早给了正解：盖一枚只有本进程知道的 `x-wishful-host-request`，`trustHostRequests` 见到就放行。⇒ **这枚 token 就是信任边界本身**：环回只放行「地址」，身份由 token 守。实测：外部进程 401，**伪造同名头也 401**。
- **15:10 刀 4 的真发现：`loader` 与 `profileContext` 官方也有实现**（`cordis-plugin-loader` / `dsh`），我们却是手写镜像 —— 按铁律属于已登记偏差。换成官方 `loader` 会把 cordis 钉成单例，与 T-248「每插件自带 cordis」冲突，所以**先入账、不换**，等单独拍。
- **15:12 契约自检必须能咬人，当场自证过一次**。临时从 `HOST_PROVIDED_SERVICES` 删掉 `tools`，单测立刻红（`账上记了 tools，但宿主实际没提供`）；恢复后 7/7。没做过这次自证的断言不算数。
- **15:15 新发现的限制：插件客户端半的整页资源不走 IPC**。`dsh-startup-screen` 报 `css load failed: /dsh-startup/splash.css`，而同一路径经 IPC 转投能拿到真 CSS。原因：`<link>` / `<img src>` 由 WebView 直接请求 `tauri.localhost`，**不经过** `client-plugin-routes.ts` 的 fetch 拦截。与 B2 同类，另开单据（已记入 T-491 §九.4）。

## 收尾

**门禁结果**（2026-11-25 15:20，T-491 刀 0-4 后）：

| 项 | 结果 |
|---|---|
| 类型检查 `npm run typecheck` | 0 错（node / web / test 三段） |
| 测试 `npm run ci:checks` | **126/126 通过**（基线 125 + 新增 `test:host-service-contract` 1） |

**本轮实施**：T-488 刀 1-4 + 1 处隐患修复（`d6f9b59` / `543610a` / `1f74193` / `13abb96` / `a650d58`）；T-489 刀 1-2（`e68fcbd` / `7787a9c`）。

**T-489 自动验证**（2026-11-25 11:15）：

| 项 | 结果 |
|---|---|
| `npm run typecheck` | 0 错（三段） |
| `npm run ci:checks` | 125/125 通过 |
| 重建 `dist-renderer` | `xterm-*.css` **0 个**；index CSS 52 632 → 57 806 B（+5 174，即 xterm.css 原体积）；index CSS 内 `.xterm` 规则 80 条 |
| 剩余动态 CSS | `override-bridge` / `pdf-viewer` / `setup` 三个，由刀 1 兜底降级 |

**移交下一轮**：

- T-488 刀 5：人眼验收 4 条（见 T-488 §五），需老大真机。
- 自制数据层 `dsh-market.ts` 的最终去向未定：官方市场自带目录，我们的 `/api/agent-plugins/*` 是否还要供一份 catalog（plan §四.1）。
- iter-10 遗留（T-481 判据 1 / T-480 刀 1 / T-479）是否并入本迭代，未定。

---

## 收尾（2026-11-27，出包 2.0.7）

**本轮真实主线**：上半段是「市场入口三态化」（T-488 族），下半段全部压在**「用户自己装的插件要真能用」**上（T-498~T-519）。目标已于 11-27 打通到「插件提供的模型能真实回话」这一层。

**门禁与出包**：

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | **129/129 通过**（基线 125 → +`test:host-service-contract`、`plugin-llm-stream` 新增用例等） |
| `npm run build:tauri:bundle` | 成功，`release/WishfulWork-2.0.7-x64-setup.exe` **37.65 MB** |
| 产物 | `wishful-work.exe` 14.88 MB / `sidecar/` 98.03 MB / `worker/` 21.10 MB / `es/` 0.25 MB |
| 版本号 | 2.0.6 → **2.0.7**，六处已同步（`package.json` / `package-lock.json` ×2 / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` / `installer.nsi` ×2） |

**值得记的裁定**：

- **「插件能用」的判据从「注册成功」改成「真实回话成功」**。T-498 刀 2c 让插件模型进了选择器，但真正的门在 T-516（`prepared LLM call config changed`）；只到「能选」不算完。
- **拉取式流改成 sidecar 侧长轮询**（T-519）。原先 C# 侧 `while(true)` 遇空批次立刻再拉，同一 cursor 刷上千条；改成 1 秒等待窗口，新 chunk 一到立刻醒 —— 流式观感零损失，C# 侧零改动。
- **插件 HTTP 出口按方法服务**（T-515）。T-472 时代假设「写操作都走 shim」，只放行 GET/HEAD；插件用原生 `fetch` 时 `OPTIONS` 被 405 拦下，浏览器连 POST 都不发，界面停在「正在测速」且不写日志 —— 这类「静默失败」以后优先看预检。
- **宿主服务必须早于立树**（T-514）。`provideGlobalHostServices()` 晚于挂树 ⇒ 市场 apply 时读不到 `desktopProfiles` ⇒ 退回 `profile: web`，认不出自己装过什么。
- **Trae 签到 / 测试无反应：判定非我方缺陷**（T-518）。我方链路全通（`204 OPTIONS` + `200 POST`），签到是上游限流 `9074 当前参与用户较多`，409 是账号池 `no-members`（未勾成员），与「客户端版本号」无关。
- **市场排序不接管**：`已安装` 列表的排序是市场自带控件（默认 / 名称 / 新→旧 / 旧→新），顺序不稳是因为「默认」按 live 数组到达顺序，壳不参与。

**移交**：见 `plan.md` §八（T-495/496/497、T-511 刀四/刀五、四个座位、T-520/T-521）。
