# 12 渲染引擎假设（Chromium 专属调用）

| 项 | 内容 |
|---|---|
| 归属层 | 前端（`src/renderer` / `src/shared` / `src/tauri/shim`） |
| 状态 | `门控待归位` |
| Windows 实现 | `src/tauri/vite.renderer.config.mts`（build target 钉 `chrome110`）、`src/tauri/shim/api-shim.js`、`src/shared/browser-plugin.ts` |
| 依赖的 Windows 原语 | 无（依赖的是 **Chromium 引擎语义**，不是 Windows） |
| 其它平台等价物 | macOS WKWebView / linux WebKitGTK：**没有** `performance.memory`、没有 `navigator.userAgentData`，`-webkit-app-region` 行为不同 |
| 判据 | 同一份前端在 WebKit 下白屏为零；能力缺失时**优雅降级**（面板显示「本引擎暂不可测」）而不是 `TypeError` 打断渲染 |

## 现状

词表里这条标 `门控待归位`，指的不是 `cfg(windows)`，而是**把 Chromium 假设散在各处**：

1. `vite.renderer.config.mts` 把 target 钉在 `chrome110`，注释说明是「WebView2 在用户机器上可能落后若干版本」——这个取法本身没错，但它是**按 Chromium 版本号**表达兼容性的；
2. `shim/api-shim.js` 里有三类 Chromium 私有能力：`performance.memory`（内存面板的真实数据来源）、`navigator.userAgentData.brands`（UA 伪装必须与 UA 自洽，否则被判伪装）、`window.chrome`（Electron 身份伪造）；
3. `-webkit-app-region: drag` 在 WebView2 里无效（标题栏拖动由壳接管），在 WebKit 上同样不可靠。

## 缺口

- 缺一层**引擎能力探测**：现在每处直接 `if (performance.memory)` 式的判断散在 shim 里，跨引擎时要在一个地方给出「本引擎支持哪些能力」，其余代码只读这份结果。
- 这是**唯一「不做就会越来越贵」的一条**：新写的前端代码会不断复制 Chromium 假设，越晚收口拆得越多。

## 备注

- 相关需求：T-172（钉 WebView2 基线）、T-311（UA 变换 + 指纹表）、免费对话「使用环境异常」的伪装修复。
- 最低成本的收口方式：共享层禁止直接出现 `performance.memory` / `navigator.userAgentData` / `window.chrome`，一律走 capability 探测层；加一条 lint 门禁即可，不需要改行为。
