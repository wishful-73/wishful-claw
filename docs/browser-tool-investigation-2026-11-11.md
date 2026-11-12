# 浏览器工具排查报告（2026-11-11）

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> 起因：兄弟报「agent 打开内置浏览器后，浏览器早就加载完了，agent 还在等工具调用，
> 大约 30 秒后才继续」
> 结论：**问题已修复（T-256），当前代码实测 149 ms 返回。本轮没有新的产品缺陷。**
> 附带产出：登记 T-258 —— 我自己的探针犯了个严重错误，值得写下来。

---

## 一、结论先行

| 问题 | 状态 |
|---|---|
| agent 调浏览器工具卡 30 秒 | **T-256 已修**，实测 `BrowserNavigate` 全程 **149 ms** |
| 右面板打开后宽度为 0 / 不显示 | **不存在**，是我探针的假象（见第三节） |
| `<webview>` 在 Tauri 壳里能不能用 | **能用**，`did-finish-load` 在 **264 ms** 到达 |
| 面板在后台时工具还能不能用 | **能**，关掉面板同样 149 ms 成功 |

实测环境：干净 dev 壳（主进程 PID 33448，CDP 9334），数据目录 `.wishful-work-dev`。

---

## 二、30 秒到底卡在哪（T-256 的完整链路）

浏览器工具是**三层**在跑，卡在第三层的事件派发上：

```
C# worker（120 s 兜底）
  └─ 反向请求 browser/tool-request
       └─ 渲染层 renderer-tool-bridge（60 s 兜底）
            └─ handleNativeBrowserToolRequest
                 └─ waitForLoad(webview)   ← 30 s 兜底，就是兄弟看到的那个数
                      └─ 等 did-stop-loading / did-fail-load
                           └─ shim 的 __emit()   ← 真正断在这
```

`waitForLoad` 默认 `timeoutMs = 30000`（`browser-webview-helpers.ts:48`）。
它只听两个事件：`did-stop-loading` 和 `did-fail-load`。
事件不来 ⇒ 只能等满 30 秒。

根因是 `api-shim.js` 里一行：

```js
event.target = this        // Event.target 是只读访问器，严格模式下必抛 TypeError
this.dispatchEvent(event)  // 永远执行不到
```

抛在 `dispatchEvent` **之前** ⇒ **所有** pane 事件都派发不出去。
页面早就好了，agent 收不到通知。

这解释了全部三个现象：

- 为什么恰好卡 30 秒（正好是 `waitForLoad` 的兜底值）
- 为什么页面明明出来了 agent 不知道
- 为什么自动化测试在 Electron 主仓从没暴露（真 `<webview>` 不走这段 shim）

---

## 三、我踩的坑：探针拿错了 store 实例

这条值得单独说，因为它差点让我去改**本来没坏**的代码。

排查过程中我需要模拟「agent 打开浏览器面板」，于是写了：

```js
const st = (await import('/@fs/D:/claw/wishful-work/src/renderer/src/stores/ui-store.ts')).useUIStore
st.getState().setRightPanelOpen(true)   // 结果：DOM 完全不动
```

看起来像铁证：store 说 `true`，组件 hook 说 `false`，DOM 宽度 `0px`。

**但应用代码从来不用这个路径。** 它写的是：

```ts
import { useUIStore } from '@renderer/stores/ui-store'
```

Vite 的 `root` 是 `src/renderer`、别名 `@renderer → src/renderer/src`，
所以同一份 `ui-store.ts` 被解析成**两个不同的 module id**，求值两次，
得到**两个互相独立的 zustand store**。我操作 A，组件订阅 B。

换成应用实际用的路径：

```js
const st = (await import('/src/stores/ui-store.ts')).useUIStore
```

| 阶段 | store | 组件 hook | DOM |
|---|---|---|---|
| 初始 | `false` | `false` | `width: 0px` |
| `setRightPanelOpen(true)` | `true` | `true` | **`width: 384px`** |

**三者同步翻转，右面板本来就是好的。**

已登记 **T-258**，把判据写死：探针的 `import()` 路径只要和应用源码写法不一致，
必须先用一次「已知会成功的变化」证明 `sameInstance === true`，否则一切
「状态不同步 / 订阅断了」的结论都不成立。

---

## 四、实测数据

### 4.1 `<webview>` polyfill 事件链

自建元素 → 设 `src` → 监听 6 个事件：

| 事件 | 到达时刻 |
|---|---|
| `did-start-loading` | 214 ms |
| `page-title-updated` | 215 ms |
| `did-finish-load` | **264 ms** |
| `dom-ready` | 265 ms |
| `did-stop-loading` | 265 ms |
| `did-navigate` | 265 ms |

整轮 770 ms。T-102 的 polyfill 工作正常。

### 4.2 真实工具路径

```js
handleNativeBrowserToolRequest({
  toolName: 'BrowserNavigate',
  input: { action: 'goto', url: 'https://example.com' },
  sessionId: '<当前会话>'
})
```

| 场景 | 耗时 | 结果 |
|---|---|---|
| 面板开着 | **149 ms** | `success: true`，`title: "Example Domain"` |
| 面板先关掉再调（后台） | **149 ms** | `success: true` |
| 第二次导航到 github.com | **149 ms** | `success: true` |

---

## 五、一个必须记住的环境判据

排查开头 CDP 9334 **连得上、`Page.reload` 也能成功**，
但 `Get-Process wishful-work` 是**空的**。

原因：端口被**孤立的 `msedgewebview2`（PID 34940）**占着，dev 壳主进程早就退出了。
我对着一个没有宿主的渲染进程测了好几轮，完全没察觉。

**判断 dev 壳是否活着，不能只看 CDP 通不通：**

```powershell
netstat -ano | Select-String ":9334.*LISTENING"
Get-Process -Id <该 PID> | Select-Object ProcessName, Path
# ProcessName 必须是 wishful-work；是 msedgewebview2 就说明是孤儿
```

---

## 六、下一步

主线轴（主仓 93 条缺口对账）已清零（T-236）。当前没有已确认的产品缺陷在挂着。

剩下的挂账几条都是**需要外部条件才能真正验**的：

| 项 | 卡在哪 |
|---|---|
| T-247 `0xC0000374` 堆损坏 | 根因未定位，需要复现时机 |
| T-040 会话淘汰 | 从未真触发过（要挂 2 小时以上） |
| 长挂机 LOH 堆积 | 要真挂 8 小时 |

**需要你配合的**：dev 壳现在跑着（PID 33448），如果你那边能复现「浏览器工具卡 30 秒」，
告诉我具体时间和会话，我去抓当时的日志——因为我这边已经复现不出来，只有 T-256 修复前的现场。
