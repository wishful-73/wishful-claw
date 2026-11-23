# 上游基线：`deepseek-harness`（我们是自定义 dsh 客户端）

> 建立：2026-11-23（T-469）
> 维护：每次升 `@deepseek-ai/*` 依赖 / 换 vendor 副本 / 对齐上游语义时，先改这里，再改代码。

## 一、为什么要这份文件

WishfulClaw 不是「自己发明一套插件体系」，而是**在 dsh 之上做自定义客户端**：

- 宿主侧直接依赖 `@deepseek-ai/dsh` 全家桶（`~/.wishful-work-dev/dsh-host/node_modules/@deepseek-ai/*`），
  插件的 `ctx.get('llm')`、`inject` 清单、`client.js` 的座位注册都按 dsh 的正式契约走；
- 渲染侧内嵌了几份 dsh 客户端包（`src/renderer/src/vendor/`），自己实现座位注册表、主题 token 映射。

所以「上游长什么样」是我们的**事实来源**。以前靠插件报错、靠日志反推，代价是每来一个新插件就补一次课
（T-464～T-468 全是这一类）。这份文件把事实落到盘上：**版本、差异、怎么看**。

## 二、上游仓库与基线

| 项 | 值 |
|---|---|
| 仓库 | `https://github.com/deepseek-ai/deepseek-harness.git` |
| 本地副本 | `D:\claw\deepseek-harness`（只读参考，不参与构建） |
| 当前基线 | tag **`dsh-v0.2.3-alpha.2`** / commit **`4b399c39a6`** / `release(dsh): 0.2.3-alpha.2 (#8961)` |
| 对齐时间 | 2026-11-23（此前停在 `4878cdabd8` `0.2.0-rc.1`，落后 8689 提交） |
| 仓库形态 | monorepo，`packages/` 55 个；`vendor/` 内是 cordis / cosmokit / group / hmr / include / loader / logger-console / schemastery / timer |

> 注意：`D:\claw\wishful-work\vendor` **不存在**。我们的 vendor 副本在 `src/renderer/src/vendor/`。

## 三、我们实际依赖的版本

宿主侧（`dsh-host/node_modules/@deepseek-ai/*`，共 ~300 个包，一条 `@deepseek-ai/dsh` 伞包拉全）：

| 包 | 版本 |
|---|---|
| `@deepseek-ai/dsh` 及全部 `dsh-*` 子包 | **0.2.2-rc.5** |
| `@deepseek-ai/cordis` | 4.1.0 |
| `@deepseek-ai/cordis-plugin-{group,include,loader,timer}` | 1.1.0 / 1.1.0 / 1.1.0 / 1.2.0 |
| `@deepseek-ai/cosmokit` | 1.9.0 |
| `@deepseek-ai/schemastery` | 3.19.0 |
| `@deepseek-ai/node-addon-system` | 0.1.2 |
| `@deepseek-ai/libreoffice-kit*` | 0.2.3 |

**我们比上游基线落后一个 minor 的预发布**（`0.2.2-rc.5` → `0.2.3-alpha.2`）。
`dsh-v0.2.2-rc.5..dsh-v0.2.3-alpha.2` 之间 2348 个提交，commit message 中**无 BREAKING 字样**，
但**未做逐包 changelog 审阅**——升级前必须按 §五 的流程走，不做「直接换版本号试试」。

渲染侧内嵌副本（`src/renderer/src/vendor/`）：

| 目录 | 体积 | 上游对应 |
|---|---|---|
| `dsh-primitives/` | 67 文件 / 344.2KB | `packages/client/ui-primitives` + `ui-theme` 的 token |
| `dsh-client-ui-dockkit/` | 22 文件 / 199.9KB | `packages/client/ui-dockkit` |
| `dsh-client-ui-slots/` | 3 文件 / 83.7KB | `packages/client/cordis-client-runner` 的 slot 契约 |
| `dsh-client-store/` | 2 文件 / 16.3KB | `packages/client/*-store` |
| `dsh-brand/` | 1 文件 / 1.5KB | `packages/client/ui-brand`（无 `package.json`） |

## 四、已盘点的差异（2026-11-23 快照）

### 4.1 座位表（slot catalog）

- 上游 slot 权威文件：`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`
  （由 `scripts/gen-client-catalog.ts` 生成，**禁止手改**；对外经 `cordis_inspect what:"client"` 服务）。
  基线 alpha.2 共 **131** 个 key。
- 上游布局根座位（`packages/client/ui-layout/src/client/index.ts:54` `SlotMap`）：
  `sidebar`(single/root)、`main`(**keyed**/root)、`rightbar`(single/root)、
  `shell.bottom`(single/root)、`shell.overlay`(list/root)。
- 我们的注册表：`src/renderer/src/lib/slots/registry.ts`（378 行），**只支持 `single` / `list`**；
  `keyed` 与 `session-maybe` 明确不实现（T-386 的口径）。内置座位 `pluginId='builtin'`、`priority=0`。
- 现有座位映射：`sidebar`→`sidebar`、`chat.frame`→**`conversation`**、`message.bubble.tail`→`conversation.chat.turnTail`、
  `shell.overlay`→`shell.overlay`、`layout.main`→`main`。
- **已知缺口**：裸 `conversation` 在上游 rc.5 / alpha.2 的 slot-catalog 与
  `ui-conversation/src/client/contract/slots.ts` 里**都不存在**（上游用 `conversation.user.text` 这类带前缀 key）。
  → 登记为 **T-471**。

### 4.2 主题 token

- 上游 `packages/client/ui-theme/src/styles/design-platform.css`：**237** 个 `--dsw-*`。
- 我们 `src/renderer/src/vendor/dsh-primitives/tokens.css`（T-394 刀 H 单向映射到 `--background/--card/...`）：**70** 个。
- 上游 `ui-primitives/src/MenuSurface.module.css` 用的 `--dsw-menu-surface-fill` / `--dsw-menu-backdrop-filter` /
  `--dsw-alias-bg-base`，**上游主题里没有同名 token 定义**（是组件自带 fallback）；T-458 补的几条属口径外自造。
  → 登记为 **T-470**（与 T-458 透明菜单同源）。

### 4.3 宿主服务面

- 上游服务名的权威来源：`super(ctx, '<name>')` 的声明处（`packages/*/src/**`），基线 **130** 个
  （已剔除 fixtures）；命令 `node .wishful-work/notes/probe-service-parity.mjs`。
- 我们 provide **14** 个：`tools` / `sessionProjections` / `systemPrompt` / `webServer` / `loader` /
  `commands` / `desktopProfiles` / `desktopPnpm` / `profileContext` / `llm` / `agentDefaultModel` /
  `fs`（vendor `LocalFileSystem`）/ `skills`（runtime 单独 push）/ `tools`。
- **差距 122 个** —— 这就是 T-464～T-468 全部现场的共同背景：插件按完整 dsh 契约写，
  我们只实现了其中能用原生能力顶上的一小块。**这不是「缺 bug」，是产品面取舍**：
  会话引擎（`sessions` / `sessionQuery` / `sessionController`）、终端、MCP、子代理、
  plan mode、workflow 等整套服务都在缺口里。
- 契约清单所在：`src/host/extensions/extension-service-stubs.ts` 的 `HOST_PROVIDED_SERVICES`
  （`tools` / `sessionProjections` / `systemPrompt` 是**空实现**；`webServer` 真实现；`loader` 为只读视图）。
- 装载语义：`extension-cordis-loader.ts:26-29`，`state=0` = pending（`inject` 缺服务就等，不报错）。
- 插件侧取服务靠 `ctx.get('xxx')` / `inject`：**每接一个新插件，先 grep 它的源码，把要的服务对着 `HOST_PROVIDED_SERVICES` 点名**。
- 已知不接（口径已定）：`sessionQuery` / `sessionController`（背后是整套会话引擎）→ 状态如实显示 `waiting`。

## 五、同步流程

### 5.1 更新上游源码副本

```powershell
# 1. 先试直连
git -C D:\claw\deepseek-harness fetch origin master --tags
# 2. 直连超时（exitCode 124 / 300s 硬等）才启代理：
Start-Process "C:\Program Files\Clash Verge\clash-verge.exe"
#    轮询直到通：curl.exe -x http://127.0.0.1:7897 -s -o NUL -w "%{http_code}" -m 15 https://github.com/  → 200
git -C D:\claw\deepseek-harness -c http.proxy=http://127.0.0.1:7897 -c https.proxy=http://127.0.0.1:7897 fetch origin master --tags
# 3. 同步到远端头（本地是只读参考，无自有改动）
git -C D:\claw\deepseek-harness reset --hard origin/master
# 4. 用完关代理：按进程名精确停，不做全进程扫杀
Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'clash-verge.exe','verge-mihomo.exe' } | ForEach-Object { Stop-Process -Id $_.ProcessId }
```

记下新 tag / commit，回填本文件 §二。

### 5.2 升级依赖或 vendor 副本前必须做的三件事

1. **读上游 changelog 与 `packages/` 结构性变化**（新增/删除/改名的包、slot-catalog 增删、token 增删），
   写进本文件 §四；
2. **拿 `HOST_PROVIDED_SERVICES` 对着上游相应包的类型定义点一次名**；
3. 升级后跑 `npm run ci:checks` + `npm run typecheck:node` + 真机起壳，三条都绿才继续。

### 5.3 常用查看指令

| 想知道 | 命令 / 位置 |
|---|---|
| 全部座位 key | `Grep`：`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts` 里的 `^\s+key: '([^']+)'` |
| 我们 vs 上游座位差集 | `node .wishful-work/notes/probe-slot-parity.mjs` |
| 已装插件要哪些我们没实现的座位 | `node .wishful-work/notes/probe-slot-demand.mjs` |
| 布局根座位 | `packages/client/ui-layout/src/client/index.ts` 的 `SlotMap` |
| 全部 `--dsw-*` token | `packages/client/ui-theme/src/styles/design-platform.css` |
| token 三层差集 | `probe-dsw-token-parity.mjs` / `-usage.mjs`（vendor 组件）/ `-plugins.mjs`（已装插件）/ `-fallbacks.mjs`（取 fallback 值） |
| 上游服务名清单 | `node .wishful-work/notes/probe-service-parity.mjs`（扫 `super(ctx, '<name>')`） |
| 服务契约类型 | `packages/*/src/index.ts` 的 `Context` 声明 / `declare module '@deepseek-ai/cordis'` |
| 某插件要什么服务 | `Grep` 插件源码里的 `ctx.get('` / `inject:` |

## 六、单据索引

| 单 | 内容 |
|---|---|
| T-469 | 建立本文件 + 迭代开工步骤（已实施） |
| T-470 | `--dsw-*` token 缺口与 T-458 口径外自造 token 收敛 |
| T-471 | 座位名与上游 slot-catalog 对齐（裸 `conversation` 死座） |
