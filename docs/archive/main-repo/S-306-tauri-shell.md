# S-306 · Tauri 换壳 —— 换壳方向的唯一主线（Avalonia 已否决）

> **⚠️ 原型已退役（2026-11-17，本仓 T-363）**：本文引用的 `experiments/tauri-shell/` 源码已删除 —— 换壳已经完了，
> 现在跑的就是 `src/tauri/`。本文保留的是**当时的取证数据与结论**，里面指向 `experiments/` 的路径均已不存在。

> 状态：**🚧 主线探索，不占主迭代刀序**（老大 2026-11-03 15:59 定：Avalonia 出局，Tauri 单独推进）
> 登记：2026-11-03 14:50 ｜ 定位变更：2026-11-03 15:59（原「与 Avalonia 并列的并行线」→「唯一主线」）
> 来源：老大原话「tauri 和 avalonia 我们都需要推进，但是这个不作为主迭代里面的内容，也就是说我们可能会存在三种打包方式。我需要都不影响。先登记 tauri 尝试，然后在不影响当前实际使用的情况下进行。呈现在我们模型额度多，用不完的时候，进行 24 小时尝试」
> **定位变更依据**：老大 15:59「我的意思是Avalonia 相对于tauri成本太高，而且方向太麻烦了」⇒ [S-295](../../../iter-v3-5/requirements/S-295.md) 整条线（含 A′）**不推进**
> 关联：S-295（已否决，数据存档）、S-247（内存实测基线）、S-308（执行体缺停止手段）、S-309（工具调用无兜底超时）
> **实施进度**：2026-11-04 13:41 —— P0-1 代码已落、**欠端到端验收**；其余三项未动。详见 §九。

## 一、这条线的定位

**老大 2026-11-03 15:59 定案：Avalonia 出局，Tauri 是换壳方向唯一主线。**

| 线 | 壳 | 现状 |
|---|---|---|
| 生产主力 | Electron | 在用，1.0.6 |
| ~~探索 A~~ | ~~Avalonia~~ | **❌ 已否决**（S-295 §十四）。理由：相对 Tauri 成本太高、方向太麻烦 —— UI 878 文件 / 15.2 万行要重写，7 类生态无等价物，且形成 XAML/C# + React/TS **双栈维护** |
| **主线 B** | **Tauri** | **本需求，唯一在推的换壳方向** |

判断依据（§13.3 已记）：Windows 上两边跑的是**同一个 WebView2 内核**，内存维度打平；Avalonia 付出双栈代价却换不到独有收益，所以那笔账不成立。Tauri 保持 React 零重写，只把壳换成 Rust。

**但 Tauri 不是「装个框架就完事」** —— 真实代价见 §8.1 末段（native 层要自己维护、桌面控制要 Rust 重写、更新链路要换）。这两件事一起看。

## 二、硬约束：三条线互不影响

这是本需求的**第一要求**，比「做出来」更重要。破坏任一条，生产构建就受牵连，这条线的意义也没了。

| # | 约束 | 具体要求 |
|---|---|---|
| 1 | 目录隔离 | 落点 `experiments/tauri-shell/`，与 `experiments/avalonia-shell/` 并列 |
| 2 | 构建隔离 | 不改主仓 `package.json` 的 `build` / `dist` / `pack`；Tauri 侧自己一套命令 |
| 3 | 依赖隔离 | Tauri 的 npm 依赖只装在 `experiments/tauri-shell/` 下，**不进主仓 `package.json`** |
| 4 | 扫描隔离 | `experiments/**` 不进 tsconfig / electron-vite / ci-checks（S-295 已核实，沿用） |
| 5 | 产物隔离 | 构建产物不入库：`.gitignore:81-85` 已覆盖 C# 侧 `bin|obj|publish-aot|.probe`，**需补 Rust 的 `target/`** |

## 三、要回答的问题

1. **内存** —— 对齐 S-295 的三态口径（空 / 流式文本 / 大图），工作集与私有字节各落在哪一档，能不能横向比
2. **体积** —— 安装包多大（Electron 现 108 MB）
3. **启动** —— 冷启动到首屏可交互
4. **能力缺口** —— 四块重点，按硬度排：
   - **内置浏览器**：Tauri 没有 `<webview>` 标签，而渲染层 8 个浏览器工具的执行体全靠它 —— 这是最硬的一块
   - **桌面控制**：截图 / 点击 / 输入注入，现在走主进程 `createRequire` 原生模块
   - **自动更新**：`tauri-plugin-updater` 与 `electron-updater` 在增量、渠道、签名上的语义差异
   - **多 webview / 多窗口**：会话级浏览器隔离（每个会话一个 partition）能不能做到
5. **前端复用率** —— React 渲染层能留下多少。这是 Tauri 相对 Avalonia 的最大优势项

## 四、不做什么

- 不迁移业务代码，**不碰主仓 `src/`**
- 不改生产打包流程
- 不为了「跑起来」在 experiments 里复制大段主仓逻辑 —— 原型只验能力，不验产品完整度

## 五、工作方式

- 额度充足时可连续跑，**不设时间盒**；不挤占主迭代的时间
- 每轮结论写进本文件 §七，**有数字才算结论**，没测出来就写「未测」，不写推测

## 六、风险与前置判断

| 风险 | 说明 |
|---|---|
| WebView2 依赖 | Windows 10 1803+ 自带；更老的系统没有。**要先确认我们支持的 Windows 下限** |
| 浏览器面板 | Tauri 无 `<webview>` 标签，8 个浏览器工具的执行体必须重写，本条线最大工作量 |
| Node 生态 | 主进程 `fs` / `child_process` / 原生模块全要 Rust 重写；**但 C# worker 可原样作 sidecar 保留** —— 这是最大资产 |
| 二进制 IPC | 现有 msgpack 二进制桥走不了 Tauri 原生 IPC，`ipcClient` 那层抽象要重做（自定协议 / sidecar stdin-stdout） |

## 七、生态调研（2026-11-03，动手前先摸现成的）

老大原话：「Tauri 也可以先去 GitHub 上探索有没有方案，现在 ai 时代，各种开源很猛，不要埋头自己弄」。以下全是查到的一手事实，不是推测。

### 7.1 Tauri 多 webview 至今挂 `unstable`（官方文档实证）

`docs.rs/tauri/latest/tauri/webview/struct.WebviewBuilder.html` 首行原文：

> **Available on crate feature `unstable` only.**

（文档内的 `tauri-utils 2.10.2` 链接说明查的是 Tauri 2.10 系列，不是老版本。）

同一页记的两个坑：

- **Windows 上同步调用会死锁** —— `WebviewBuilder::new` 在同步 command 或事件处理器里调用会死锁（wry#583），官方要求走 `async` command + 独立线程
- 同一个 `label` 不能建两个 webview

⇒ 结论：**「一个窗口内多 webview」在 Tauri 里不是稳定契约**，不能当架构地基。

### 7.2 Zephium —— 目标形态的活体参考（968★ / MPL-2.0 / 11-03 仍在推）

`zephium-browser/Zephium`：OS 原生引擎的浏览器 + agent 工作区，**Windows 走 WebView2、macOS 走 WebKit**，Rust 主导，Svelte 5 前端，**安装包约 30 MB**（分布目标 15–20 MiB）。

它的架构文档 `docs/architecture.md` 里，对 S-306 最要命的一句原文：

> **Chrome is positioned natively** (setFrame + autoresizing mask), **NOT via Tauri multiwebview `add_child` (behind the `unstable` flag)**. Boring permanent OS API over unstable framework feature.

⇒ **一个已发版的生产级项目，明确绕开 Tauri 的多 webview API**，自己在 wry 层建子 webview、自己按平台做原生布局（`zephium-engine` = Wry adapter + `stage_macos` / `stage_windows` / `stage_linux`）。

它的三区信任模型（原文）：

| 区 | 内容 | 约束 |
|---|---|---|
| 3 不可信 | 网页 = **raw wry 子 webview** | 「ZERO IPC bridge by construction」构造上就没有 IPC 桥 |
| 1 可信 | Rust core（tabs / storage / blocker / agents） | 唯一 `unsafe` 面是 FFI engine adapter |
| 2 半可信 | 自家 UI（chrome / overlay / 内置页） | 只跑本地打包资源，不持权威状态 |

其他可直接借的：

- **隔离**：每个 profile 独立网站数据 + 自有 history / session / favicon ⇒ 对应我们「每会话一个浏览器分区」
- **内存**：非活动 tab 睡眠；原话「a Rust crate is ~0 at runtime (add freely); an extra live webview is real RAM (count it)」
- **更新**：后台下载，「Relaunch to update」时安装

#### 7.2.1 克隆下来核对的实现细节（源码实证，`5c59895`）

clone 到 `D:\claw\.research-clones\Zephium`（3821 文件 / 85.8 MB）。所有结论均取自源码，不是 README。

**① 它确实开了 `unstable`，但不用 `add_child`**

`desktop/Cargo.toml:161` → `tauri = { workspace = true, features = ["unstable"] }`

与架构文档里「chrome 不走 `add_child`」不矛盾：flag 是为了别的 unstable API，**定位仍走原生 `setFrame`**。这两句要一起看，别只取一半。

**② 整条 Tauri native 栈都 vendor 进树内**

`Cargo.toml` 的 `[patch.crates-io]` 段（`:75-81`）替换了 **6 个 crate**：

```
tauri / tauri-runtime-wry / tao / wry / tauri-plugin-updater / adblock
```

即窗口层（tao）、框架（tauri）、运行时桥（tauri-runtime-wry）、webview 绑定（wry）**全在树内**。上游版本锁死 `tauri = "=2.11.3"`、`wry = "=0.55.1"`。

原注释（`:71-74`）说清动机：

> …makes Tauri construction policy and Wry's **callback, prompt, teardown, profile**, and Linux **process-isolation** policy reproducible **without relying on mutable forks**.

⇒ 改动是「surgical adapters」级别的外科手术，不是为了走多远；但**恰恰「profile（数据隔离）」和「teardown」这两块必须自己补** —— 而这正是我们要的「每会话一个浏览器分区」。

**③ 编译配置走体积优先**（`:83-90`）：`panic = "abort"`（不跨原生回调 unwind）、`opt-level = "s"`、`lto = "thin"`、`codegen-units = 1`。这套值得直接抄。

⇒ **对 §二「做出来」的成本判断**：不是「用 Tauri 做」，而是「拿 Tauri 当起点、自己维护一条 native 栈」。省安装包是真的，但省不掉 native 层的工作。

### 7.3 对我们最硬的约束 —— DOM 盖不住原生 content webview

Zephium 原文：**「DOM cannot render over a content webview」**，所以凡是视觉上跨过「UI / 内容区」边界的，都必须是独立 surface，优先级 **原生菜单 > 覆盖层窗口 > DOM**。

这条比「8 个浏览器工具执行体重写」影响大得多：

- 我们现在的输入框、浮层、弹窗、浮动按钮**大量依赖 DOM 覆盖在 `<webview>` 之上**
- Electron 的 `<webview>` 是 Chromium 的 guest view，被合成进 renderer 合成器 ⇒ 和 DOM 同层，所以能盖
- wry 在 Windows 上是 **HWND 子窗口** ⇒ 永远压在 DOM 之上，盖不住

**~~而且 A′ 方案同样中招~~ —— 2026-11-03 实测已推翻这条，见下。**

> **订正（2026-11-03）**：A′ 侧**已经验过且通过**。`experiments/webview-airspace/` 样张里三块 XAML 浮层全部正确盖在 WebView2 之上。原因是 Avalonia 的 `NativeControlHost` 走 dumb window + DirectComposition 合成，child window 能正确参与层级 —— 经典 WPF 的 airspace 死结在 Avalonia 这里不成立。详见 [S-295 §十二](../../../iter-v3-5/requirements/S-295.md)。
>
> **但这个结论不能套到 Tauri 上。** 两者机制不同：Avalonia 有合成层参与，wry 是裸 HWND 子窗口，Zephium 正是因此才弃用 child、改用顶层分层窗口（`stage.rs` 注释「layered child windows have broken input and spotty ULW support」）。⇒ **Tauri 线必须自己单独实测覆盖能力，不许引用 A′ 的数据。**

### 7.4 顺手捞到的可复用件

| 项目 | 星 | 用途 |
|---|---|---|
| `shayyz-code/tauri-latest-json` | 46 | 生成 Tauri v2 updater 的 `latest.json`（多平台）⇒ 我们的 `latest.yml` 发布链要换格式 |
| `denniskribl/tauri-plugin-hotswap` | 16 | Tauri v2 **前端** OTA 热更新：自托管、签名 bundle、自动回滚、channel ⇒ 存在「只换前端不动 Rust 壳」的路子 |
| `sandraschi/windows-computer-use-mcp` | 51 | Windows 桌面自动化 MCP，22 工具（click / type / screenshot / OCR / UI inspection），Tauri 桌面 app ⇒ 桌面控制层现成范式 |
| `zhouchang1988/buddy-tauri` | 0 | Electron → Tauri 迁移实验（单人研究性项目，参考价值有限） |

### 7.5 对 §三 的修正

「内置浏览器」这条从**待验**改成**已证可行、但代价明确**：

- 不是在 Tauri 高层 API 上做，要么跟 Zephium 一样在 **wry 层自建子 webview + 自管原生布局**，要么放弃 DOM 覆盖、把浏览器面板改成「整块区域替换」
- 真正要重新评估的是 **7.3 那条**（DOM 覆盖能力），它牵动渲染层结构

## 八、实测记录

（待补 —— 每轮一组数字，标注日期与配置）

### 8.0 网络环境记录（撞坑留证）

`git clone github.com` 直连 **443 超时**（`Failed to connect after 21060 ms`），而内置浏览器能开 github —— 原因是系统代理 `127.0.0.1:7897` 开着，**Chromium 读 WinINET、git 不读**。给 git 单独指定即可：`git -c http.proxy=http://127.0.0.1:7897 -c https.proxy=... clone ...`（1.3 s 通）。⇒ 后续拉开源参考都走这条，不改全局 git 配置。

### 8.1 老大倾向 Tauri（2026-11-03 15:57），以及必须钉住的一条事实

老大原话：

> 我刚刚看了下子agnet的测试 感觉最终我可能比较倾向于 Tauri 线 主要是 295的所有组件都要重写太麻烦了，微软有点太贪心了

**这不是定案，是倾向。** 但既然倾向已经明确，有一条事实必须先钉住，否则决策建立在错误前提上。

#### 事实：Tauri 在 Windows 上用的就是 WebView2，不是「脱离微软」

实测依赖树（`D:\claw\.research-clones\Zephium`）：

| 文件 | 行 | 内容 |
|---|---|---|
| `vendor/wry/Cargo.toml` | 74 | `webview2-com = "0.38"` |
| `vendor/tauri-runtime-wry/Cargo.toml` | 143 | `[target."cfg(windows)".dependencies.webview2-com]` |
| `desktop/Cargo.toml` | 168 | `webview2-com = "0.38"` |
| `crates/zephium-engine/Cargo.toml` | 125 | `webview2-com = "0.38"` |

wry 的 Windows 后端**就是 WebView2**（macOS 是 WKWebView，Linux 是 WebKitGTK）。⇒ **换 Tauri 换掉的是壳，不是浏览器内核。**

所以「微软太贪心」这条，换 Tauri 躲不掉：

- A′（Avalonia 壳 + WebView2）与 Tauri（Rust 壳 + WebView2）在 Windows 上**跑的是同一个 webview 内核、同一套多进程模型**（browser / renderer / gpu / utility / crashpad 一个不少，S-295 §11.6 实测单实例推算 ~290 MB）
- 这也不是微软独有的「贪心」—— Electron、Chrome、Edge 全是同一进程模型，是 Chromium 的架构决定的，换谁来做都一样

**真正能省的差异只在壳**：Electron 主进程 219.9 MB vs Avalonia AOT 空壳 154 MB vs **Rust 壳 34.2 MB（本样张实测）**。三者都要再叠那当量 ~290 MB 的 WebView2。

> **实测已补（§8.3 ⑤）**：Tauri 空窗整树 **292.1~347.3 MB**，其中壳仅 34.2 MB、WebView2 255~293 MB。⇒ **壳这一项 Tauri 赢了 185 MB**（相对 Electron 主进程），但整树相比 Electron **没有数量级差异**。

#### 但老大选 Tauri 的核心理由完全成立，而且权重最大

「295 的所有组件都要重写太麻烦」—— 这条与 S-295 §11.8 的实测结论一致，且比它更狠一层：

- §11.8 只盘到「Markdown 全家桶 / 终端 / Mermaid / KaTeX 在 Avalonia 无等价物」
- **而且 A′ 也躲不掉这件事**：A′ 的「只渲染正文」指的是**正文仍走 WebView2**，但**外壳全要 XAML 重写** —— 左侧会话列表、右侧面板（含本条 S-307 那个分支视图）、输入框与状态条、设置页、用量统计图、插件市场…… 这些今天全在 React 里
- Tauri 这边是**零 UI 重写**，React 原样跑

⇒ **在「UI 复用」这个维度上，Tauri 完胜，且这个维度的权重高于内存**。理由：内存问题的定性是 S-247「不是泄漏，是每帧重做」——**是我们自己的渲染代码，换任何壳都带着走**；而 UI 重写是实打实 878 文件 / 15.2 万行。

#### 因此本条线的判断（修正此前 A′ 倾向）

Tauri 在 Windows 上的内存账 **优于 A′**（壳更小 + UI 零重写），A′ 的唯一优势「省掉 UI 重写」其实**不成立**。先前倾向 A′ 建立在「A′ 不用重写 UI」的错误前提上，现予修正。

**但要如实记下 Tauri 的真实代价，不能因为倾向就淡化：**

1. **native 层不省事。** Zephium 的 `[patch.crates-io]` vendor 掉 6 个 crate（含 `tauri` / `tao` / `wry` / `tauri-runtime-wry`），本质是「拿 Tauri 当起点自己维护一条 native 栈」。我们要内置浏览器 + 覆盖层，大概率也要走这条路。
2. **桌面控制要重写。** 现在走主进程 `createRequire` 加载原生模块（截图 / 点击 / 输入注入），Tauri 侧必须重写为 Rust。
3. **自动更新链路要换。** `electron-updater` + `latest.yml` → `tauri-plugin-updater` + `latest.json`，签名与增量语义都不同，官网发布脚本要改。⇒ 影响 S-306 §七 7.4 已列的 `tauri-latest-json`。
4. **覆盖层能力仍是未验项**，且**不能引用 A′ 的结论**（见 §7.3 订正）。

⇒ 结论：**倾向 Tauri 是合理的技术选择**，但它是「换壳 + 自己维护 native 栈」，不是「装个 Tauri 就完事」。验收标准看 §8.2 子代理实测数据。

### 8.2 WebView2 与「自带 Chromium」的区别（老大 2026-11-03 16:01 问）

老大原话：

> WebView2 和 自带Chromium有什么区别么？我需要的只是能通过内置浏览器访问网页而已？我们应该没太多特殊的呀

**内核层：没有区别。WebView2 就是 Chromium。** 渲染行为、CSS/JS 支持、DevTools 协议，两边是同一套东西。所以「能不能访问网页」这个问法，答案是**完全没问题，一点差别都没有**。

真正的区别在四个层面，其中只有第 3 条是迁移成本：

| 层面 | Electron 自带 Chromium | WebView2 | 对我们的影响 |
|---|---|---|---|
| **1. 谁提供、放哪** | 打进安装包，约 100 MB | 用系统装的 WebView2 Runtime（Win11 内置，Win10 多数预装） | **安装包 108 MB → 30 MB 级的来源** |
| **2. 版本可控性** | 我们打包哪个版本就是哪个，全员一致 | 跟 Edge 自动更新，**用户机器版本不一** | 发布风险：旧版 Edge 可能有诡异 bug。实践中向后兼容较好，不是阻断项 |
| **3. 嵌入 API** | `<webview>` 标签，HTML 里直接写，**DOM 同层** | 没有标签，要 `WebviewBuilder` 建**原生子窗口** | **这才是真正的工作量**，见下 |
| **4. 多进程模型** | browser / renderer / gpu / utility / crashpad | 完全一样 | 内存结构一致（§13.2 已记） |

#### 我们实际用到的浏览器能力（已盘点，全部有等价物）

查 `BrowserPanel.tsx` + `lib/browser/`：

| 现在用的 | 位置 | WebView2 对应 | 结论 |
|---|---|---|---|
| `<webview>` 标签 + `Electron.WebviewTag` ref | `BrowserPanel.tsx:73` | `WebviewBuilder` / `CoreWebView2Controller` | 写法完全不同，要重写 |
| `partition`（`BUILTIN_BROWSER_PARTITION`）会话隔离 | `:90` | `CoreWebView2Environment` + user data folder | ✅ 有等价物 |
| `useragent` 覆盖（去掉 Electron 标识） | `:86-90` | `Settings.UserAgent` | ✅ 有等价物 |
| `reloadIgnoringCache()` | `:251` | `Reload()` / CDP `Network.clearBrowserCache` | ✅ 有等价物 |
| 导航事件回写（`did-navigate` 一族） | `:185` 附近 | `NavigationStarting` / `NavigationCompleted` | ✅ 有等价物 |
| 页面内取内容 / 操作（8 个浏览器工具） | `lib/browser/` | `ExecuteScriptAsync` / CDP | ✅ 有等价物 |

⇒ **老大判断成立：能力上没有特殊需求，WebView2 全够。**

#### 但有一件事不是「访问网页」的范畴 —— 浮层能不能盖在浏览器上

这是我们唯一真正的架构性差异，必须说清：

- **Electron**：`<webview>` 是 Chromium 的 **guest view，被合成进 renderer 合成器** ⇒ 和普通 DOM 同层 ⇒ 我们输入框状态条、浮窗、通知卡片能直接盖在浏览器内容上（今天就是这么做的）
- **wry**：Windows 上是**裸 HWND 子窗口** ⇒ 永远压在 DOM 之上 ⇒ DOM 盖不住它

⇒ 「访问网页」零成本，「在网页上叠我们自己的 UI」需要额外方案（原生顶层分层窗口，即 Zephium `stage.rs` 那条）。**这是子代理第 5 项要验的东西，不是已经想当然通过。**

> 注：A′（Avalonia）那边 `NativeControlHost` 走 dumb window + DirectComposition，实测能盖住（S-295 §12.3）。**但那个结论不能套到 wry** —— 机制不同，Avalonia 有合成层参与，wry 没有。

### 8.3 实测数据（2026-11-03 16:0x，子代理被强杀前的交付）

**重要背景**：子代理在第 3 项（内存测量）中途被强杀（老大 16:09「强行把软件关了」），但**产物全在磁盘上**，以下数据是我从 `experiments/tauri-shell/` 直接读回的，不是子代理报告。`SubAgentStatus` 重启后已查不到该子代理（见 S-308）。

#### 环境

| 项 | 版本 |
|---|---|
| tauri | **2.12.5**（需 `features = ["unstable"]`） |
| webview2-com | **0.39.1** ⇒ **再次坐实 Windows 后端是 WebView2** |
| tao | 0.37.2 |
| windows crate | 0.61.3 |
| 构建 | `cargo build --release` **3m 40s**，仅 1 条 dead_code 警告 |

#### ① 同窗口多 webview —— ✅ 通过

`window.add_child(WebviewBuilder::new(...), pos, size)`，`src/main.rs:69-97` 实测：

```text
[probe 0.6s] add_child(left) 成功
[probe 0.7s] add_child(right) 成功
[probe 0.8s] add_child(third) 成功 —— 同窗口子 webview 总数 = 3（+ 父 webview）
```

四项能力全可用（`run-snapshot.txt` + 截图）：

| 能力 | 结果 | 证据 |
|---|---|---|
| 独立导航 | ✅ | `right` 被单独导航到 `?side=right&nav=2`，其余不受影响 |
| 独立 `eval` | ✅ | 3 个子 webview 分别注入 DOM，互不影响（截图「left: Rust eval 写入 ✓」） |
| 独立 IPC | ✅ | `ping` 收到来自 `shell` / `child-left` / `child-right` / `child-third` |
| 动态增删 | ✅ | `third.close()` 成功 |

子 webview 里 `__TAURI__` 存在（截图 chip）⇒ **Tauri API 在子 webview 内可用**，这对 8 个浏览器工具的执行体是关键前提。

#### ② React + Vite HMR —— ✅ 通过

主窗口 `WebviewUrl::App("index.html")` 指向 Vite dev server，截图显示「父 webview = React (Vite HMR)」，HMR 正常工作。⇒ **现有 React 代码可原样跑在 Tauri 里**，这是把 Avalonia 比下去的根本原因，已实证。

#### ③ 覆盖层 —— ⚠️ 分两半，结论很硬

| 做法 | 结果 | 证据 |
|---|---|---|
| **父 webview 内的 HTML 浮层**（`z-index: 2147483647`，红色条） | ❌ **被原生子 webview 完全遮住** | `shot-01.png`：红色条**整块消失**，被 `CHILD WEBVIEW · LEFT` 盖住 |
| **原生独立透明窗口**（`decorations:false` + `transparent:true` + `always_on_top:true` + `set_owner`） | ✅ **压在所有 webview 之上** | `shot-01.png`：深色「原生浮层·输入状态条」盖住了父 webview 标题区和子 webview 上沿 |

反向验证（`main.rs:172-182` + `shot-occlusion.png`）：把 `left` 子 webview 移到 `(4000,3000)` 视区外后，红色 HTML 浮层**才露出来**；移回原位又被遮住。

⇒ **airspace 在 wry 上完全成立，与 Zephium `stage.rs` 的判断一致**（原话「Owned popup, not a child」）。**结论：浮层必须走原生窗口，不能走 HTML。**

**这条的代价要如实记**（相对 Electron 现状）：

- 今天输入框状态条 / 浮窗 / 通知卡片是**纯 CSS 定位**在 `<webview>` 之上（Electron guest view 与 DOM 同层）
- Tauri 下要拆成**独立原生窗口**，并与主窗口做位置同步（本次样张用 50ms 轮询，生产应改监听 `WM_MOVE`/`WM_SIZE`）
- 连带要处理：跨窗口通信、焦点管理、`skip_taskbar`、DPI 缩放、多显示器
- **不是阻断项** —— Zephium 已把这条路产品化，但**工作量真实存在，不能当零成本**

#### ④ 体积 —— ✅ 数据很好

| 项 | 结果 |
|---|---|
| `tauri-shell-probe.exe` | **3.26 MB** |
| release 目录合计（排除 deps/build/incremental） | **6.11 MB** / 1565 文件 |
| 对照 Electron 安装包 | 108.5 MB |

⚠️ 这不是完整应用（未含 React 产物与 agent 运行时），只说明**壳本身极小**。别把这个数当最终安装包大小对外说。

#### ⑤ 内存 —— ✅ 已补齐（2026-11-03 16:5x 重测）

**先说一个坑**：子代理写的 `.probe/mem.ps1` **口径是错的**，按它测会得出「空窗 44.8 MB」的荒谬结论。原因：WebView2 的 browser 进程**按 user data folder 共享**，先前 debug 残留的 pid 15408 持有着 browser 进程 9072（163 MB），新起的 release 实例复用它 ⇒ 进程树里只有 2 个进程、且抓不到任何 `msedgewebview2`。

改用 `.probe/mem-v2.ps1`，口径 = **本进程树 ∪ 所有 `--webview-exe-name=tauri-shell-probe.exe` 的 msedgewebview2**，并先把残留进程清干净（残留数 0）。

| 状态 | 壳（Rust） | WebView2 | **TOTAL RSS** | PRIVATE |
|---|---|---|---|---|
| 空窗 `about:blank` 12s | 34.2 MB | 293.3 MB / 5 进程 | **347.3 MB / 8 进程** | 160.7 MB |
| 空窗 `about:blank` 29s | 31.7 MB | 255.2 MB / 5 进程 | **292.1 MB / 8 进程** | 117.9 MB |
| 载入态（React + 2~3 子 webview + overlay）18s | 36.9 MB | 606.1 MB / 8 进程 | **663.0 MB / 11 进程** | 346.4 MB |
| 静置 64s | 36.9 MB | 610.2 MB / 8 进程 | **666.9 MB / 11 进程** | 341.5 MB |
| 静置 98s | 36.9 MB | 607.5 MB / 8 进程 | **664.2 MB / 11 进程** | 336.9 MB |

静置段 64s → 98s：**666.9 → 664.2（−2.7 MB）**，无上行趋势 ⇒ 载入态稳定在 665 MB 附近，**样张层面没有泄漏迹象**。

**这组数据的分量 —— 换壳在内存上基本没有收益：**

| 平台 | 空窗 | 载入/典型 | 说明 |
|---|---|---|---|
| **Tauri（本样张）** | **347.3 MB** | **664 MB** | 壳 34.2 + WebView2 293.3 |
| Avalonia（`experiments/avalonia-shell`） | 187.4 MB | — | **纯 XAML，不含 WebView2**，不可直接比 |
| Electron（生产，S-247） | 主进程 219.9 MB | renderer 150~200 MB | — |

- **Rust 壳只有 34.2 MB**，对比 Electron 主进程 219.9 MB ⇒ **壳确实轻了近 190 MB**，这一点成立。
- **但 WebView2 那 293 MB 是硬成本**，Avalonia、Tauri、Electron 三家在 Windows 上跑的是同一个内核，谁都要付。
- ⇒ **压制内存必须回到渲染层本身**（S-247 结论：不是泄漏，是每帧重做），换壳治不了。

⚠️ `mem-v2.ps1` 顶部注释记了踩坑：`.ps1` 含中文必须存纯 ASCII（PowerShell 5.1 按 GBK 读无 BOM 的 UTF-8 会解析失败）；`[System.IO.File]` 用 .NET 进程 CWD，不跟随 PS `cd`，一律绝对路径。

#### ⑥ 迁移代价清单 —— ✅ 已写入 `experiments/tauri-shell/README.md`

要点（全文见 README §四）：

| 项 | 数据 / 结论 |
|---|---|
| 规模 | 主进程 **192 文件 / 30,998 行**；渲染层 React 零重写 |
| 最大 API 面 | `app.` 32、`BrowserWindow` 21、`webContents` 18、`session.` 15、`shell.` 14、`ipcMain` 7 |
| 硬骨头① | **`@jitsi/robotjs`**（`src/main/ipc/desktop-control.ts:69` `createRequire`）—— `SendInput`/`SetCursorPos` 全要 Rust 重写，桌面操作 8 个工具的执行体全压在这条线上 |
| 硬骨头② | **`desktopCapturer` + `nativeImage`**（`src/main/ipc/desktop-screenshot.ts:9`）—— `getSources` / `crop` / `createFromBitmap` / `toPNG` 换 WGC 或 BitBlt + `image` crate，**DPI 换算（`safeImageScale`）要原样保住** |
| 硬骨头③ | **全局热键桥**（`src/main/priority-hotkey-bridge-script.ts`，C# `SetWindowsHookEx` + PowerShell 照料）—— 可退役，换 `tauri-plugin-global-shortcut`，但要等价复现优先级判定 |
| 发布链 | `electron-updater` + `latest.yml` + blockmap ⇒ `tauri-plugin-updater` + `latest.json`，**签名与增量语义全变** ⇒ `scripts/deploy.mjs`、下载目录四件套、GitHub Release 全要改 |
| 浮层 | 现状纯 CSS 定位在 `<webview>` 之上 ⇒ **必须拆原生窗口** + `WM_MOVE`/`WM_SIZE` 同步 + 跨窗口通信 + 焦点 + DPI + 多显示器 |

> 修正一处早先记录：`desktop-control.ts` / `desktop-screenshot.ts` 实际在 **`src/main/ipc/`** 下，不在 `src/main/` 根。

#### 本段小结

| 项 | 状态 |
|---|---|
| React 零重写 | ✅ 已实证 |
| 同窗口多 webview + 独立导航/eval/IPC/增删 | ✅ 已实证 |
| 浮层 | ⚠️ **可行但必须原生窗口**，HTML 路线死 |
| 体积 | ✅ 3.26 MB 壳 |
| 内存 | ✅ 壳 34.2 MB / 整树空窗 292.1~347.3 MB / 载入 664 MB，静置无上行 — **内存不省，别指望换壳治 2G** |
| 迁移清单 | ✅ `experiments/tauri-shell/README.md` |

⇒ **方向可行，无阻断性发现。** 四项能力（多 webview / 覆盖层 / 体积 / 内存）与迁移代价均已实测到账，无遗留数据缺口。
⇒ **但要认清收益口径**：赚的是**体积（108.5 MB → 30 MB 级）+ UI 零重写 + Electron 主进程 219.9 MB 省掉**；**赔的是**输入注入、截图、发布更新链全要 Rust 重写，浮层架构要重构。**内存一项不赚不赔。**

## 九、实施现状账（2026-11-04 13:41）

> §八 之前是"只盘不改"的探索账。从 2026-11-03 21:09 起本条线进入实施，本节记**代码现状**，取代盘点推测。
> 盘点原始数据仍以 `scripts/probes/S-306-tauri-gap-audit.md` 为准（Electron 222 channel / 渲染层 87 / Tauri 已实现 74 / worker 246 method）。

### 9.1 P0 四项

| # | 缺口 | 现状 | 不补的后果 |
| --- | --- | --- | --- |
| **P0-1** | 反向请求路由器（18 条渲染端 method） | **代码已落，欠端到端验收** | agent 提问、确认卡、计划评审、浏览器工具、沙箱申请、子 agent 审批、全局 PM 派活 —— 一律报「尚未实现」 |
| **P0-2** | 桌面控制 Rust 重写（截图 / 点击 / 滚动 / 查元素） | 未动 | agent 看不见屏幕也点不动。`DesktopClick`、`DesktopScreenshot` 必失败 |
| **P0-3** | `fs:select-folder` | 未动，且受 §9.2 制约 | 工作目录选择器、项目绑定弹窗点「选择文件夹」无反应 ⇒ **开不了新项目会话** |
| **P0-4** | 自动更新整链 `update:check/download/install` | 未动 | 发出去的包装不了更新，只能手动换包。**签名私钥待老大定，见 §9.7** |

#### P0-1 落地明细（2026-11-03 21:1x）

新增 `shell-tauri/src/reverse.rs`（384 行），`main.rs` / `bridge.rs` 各接一处：

```
worker  ──event agent/reverse-request──▶  reverse.rs 三路分派
                                           ├─ 渲染端 18 条 → emit sidecar:renderer-tool-request:msgpack
                                           ├─ 主进程 method → 明确回错误（待 P1）
                                           └─ 桌面控制     → 明确回错误（待 P0-2）
渲染端 ──invoke sidecar:renderer-tool-response:msgpack {requestId, result|error}──▶  reverse.rs
                                                                                    └─▶ agent/reverse-response 回 worker
```

设计要点：

- **必须保证回执**：`AgentRuntimeReverseRequests.RequestAsync` 那句 `await` 只受 cancellation 约束、**没有超时**。壳收到事件不回执，worker 就永久挂住 —— 表现是「界面停在思考中、CPU 空闲、日志一行不打」，看着像死了其实在等一个永远不来的回执。
- **壳侧独立兜底** `RESPONSE_TIMEOUT = 150 s`：前端可能崩掉、或者某条 method 它压根没接，壳这一侧必须自己不依赖前端。
- **未知 method 保留兜底但记完整 method 名**，便于一眼看出「哪个工具在 Tauri 版上还瘸着」。
- 只留 2 个 warning（`project_dir` / `endpoint` 未读），均为既有问题，非本次引入。

**欠验的三条**：

1. **端到端没跑过**。已验证的只有：壳能起、worker 能连、pipe 通、界面能出。**「agent 提问 → 弹卡 → 用户答 → 回执回 worker」这条链路一次都没走过。** 编译通过 ≠ 能用。
2. **18 条 method 是照 Electron `rendererMethods` 抄的，没跟 worker 实际发出的 method 逐条比对过。** 少一条就是那条工具在 Tauri 版上永远失败，且失败信息看起来像「壳没实现」，很难与真 bug 区分。
3. **`{__mpBin}` 这条二进制包装只在 Rust 侧写了对端**，`api-shim.js` 的 `revive` 是否按预期把它还原成 `Uint8Array`，没验。

### 9.2 订正：ACL 没授 —— 比 P0-3 本身更前置

`shell-tauri/capabilities/default.json` 现在只开了：

```
core:default
core:event:allow-listen / allow-unlisten / allow-emit / allow-emit-to
```

**`fs` / `dialog` / `shell` / `http` 一条都没授**，且 `"windows": ["main"]` 只授权 main 一个窗口。

⇒ **P0-3 的真实代价不是「一处插件映射」，是「映射 + ACL 授权」两件事。** 代码写完照样调不通。
⇒ **P1-6 四个窗口同理**：不只是 `main.rs` 没建，建了也没权限。

**开权限原则**：按最小面开。能限定路径就限定路径（`fs:allow-read-text-file` 配 scope），**别一上来 `fs:default` 全放**。每加一个插件先查它的 ACL 名字（`dialog:default` / `dialog:allow-open` / …）。

### 9.3 P1 六项（按「影响面大 × 改动小」排）

| 顺序 | 缺口 | 后果 | 改动量 |
| --- | --- | --- | --- |
| 1 | `log:list-files/read-file/cleanup` | 设置页「日志」面板列不出文件、点开空白 | 小（Rust 直读同一目录） |
| 2 | 快捷键面板六条（`clipboard/launcher/main-window` 各自的 get/update-config） | **设置页「快捷键」一打开就报错**，改不了快捷键 | 小-中（配置路径与 Electron 对齐） |
| 3 | `app:get/set-login-item-settings` | 「开机自启」开关点了不反映 | 小（注册表 Run 项） |
| 4 | `api:request` | Copilot / OAuth 登录流程断（主进程 fetch 绕 CORS，Tauri 无等价物） | 中（reqwest 代理） |
| 5 | `cron:list/delete/toggle/run-now/run-complete` | 设置页「自动化」整页废；agent 定时任务工具同废 | 中（引擎现在 Electron 主进程，要搬 Rust 或挪进 C# worker） |
| 6 | **四个独立窗口**（clipboard / launcher / file-search / pet） | 剪贴板浮窗、Alt+Space 快捷启动、文件搜索窗、桌宠全没有 | **中-大，与上面五项不是一个量级，单独一轮** |

**1~5 先做，窗口那项单独开一轮。** 前五项做完，壳就"能开、能对话、能问问题、能确认、能定时、能调设置"全通 —— 可以真跑一天做验收。

### 9.4 P2 四项（能跑但不如 Electron）

| # | 缺口 | 后果 |
| --- | --- | --- |
| P2-1 | `web:fetch-rendered` | 抓不了 JS 动态页（静态 `web:fetch` 靠兜底猜中能用） |
| P2-2 | `notification:show` | 该调用点落空；走 `notify:desktop` 那条已实现能通 |
| P2-3 | `app:system-info` / `skills:open-folder` | 个别按钮点了不响 |
| P2-4 | **系统集成全缺**：托盘、单实例锁、`wishfulclaw://` 协议、任务栏进度、CSP 仍为 `null` | **双击图标能开出两个实例，两个都连同一个数据库**；协议链接点不开；无托盘菜单 |

### 9.5 明确不补（避免清单虚胖）

| 项 | 理由 |
| --- | --- |
| `config:get` / `config:set` | 已在 `local_channel` 里，盘点脚本误报 |
| `-webkit-app-region: drag` | WebView2 不实现，但 `api-shim.js` 已用 `.titlebar-drag` 接管 mousedown + 双击最大化 |
| `getProcessMemory` 返回全 0 | 壳侧无对等物，诊断面板自动降级，做它收益低 |
| `dialog:openFolder`（shim 的 `api.openFolderDialog`） | 前端实际走 `fs:select-folder`，这条是死代码 —— **补 P0-3 时顺手删** |
| `desktop:query:elements` 里「拿自家窗口 webContents」 | Electron 私有能力，无等价物。要支持只能整体改 UI Automation，属「换实现」不属「补缺口」 |

### 9.6 下一刀

**先把 P0-1 验完，不急着开新项。**

理由：①代码已写但没验，等于仓库里躺着一坨没人知道对不对的东西；②它是所有交互类工具的唯一出口，验通后 `ask-user`、确认卡、计划评审、沙箱审批、子 agent 审批、全局 PM 派活**一起活**；③冒烟通了才能真跑一天做验收。

验收清单（逐条点名，不许只验一个就报全通）：

- `ask-user/request` —— 能问、能答、答案回得到 worker
- `goal/confirm-request` —— 确认卡能弹
- `plan/review-request` —— 评审能过
- `sandbox/elevation-request` —— 沙箱申请能弹（S-207 那条线）
- `sub-agent:approve-tool` —— 子 agent 审批能通过
- `project/send-session-message` —— 全局 PM 能派活
- `browser/tool-request` —— 内置浏览器工具能开页
- `vision/extract-video-frames` —— 视频抽帧能回

验完接 **P0-3 + ACL**（改动小，且 ACL 补齐后对所有插件受益），再往下。

### 9.7 挂账（需老大拍板）

| 项 | 为什么必须你定 |
| --- | --- |
| **自动更新签名私钥**（P0-4） | 丢了则所有已发版本都更新不了。不能自己生成一对就算完 |
| 是否存在 Tauri 打包流水线 | `shell-tauri` 下无 `.github` 配置，根目录 Actions 也未见 Tauri job —— **未逐项核**，不确定 |
| `latest.yml` 双轨还是换 `latest.json` | 影响现有更新源与 GitHub Release 脚本，属发布流程改动 |

### 9.8 一条教训（写在这里，避免重犯）

2026-11-03 21:16 起，本会话**静默冻结约 16 小时**：一次工具调用发出后结果不回来，而 agent 侧没有兜底超时，整回合无限期等待，用户的消息也进不来。

已单独立为 **[S-309](../../S-309.md)**，与本条线无关，但同属"执行体既停不掉、也不超时"这一类。**换壳解决不了它 —— 那是 agent 侧的事，不是壳的事。**
