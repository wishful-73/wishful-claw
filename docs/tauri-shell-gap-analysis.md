# Tauri 壳宿主能力缺口分析（2026-11-05）

> 本文只谈**宿主能力面**：窗口、托盘、通知、自启、导航守卫、快捷键、单实例语义。
> IPC channel 逐个覆盖率的数字在 `docs/tauri-ipc-coverage.md`，内存实测在 `docs/tauri-memory-report.md`。
> 三份文档互补，不重复计算。

## 0. 一句话结论

> **2026-11-06 复核：本文写于 11-05，其中 2 个 P0 与 1 个 P1 已落地，结论段已更新。**
> 逐项落地状态以 `docs/progress/t3-iter-2.md` 为准；本表只保留能力面判定。

壳已经能跑起来，原来「只剩主窗口 + 托盘」的判定**已不成立**——`T-067`（导航守卫）与
`T-069`（真实通知）都已交付并带单测，`T-086`（单实例唤起）也已对齐。当前真缺口缩减为 3 处，
**无一为 P0**：

| 缺口 | 优先级 | 现状 |
|---|---|---|
| ~~导航守卫完全缺失~~ | ~~P0~~ | ✅ **T-067 已修**：`nav.rs` 纯函数 `decide()` + `on_navigation` / `on_new_window`，8 条单测覆盖 dev/prod origin、仿冒 origin、危险 scheme、`about:blank` |
| ~~`notify:desktop` / `notification:show` 假实现~~ | ~~P0~~ | ✅ **T-069 已修**：`notify.rs` 走 `tauri-plugin-notification`，缺标题拒绝、失败返回 `success:false + error`，不再撒谎 |
| ~~二次启动不唤起已有窗口~~ | ~~P1~~ | ✅ **T-086 已修**：单实例锁 + 唤起已有窗口 |
| 登录自启 | P1 | 未做（`plugin:autostart` 可承载） |
| 三套辅助窗口（快速启动器 / 文件搜索 / 剪贴板历史） | P2 | 未做 |
| 全局快捷键 | P3 | 未做 |

---

## 1. 对照口径

| 项 | 取值 |
|---|---|
| 被对照方 | 本仓 `src/main/`（Electron 主进程，192 文件 / 31,042 行） |
| 对照方 | `src/tauri/src/`（Rust 壳，16 文件 / 5,965 行） |
| 判定为「已对齐」 | 壳里有对应实现，**且语义与主仓一致**（不是「有个同名分支」就算） |
| 判定为「缺口」 | 主仓有实现、渲染层有真实调用方、壳里零落点或语义不符 |
| 不算缺口 | 主仓自己也没有的通道（`app:system-info`、`process:*`、`agent:session-visibility`、`sidecar:notify`，以及 pet 整套 —— 见 T-068 裁断） |

⚠️ 一个容易误判的点：`src/renderer` 里有 4 个 HTML 入口、`vite.renderer.config.mts` 已经把它们全编进去了，**这不代表壳能打开它们**。构建产物齐全 ≠ 运行时建了窗口。

---

## 2. 逐项对照矩阵

| 能力 | 主仓落点 | 壳落点 | 判定 |
|---|---|---|---|
| 主窗口 | `index.ts:118` | `main.rs:313` `WebviewWindowBuilder` | ✅ 对齐 |
| 托盘 + 菜单 | `index.ts` `createTray` | `tray.rs:31` `create()` | ✅ 对齐（含 dev 后缀、左键 toggle、右键菜单、退出） |
| 点 X 隐藏到托盘 | `close` 事件 `preventDefault` | `tray.rs:87` `install_close_guard` / `main.rs:714` | ✅ 对齐 |
| 最小化 → 恢复不重排 | 系统默认行为 | `main.rs:363` `SetWindowSubclass` 拦 `WM_SIZE` | ✅ 对齐（T-061） |
| 残留 hover 清理 | — | `main.rs:433` `clear_stale_hover` | ✅ 额外增益（T-062） |
| AppUserModelID | `index.ts:306` | `brand.rs:45` / `main.rs:164` | ✅ 对齐（`com.wishfulwork.desktop`） |
| 单实例 | `index.ts:290` 加锁 + `second-instance` 唤起 | `single_instance.rs` + `main.rs` 文件锁 | ✅ 对齐（T-086） |
| **导航守卫** | `index.ts:176` + `index.ts:189` 双保险 | `nav.rs` `decide()` + `on_navigation`/`on_new_window` | ✅ 对齐（T-067） |
| **桌面通知** | `misc-handlers.ts:31`、`native-agent-runtime.ts:203` | `notify.rs` → `tauri-plugin-notification` | ✅ 对齐（T-069，失败不再假成功） |
| **登录自启** | `window-handlers.ts:11/16`、`main-window-config.ts:137` | **无** | ❌ **P1** |
| 快速启动器窗口 | `quick-launcher/window.ts:143` | **无** | ❌ P2 |
| 文件搜索窗口 | `quick-launcher/file-search.ts:228` | **无** | ❌ P2 |
| 剪贴板历史窗口 | `clipboard-enhancer.ts:585` | **无** | ❌ P2 |
| 插件视图窗口 | `plugins/plugin-window.ts:187` | **无** | ❌ P2 |
| 隐藏窗口渲染抓取 | `web-fetch-handlers.ts:68` | **无**（worker `web/fetch` 是 GET-only，顶不上） | ❌ P2 |
| 二维码页面抓取 | `qr-page-capture.ts:111` | **无** | ❌ P2 |
| 全局快捷键 | `priority-shortcuts/bridge.ts:70/142` | **无** | ❌ P3 |
| 系统菜单 | 主仓也不用（`Menu.setApplicationMenu` 零命中） | — | ✅ 不适用 |
| 电源事件 | 主仓也不用（`powerMonitor` 零命中） | — | ✅ 不适用 |
| 自定义协议注册 | 主仓也不用（`setAsDefaultProtocolClient` 零命中） | — | ✅ 不适用 |

---

## 3. 逐项详述

### 3.1 【P0】导航守卫缺失 —— 点一个外链能把应用导航走

**主仓怎么做的**（`src/main/index.ts:176-199`），两层：

```ts
// 第一层：window.open / target=_blank
mainWindow.webContents.setWindowOpenHandler((details) => {
  shell.openExternal(details.url)
  return { action: 'deny' }
})

// 第二层：同帧内的 <a href> 点击走 will-navigate，不是 setWindowOpenHandler
mainWindow.webContents.on('will-navigate', (event, url) => {
  event.preventDefault()
  let protocol = ''
  try { protocol = new URL(url).protocol } catch { protocol = '' }
  // 外链交系统浏览器，其余（file: / 自定义协议）丢弃
  if (protocol === 'http:' || protocol === 'https:') shell.openExternal(url)
})
```

主仓那段注释写得很直白：`setWindowOpenHandler` 只管 `window.open`，`<a href>` 在同一帧里走的是 `will-navigate`。没有第二层兜底，渲染端任何一处漏接的链接（新增卡片、第三方组件、Markdown 默认渲染）点一下就**把整个应用换成那个网页**。

**壳的现状**：`src/tauri/src/*.rs` 里 `on_navigation`、`navigation_handler`、`window.open`、`on_new_window`、`will-navigate` **全部零命中**；shim 里也没有 `window.open` 处理。

**为什么这是 P0 而不是 P1**：壳的 webview 是用 `initialization_script(&shim)` 建的（`main.rs:329`），shim 里带着 `window.api` 全套 invoke 能力。一旦被导航到第三方页面，那个页面的 JS 就继承了这个运行时环境。Electron 侧同样的风险由 preload + `contextIsolation` 兜着，壳这边靠的是**根本没有导航发生**——而这件事没人拦。

**修法方向**：Tauri 2 的 `WebviewWindowBuilder` 有 `on_navigation(handler)`，返回 `false` 即拦截。语义对齐主仓：`http:`/`https:` 交 `open_external`（复用 `bridge.rs:348` 已有实现，含协议白名单），其余一律丢弃。

**验证**：CDP 执行 `location.href = 'https://example.com'`，断言 URL 不变；再断言系统浏览器收到打开请求。

---

### 3.2 【P0】桌面通知是假成功

**壳的现状**（`bridge.rs:353`）：

```rust
"notify:desktop" | "notification:show" => Ok(json!({ "success": true })),
```

**返回成功，但不弹任何东西。**

**主仓怎么做的**：`misc-handlers.ts:31` 用 Electron `Notification` API，`isSupported()` 为假时返回 `{ success: false }`；`native-agent-runtime.ts:203` 处理反向请求（worker → 壳）的同名方法。

**渲染层有真实调用方**：
- `src/renderer/src/lib/tools/cron-runtime.ts:288`（定时任务完成提醒）
- `src/renderer/src/stores/chat-store/index.ts:1775`
- 反向通道：`src/main/ipc/reverse-handlers/index.ts:119` 把 `notify:desktop` 列进反向方法枚举

**为什么比「没实现」更糟**：没实现会走 `guess_worker_method` 兜底并打 WARN，能看出来；假成功让上层拿到 `success: true`，用户「没收到提醒」这件事只能靠人自己发现，日志里干干净净。

**修法方向**：加 `tauri-plugin-notification`（`Cargo.toml` 目前只有 `tauri-plugin-dialog`），`is_permission_granted()` 为假时返回 `success: false` —— 对齐主仓 `Notification.isSupported()` 的语义。注意 Windows 上通知归属靠 AUMID，`brand::set_app_user_model_id()` 已在启动最早期调用（`main.rs:164`），顺序不能动。

**验证**：调一次 `notification:show`，断言返回 `success:true` 且系统通知中心真出现条目；再在权限关闭状态下断言 `success:false`（反向验证，防止又写成假成功）。

---

### 3.3 【P1】登录自启完全没做

**渲染层有真实调用方**：`src/renderer/src/components/settings/RuntimePanel.tsx:33` 读、`:48` 写。设置页的「开机自启」开关点了会走兜底猜测，大概率静默失败。

**主仓的语义比「调个 API」复杂**，有三个必须迁过来的点（`main-window-config.ts:123-160`）：

1. **`--hidden` 标志**（`startup-flags.ts:18`）：OS 存的是**一整条命令行字面量**，`--hidden` 必须写在里面，才能实现「开机自启但不弹窗」。壳里完全没有 argv 解析入口。
2. **单一写入点**：主仓有三处会写自启（渲染端 IPC、设置页开关、启动时校准），全部收敛到 `applyLoginItem(openAtLogin, hideWindow)`。三个调用点各写各的，迟早对 `args` 产生分歧。
3. **每次启动自愈**（`reconcileLoginItemOnStartup()`）：注册表里那条是**快照不是引用**，exe 路径变了、或者条目建于该功能之前（没有 `args`），都只能靠每次启动重写来纠正。且 `openAtLogin` 要从 OS 读回，不能读自己的 config。

**修法方向**：`tauri-plugin-autostart` 支持 `--hidden` 这类 args。Windows 上落到 `HKCU\...\Run`。必须同样做「启动时校准」，否则本仓改过 exe 名（T-053 `wishful-claw-shell` → `wishful-work`）之后，老条目会指向不存在的路径。

---

### 3.4 【P1】二次启动不唤起窗口，而是报错退出

| | 主仓 | 壳 |
|---|---|---|
| 机制 | `app.requestSingleInstanceLock()` | `shell.lock` 文件（`create_new`） |
| 第二个实例 | `second-instance` → `revealMainWindowOrDefer()`，**唤起已有窗口** | 返回 `Err`，**启动失败** |
| 残留锁 | 由 OS 管 | 已有 stale 检测（读 pid + `process_alive` 探活），这块是对的 |

壳的 `main.rs:86` 在拿不到锁时给出的文案是「数据目录已被另一个壳实例占用……请先关掉另一个再启动」。**从用户视角，双击图标得到的是一个错误弹窗，而不是已经开着的那个窗口跑到前面来。**

文件锁本身不能删——它的原始目的（`main.rs:42` 注释）是防止两个实例共写同一个 `index.db`，让 SQLite WAL 出现偶发卡顿和数据竞争，这个判断是对的。要补的是**锁被占用时的行为**：探测到已有实例存活 → 不报错退出，改为唤起它。

**难点（需要先验证再动手）**：跨进程唤起需要一个壳内 IPC 通道。可选路径：命名管道 / 本地 socket / 窗口消息。**不能**只是 `ShowWindow(SW_RESTORE)` 找主窗口——按标题或类名找会误伤同名窗口，得先探明可行方案再立项，别拍脑袋写。

**反向验证要求**：改完之后必须能证明「两个实例同时写 `index.db`」仍然被挡住，不能为了唤起把锁的原始职责弄丢。

---

### 3.5 【P2】三套辅助窗口全缺 —— 29+ 个 IPC 没有宿主

这是**工作量最大的一块**，也是本轮分析发现的最大结构性缺口。

渲染层建了 4 个 HTML 入口，`vite.renderer.config.mts:40-45` 把它们全编进了 `dist-renderer`：

```ts
input: {
  index: resolve(REPO, 'src/renderer/index.html'),
  launcher: resolve(REPO, 'src/renderer/launcher.html'),
  clipboard: resolve(REPO, 'src/renderer/clipboard.html'),
  'file-search': resolve(REPO, 'src/renderer/file-search.html')
}
```

但壳只建了 `main` 一个窗口，`tauri.conf.json` 的 `app.windows` 是空数组，`capabilities/default.json` 的 `windows` 只有 `["main"]`。**构建产物齐全，运行时打不开。**

| 窗口 | 主仓窗口参数（关键点） | 渲染入口 | 主仓 IPC 注册点 |
|---|---|---|---|
| 快速启动器 | `frame:false` `transparent` `alwaysOnTop` `skipTaskbar` `show:false`，`blur` 延迟隐藏 | `launcher.html` | `launcher:*` 16 |
| 文件搜索 | **常规窗口**：有系统最小化/最大化/关闭、**进任务栏**、不置顶、不透明 | `file-search.html` | `file-search:*` 5 |
| 剪贴板历史 | `frame:false` `transparent` `alwaysOnTop` `skipTaskbar`，`blur` 隐藏 | `clipboard.html` | `clipboard:*` 8 |
| 插件视图 | `nodeIntegration:true` `contextIsolation:false`，每插件独立 `partition` | 插件自带 | `plugin:*` |

主仓给文件搜索单独写了注释解释为什么不置顶：**「失焦不隐藏（跟原窗口相反）：这是用户在用的窗口，挡住搜索是他自己的选择。」** 这种「每个窗口有自己的交互契约」的细节，整批迁移时最容易丢。

另有两处**隐藏窗口渲染抓取**（无渲染入口，直接 `loadURL` 第三方页面）：
- `web-fetch-handlers.ts:68` `fetchRenderedPage`：`show:false`、1280×800、`sandbox:true`、15s 超时。用于 `web:fetch-rendered`。
- `qr-page-capture.ts:111`：720×960、`show:false`。用于从登录页截图取二维码。

**为什么这块不能一把梭**：launcher / clipboard 需要全局快捷键触发（§3.6 也没做），没有快捷键它们根本没有入口。所以 P2 内部还有顺序依赖：**快捷键是 launcher / clipboard 的前置条件**。

> 范围建议：先只做 `file-search`（它不依赖全局快捷键，且渲染层 `file-search:count` / `icons` 等调用已成型），验证「Tauri 多窗口 + capabilities 扩展」这条路能走通，再决定 launcher / clipboard 做不做。

---

### 3.6 【P3】全局快捷键全缺（且不是 `globalShortcut` 一句话的事）

主仓 `priority-shortcuts/` 不是普通的快捷键注册，它做了两件额外的事：

- `bridge.ts:70/142/147` 走 `globalShortcut` 注册
- **另起一个 PowerShell + C# `SetWindowsHookEx` 桥接进程**（`priority-hotkey-bridge-script.ts`，28,162 字节）去拿**真实前台窗口**和**光标位置**——因为 Electron 自己的 API 在不聚焦时拿不到这两个值
- `pe-icon-extractor.ts`（7,775 字节）：直接读 PE 的 `RT_GROUP_ICON` / `RT_ICON`，因为 `app.getFileIcon` 走 `IImageList::GetIcon`，渲染不了 PNG 压缩图标

**结论：这块不建议在本轮碰。** 它依赖的东西（桥接进程、PE 解析）跟「跑通 Rust 壳」不在一个量级上，而且不做 launcher 的话它也没有消费方。

---

## 4. 已对齐项（不要重复劳动）

这几项之前反复出过问题，现在确认是对齐的，后续排查别再从零怀疑：

1. **托盘**：`tray.rs:31` 建托盘，图标编译期 `include_bytes!` 嵌入（打包后不丢），左键 toggle、右键菜单（显示/隐藏 + 退出），`show_menu_on_left_click(false)` 对齐 Electron 单选行为，tooltip 带「(开发版)」后缀区分正式版。
2. **关闭守卫**：`main.rs:714` 接了 `install_close_guard`，点 X → `prevent_close` + `hide`，只有托盘菜单「退出」才 `app.exit(0)`。
3. **最小化语义**：走系统默认（任务栏图标保留），**不**拦截成隐藏。T-059 / T-060 的弯路已固化成 `brand.rs:67` 起的注释。
4. **`WM_SIZE` 拦截**：`main.rs:363` 的 `SetWindowSubclass` 在最小化时把 webview bounds 钉成最小化前的客户区，页面收不到 resize —— 这是 T-061 的正解，别改回去。
5. **AppUserModelID**：`main.rs:164` 在最早时机调用（晚设 Windows 会先按 exe 路径推出临时组）。
6. **不适用项**：系统菜单、电源事件、自定义协议注册——主仓也没做，不是缺口。

---

## 5. 登记与下一步

| 需求 | 优先级 | 内容 |
|---|---|---|
| **T-067** | P0 | 导航守卫：`on_navigation` 拦掉一切顶层导航，`http:`/`https:` 交 `open_external`，其余丢弃 |
| **T-069** | P0 | 通知去假成功：接 `tauri-plugin-notification`，`isSupported` 为假返回 `success:false` |
| ~~**T-070**~~ | P1 | **✅ 已做（2026-11-06）**：`app:get/set-login-item-settings` + 启动校准已通（`login_item.rs`）；`--hidden` 语义挂起，等 `main-window:*` 通道落地。详见 `docs/PROGRESS.md` |
| **T-071** | P1 | 二次启动唤起已有窗口（先探方案，保住文件锁原有职责） |
| **T-072** | P2 | 多窗口面第一步：`file-search` 窗口 + capabilities 扩展 |
| **T-073** | P3 | 全局快捷键（含前台窗口/光标桥接）—— 暂不启动 |

编号占用：T-067、T-069 ~ T-073（T-068 已被 IPC 覆盖率重算占用）。明细见 `docs/PROGRESS.md`。

**开工顺序建议**：~~T-037~~（已做）→ T-067 → T-069 → ~~T-070~~（已做）→ T-071 → T-072。前两个都是「小改动、大风险面」，先做收益最高。

---

## 附录：复核命令

```powershell
# 壳侧：这些关键字应当逐渐从「无」变成有命中
Select-String -Path src\tauri\src\*.rs -Pattern "on_navigation|notification|login"

# 主仓 7 处建窗
Get-ChildItem -Recurse -Path src\main -Include *.ts |
  Select-String -Pattern "new BrowserWindow\("

# 渲染层 4 个 HTML 入口
Get-ChildItem src\renderer -Include *.html -Recurse |
  Where-Object { $_.FullName -notmatch 'node_modules' }

# capabilities 声明了哪些窗口
Get-Content src\tauri\capabilities\default.json
```
