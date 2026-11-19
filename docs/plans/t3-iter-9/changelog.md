# t3-iter-9 变更日志

> 本迭代从 2026-11-19 起。此前的日志在 [`../t3-iter-8/changelog.md`](../t3-iter-8/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

## 18:5x 刀 1 实测清点：41 条里只有 16 条真会被打，缺的 11 条全是 GET

起 dev 壳（`npm run dev:full`，2.0.3，CDP 9334）跑通了，然后**不去猜文档的数字，直接数插件客户端**：

```
node .wishful-work/notes/count-market-routes.mjs \
  ~/.wishful-work-dev/extensions/dsh-agent-plugins-market/node_modules/dsh-agent-plugins-market/client/client.js
```

`MARKET_ROUTES` 定义了 41 条（与 T-392 文档一致），但**当前这个版本真正引用到的只有 16 条**。
剩下 25 条（`sources/*`、`lsp-servers/*`、`mcp-servers/*`、`set-surface`、`surface-toggles` …）
写了定义没被调 —— 它们对应的是我们截图上根本走不到的界面。先把它们排到后面，不先写 25 个空壳。

已答 9 个 handler（`dsh-host-api.ts`）：`overview` / `tab-layout` / `progress` /
`tab-layout/set` / `tab-layout/order` / `install` / `uninstall` / `set-enabled` /
`extension-presets`（404 带 `code`）。

**真正缺且会被打的 11 条**：

| 路由 | 何时被打 | 我们有没有真数据 |
|---|---|---|
| `suite` | 点开任意一张套件卡 | 有（同一份 overview 数据） |
| `suite/document` | 详情里展开文档 | **没有**（我们只有目录索引，没存源文件） |
| `suite/document/translation` | 翻译按钮 | **没有** |
| `mcp-status` | 设置页 MCP 页签 | 有（`mcp/status`） |
| `mcp-backend` | MCP 页签的「后端」段 | 部分 |
| `model-catalog` | 模型页签 | 有（provider store） |
| `server-config` | 新建服务时的默认值 | **没有**（我们没有 server） |
| `user-panel` | 技能 / 专家 / 指令面板 | 有（skills / personas / commands） |
| `menu-row-faces` | 菜单行文案 | 空对象（我们没插件菜单行） |
| `lsp-status` | LSP 页签 | **没有 LSP** |
| `translations/clear` | 清翻译缓存 | **没有** |

一个重要发现（决定写法）：**GET 路由回非 2xx 时，客户端只抛 `RequestFailedError(label, status)`，
`body.error` 根本不读**（`getJson`，`client.js:1603-1611`）。所以「如实 501 + 人话原因」
写在 body 里 = 白写，面板只会显示 `MCP status failed`。**要么给真数据，要么就是一句 failed。**
（POST 走 `postOkJson` 会读 `payload.error`，写入路由的如实失败仍算数。）

这条把「如实降级」的写法分成两半：写入路由可以 501 + 人话；只读路由只能二选一 —— 真数据，或者 failed。
这直接决定了刀 2 不能拿「如实 unsupported」凑数。


老大 18:33：「开新迭代，把之前的欠账登记移过来，继续推进 dsh 插件市场」。

分支 `dev/t3-iter-9` 从 main `3cc661d` 切出（= t3-iter-8 收尾、tag `work-dsh-plugins-20261119`）。

接手账写在 [`plan.md`](./plan.md) §二，分四类，单据一律留在 t3-iter-8 目录（搬走会断引用）：

- **主线（要写代码）** 8 条：T-392 期 3、T-391 余量、T-407 刀 3、T-390 刀 0/3/5、T-394、T-393、T-398、T-413。
- **验收债（只差真机）** 28 条，按「装包与启动 / 进程与 sidecar / 插件体系 / 编辑与终端 / 面板」分五批。
- **功能缺陷** 3 条：T-411（终端上下键丢焦点）、T-410（截图拿旧帧 + 进程全灭）、T-417 判据 2/5/6。
- **工程账** 1 条：根目录 `pnpm-lock.yaml` / `pnpm-workspace.yaml` 去留，进 §五 待决策。

刀序把「喂饱市场插件的界面」放在最前：T-392 期 3 不落，市场的 mcp / 模型页永远空；T-390 门面不补，
装进来的 ui 插件只画不干活；T-407 刀 3 不落，插件自己的 `fetch('/xxx')` 还是落到 index.html。
三件是同一层（宿主对插件的承诺），一起做才不互相返工 —— 这是本轮的方法论判断，先写在这儿，
后面哪一刀想插队都得先说服这条。

刀 1 先实测清点（起 dev 看市场插件现在报哪几条缺数据、哪些路由 404），不许照文档猜缺口 ——
T-391/T-392 的账面数字与真机对不上过。
