# W02 WebView2 指纹字段（`userAgentData.brands`）

| 项 | 内容 |
|---|---|
| 结论 | **暂不豁免**（登记为缺口，不是「不做」） |
| 理由 | 该字段是 Chromium 的 client hints，WebKit 引擎**没有这个概念**。它不是「值不对」，是「不存在」—— 在 WKWebView / WebKitGTK 上伪造一个出来，等于凭空造一个引擎不具备的身份，比不伪造更容易被判定为异常。归 [12 渲染引擎假设](../detail/12-renderer-engine.md) 统一处理 |
| 证据 | `src/tauri/shim/api-shim.js`（UA 与 `brands` 必须自洽，注释写明「两边对不上就被判伪装」）、`src/shared/browser-plugin.ts` |
| 若要支持 | 不伪造该字段；改为在能力探测层声明「本引擎无 client hints」，让上层的指纹策略按引擎分支，而不是按 Chromium 的形状硬凑 |
| 裁定 | —（未裁定） |
| 日期 | 2026-11-17 |

## 变更史

- 2026-11-17 首版：登记为缺口，**不进「已豁免」结论** —— 免得日后把「没想清楚」读成「已经决定不做」。
