# IPC 缺口清单里的假缺口（T-121）

> 2026-11-07 · 本仓 `wishful-work`
> 起因：准备补 `extension:update` 等四条，实测发现**它们本来就是通的**

## 0. 一句话

**`ipc-gap-scan.mjs` 报的「缺口」里，有一类根本不是缺口 —— 它们靠兜底猜名字猜对了，
静态扫描看不见运行时。** 在补任何缺口之前，必须先跑一次运行时探针；否则会去「修」
一个没坏的东西，然后以为自己干了活。

---

## 1. 怎么发现的

`extension:*` 被扫成 4 条缺口（`install-from-folder` / `update` / `remove` / `read-asset`），
我在 `bridge.rs` 的 `THIN_FORWARDERS` 里加了四条映射，注释里写「兜底猜不中，名字对不上」。

**写完先验证了一句，结果打脸：**

```
extension:install-from-folder   OK  6ms  {"error":"Missing extension source path","success":false}
extension:update                OK  4ms  {"error":"Invalid extension update","success":false}
extension:remove                OK  5ms  {"error":"Invalid extension id","success":false}
extension:read-asset            OK  4ms  {"error":"Invalid extension id"}
```

四条全部返回了 **worker 产出的业务错误**（参数是我瞎传的，所以报「非法」）。
如果是猜错名字，回的会是 `{"error":"Unsupported method: ..."}`。
**管道是通的，从头到尾都通。**

改动已回退 —— 留着只会是四条没人需要的新增映射。

---

## 2. 为什么会这样：兜底规则恰好猜对

```rust
// bridge.rs guess_worker_method
[domain, rest @ ..] if !rest.is_empty() => format!("{}/{}", domain, rest.join("-")),
```

`extension:install-from-folder` → 按 `:` 切成 `["extension", "install-from-folder"]`
→ 拼成 `extension/install-from-folder`。

而 worker 注册的正是 `extension/install-from-folder`（`ExtensionModule.cs:25`）。

**猜对了。因为主仓的命名规律就是 `域:动作` → `域/动作`，且动作内的 `-` 原样保留。**
凡符合这个规律的通道，兜底全都能通 —— 静态扫描却一个都看不见，因为它们
**在 Rust 源码里没有字符串字面量**。

扫描器的判据在文件头写得很清楚：

```js
// 「Rust 侧有没有处理」的判据：src/tauri/src/** 里出现过这个 channel 的字符串字面量，
// 或命中前缀族。
//
// 判据是宽的 —— 宁可误判为「已覆盖」，也不要给人一份假的缺口清单。
```

它防的是**假覆盖**（放宽到猜），代价就是**假缺口**（看不见兜底）。这是方法论上的取舍，
不是 bug。但**读报告的人必须知道这一点**，否则会去补不需要补的东西。

---

## 3. 判据：什么时候「缺口」是真的

单看静态报告不够，得三条一起：

| 检查 | 命令 | 结论 |
|---|---|---|
| ① 静态 | `node scripts/probes/ipc-gap-scan.mjs` | 报缺口 |
| ② 运行时打一发 | `node scripts/probes/soft-fail-scan.mjs --channel <ch>` | **`未实现` = 真缺口**；`OK` = 假缺口 |
| ③ 主仓有没有 | 在 `D:\claw\wishful-claw\src\main` 里搜该 channel | 主仓也没有 ⇒ 死通道/未开发功能，别补 |

**② 是分水岭。** 已经实测过的例子：

| 通道 | 静态 | 运行时 | 真相 |
|---|---|---|---|
| `extension:update` 等 4 条 | 缺口 | `OK`（worker 业务错误） | **假缺口**，兜底猜对了 |
| `launcher:*` / `clipboard:*` / `file-search:*` 11 条 | 缺口 | `未实现` | 真缺口（T-072） |
| `commands:load` | 缺口 | — | **主仓自己也没有**，渲染层单方面在调 |
| `process:*` 3 条 | 缺口 | — | **主仓自己也没有** |
| `browser:clear-cookies` / `import-cookies` | 缺口 | — | **主仓自己也没有** |

---

## 4. 主仓也没有的那几条

在 `D:\claw\wishful-claw\src\main` 全量搜过（15 条候选）：

```
process:kill                   主仓零提及 ← 不需要跟
process:list                   主仓零提及 ← 不需要跟
process:write                  主仓零提及 ← 不需要跟
browser:clear-cookies          主仓零提及 ← 不需要跟
browser:import-cookies         主仓零提及 ← 不需要跟
mcp:all-servers-info           主仓已注册 1
mcp:connect                    主仓已注册 1
mcp:disconnect                 主仓已注册 1
mcp:server-info                主仓已注册 1
browser:set-device             主仓已注册 1
extension:*                    主仓已注册 4（本仓兜底已通，见 §2）
```

**渲染层在调、主仓也没实现** —— 这类是「功能画了饼但没做」，不是本仓的移植缺口。
补它们等于替主仓开发新功能，与本仓主线（跑通壳 + 内存）无关。

---

## 5. 真正待补的（核对后）

| 族 | 条数 | 代价 | 结论 |
|---|---:|---|---|
| `ssh:*` | 28 | 连接池 + SFTP over SSH（主仓用 `ssh2`） | 大工程，单开需求 |
| `mcp:` connect/disconnect/info ×4 | 4 | MCP 协议客户端（stdio 子进程 + JSON-RPC 握手 + capability 协商） | 大工程，单开需求 |
| `terminal:*` | 5 | Windows 需 ConPTY（主仓依赖 node-pty） | 大工程 |
| `plugin:exec` / `plugin-asset:*` | 20 | 插件沙箱执行 | 大工程 |
| `browser:set-device` | 1 | 见 §7 —— **不该补** | 面板本身不可用 |

**68 条「有真实调用方的缺口」里，绝大多数是这四五个子系统。** 不是「补几行映射」的量级。

---

## 7. 陷阱：补了通道，功能也回不来

`browser:set-device` 是**真缺口**（运行时实测返回 `未实现`），主仓也有实现，
看着是该补的那一个。**但补它没有任何意义。**

### 为什么

主仓的实现（`misc-handlers.ts:232`）长这样：

```ts
const target = webContents.fromId(args.webContentsId)
target.enableDeviceEmulation({ ... })
```

`webContents` 是 **Electron 的东西**。而本仓的 `BrowserPanel.tsx:73` 用的是：

```ts
const webviewRef = useRef<Electron.WebviewTag | null>(null)
```

**`<webview>` 标签是 Electron 特有的自定义元素，Tauri 的 WebView2 里不存在。**

实测（CDP 9334）：

```json
{ "webviewTags": 0, "customElementsWithWebview": false, "hasElectron": "object" }
```

`window.electron` 在（那是 shim 造出来的假对象），但 **DOM 里一个 `<webview>` 都没有，
`customElements.get('webview')` 也是 `false`** —— 标签根本没被识别成组件。

### 后果

`BrowserPanel` 整个面板在本仓**渲染不出浏览器**。在这种状态下：

- 补 `browser:set-device` → 没有 webview 可以仿真，调用方 `syncBrowserDeviceEmulation`
  第一步 `target.webview.getWebContentsId()` 就抛异常
- 补 `browser:clear-cookies` → 同上，主仓也没有这条，本来就不该补

**判据：一个通道要补，得先确认它的调用方在 Tauri 下能走到调用那一步。**
否则补完只是让报错从「通道未实现」变成「webview 不存在」，工作量白花。

浏览器面要能用，得用 Tauri 的 `WebviewWindow` 或 `<iframe>` 重做整个面板 ——
那是独立需求（本仓 `plugin_view.rs:209` 里有 `WebviewWindowBuilder` 的现成范式）。

---

## 8. 下次照这个顺序查

```powershell
# 1. 静态：拿缺口清单
node scripts/probes/ipc-gap-scan.mjs

# 2. 对想补的每一条，先打运行时一发
node scripts/probes/soft-fail-scan.mjs --channel extension:update

# 3. 判「未实现」还是「OK」—— OK 就不要动，那是假缺口

# 4. 只有真缺口，再去主仓看有没有现成实现
```

**别跳过第 2 步。** 我这轮差点交了四条白干的映射，就是因为它能「看起来该补」。
