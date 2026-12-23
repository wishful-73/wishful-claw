# Wishful Claw 软件内自动更新实施计划

> 编制日期：2026-08-31  
> 当前版本：`0.2.23`  
> 目标：让安装版 Wishful Claw 可以在软件内检查更新、下载更新、显示进度，并在用户确认后自动安装和重启。
>
> ⚠️ **状态：已实施。本文是当时的实施计划，不是现状说明。** 自动更新早已上线并多次发版，
> 现状（更新源、上传流程、核验清单）以 [release-workflow.md](release-workflow.md) 第四 / 六节为准。
> 本文中的路径与 IPC 名称是 `0.2.23` 时点的快照，后续重构已漂移（例如 `src/renderer/src/lib/updater/types.ts`
> 现在不存在）—— **要查实现在代码里查，别拿这份当索引**。
>
> 📌 **2026-12-10 追加**：2.0 换 Rust 壳后，本文 §3.2 / §4.1 里承诺的「启动时后台检查」
> **没有跟过来**，现在一条定时检查都没有。补做的需求登记在本文 [§13](#13-追加需求需求-14rust-壳补小时级后台巡检未实施)，
> 未实施。

## 1. 背景与结论

Wishful Claw 当前已经具备 Windows NSIS 安装包流程，但还没有软件内更新链路：

- `package.json` 当前版本为 `0.2.23`。
- `electron-builder.yml` 配置了 Windows NSIS，但没有 `publish` 配置。
- 依赖中没有 `electron-updater`。
- Main 进程没有 updater 模块，也没有 `update:check/download/status/install` IPC。
- Renderer 侧只有版本号展示，没有更新状态、下载进度或安装确认流程。
- 当前发布流程通过 GitHub Release 创建安装包，但没有把更新元数据作为发布验收项固定下来。

OpenCowork 的现行实现采用 Electron 官方生态中较稳妥的分层方式：

1. `electron-builder` 发布到 GitHub Releases。
2. Main 进程使用 `electron-updater` 负责检查、下载、错误处理和安装。
3. `autoDownload = false`，发现新版本后等待用户确认下载。
4. `autoInstallOnAppQuit = false`，下载完成后等待用户确认安装。
5. 通过 IPC 把 `update:available`、下载进度、下载完成和错误事件发送给 Renderer。
6. Renderer 提供更新弹窗、进度显示、打开发布页、立即安装和稍后处理。
7. 对安装包、绿色压缩包、兼容构建分别处理，绿色包和兼容包不执行自动安装。

本计划采用 OpenCowork 的核心策略，但按 Wishful Claw 的单窗口、Windows NSIS、Native AOT Worker 和现有 MessagePack IPC 结构重新实现。

## 2. 目标与非目标

### 2.1 本期目标

- 支持 Windows x64 NSIS 安装版的软件内更新。
- 应用启动后后台检查更新，不阻塞主界面。
- 设置页提供“检查更新”入口。
- 发现新版本后显示版本号和 Release Notes。
- 用户确认后开始下载，显示下载进度。
- 下载完成后显示“立即重启安装”和“稍后安装”。
- 安装前保留用户数据、配置、数据库、记忆和工作区文件。
- 网络错误、元数据缺失、校验失败、下载失败和安装失败均有可见提示并写入日志。
- 下载和安装操作具备幂等保护，避免重复请求和重复重启。
- 发布流程明确要求同时上传安装包和 `latest.yml`/校验元数据。

### 2.2 本期不做

- 不实现应用内热更新，不替换当前进程中的 JS 或 Worker 文件。
- 不实现 Windows 绿色压缩包的自动替换；绿色版只提供打开 Release 页面手动更新。
- 不实现增量更新服务器，先使用 GitHub Releases 的官方元数据和差分能力。
- 不在本期引入自建更新服务或对象存储镜像。
- 不把更新逻辑放进 C# Worker；更新属于 Electron 应用生命周期能力。
- 不在没有证书的情况下伪造代码签名或绕过系统安全提示。

## 3. 推荐产品策略

### 3.1 发行渠道

首期只把“正式 NSIS 安装版”作为自动更新渠道：

| 构建类型 | 更新方式 | 说明 |
|---|---|---|
| Windows NSIS 安装版 | 软件内检查、下载、重启安装 | 本期主要目标 |
| Windows 绿色压缩包 | 软件内提示新版本，打开 Release 页面 | 不能安全地覆盖正在运行的目录 |
| Debug/Vite 开发环境 | 默认不检查；可提供开发配置用于手工测试 | 防止开发环境误触发生产更新 |
| 未来 macOS/Linux | 单独评估签名、zip/AppImage/deb 和平台元数据 | 不纳入本期验收 |

建议通过打包时的 `extraMetadata` 写入发行渠道标记，例如：

```json
{
  "wishfulClawDistribution": "installer"
}
```

绿色包可标记为 `green`。Main 进程读取标记后决定是否允许自动安装。

### 3.2 用户体验

- 启动检查静默执行：无更新不弹窗，网络短暂失败不打扰用户。
- 有更新时显示非阻塞通知或更新对话框，不强制打断当前会话。
- 用户点击“立即更新”后才下载。
- 下载过程中允许继续使用软件，但在安装前必须提示关闭/重启。
- 已下载但用户选择稍后的更新，在当前进程生命周期内保留“准备安装”状态。
- 应用重启后如果更新已经安装成功，下一次启动只显示当前版本，不重复提示旧版本。
- 绿色包只显示“打开下载页”，不显示“立即安装”。

## 4. 技术架构

```text
启动 / 设置页按钮
        |
        v
Renderer 更新状态机
  idle -> checking -> available -> downloading -> downloaded -> installing
    ^          |             |          |             |
    |          +-------------+----------+-------------+
    |                    update:error
    +--------------------------------------------------+
        |
        | MessagePack IPC
        v
Main updater IPC 边界
  update:check
  update:download
  update:status
  update:install
        |
        v
Main updater service
  electron-updater
  GitHub Releases provider
  下载缓存 / sha512 校验 / 安装重启
        |
        v
GitHub Release
  installer.exe
  latest.yml
  *.blockmap（如 electron-builder 生成）
  Release Notes
```

### 4.1 Main 进程职责

新增 `src/main/updater.ts`，负责：

- 延迟加载 `electron-updater`，避免开发启动阶段增加主进程初始化失败面。
- 配置 `autoDownload = false`。
- 配置 `autoInstallOnAppQuit = false`。
- 配置正式版不接受 prerelease。
- 启动时调用一次 `checkForUpdates()`。
- 暴露检查、下载、状态、安装四个请求方法。
- 对检查和下载请求做 Promise single-flight，避免并发重复下载。
- 将更新事件转换为现有 `safeSendMessagePackToWindow` 可发送的 payload。
- 通过 `BrowserWindow.setProgressBar()` 同步下载进度。
- 下载完成后记录版本，等待 Renderer 调用安装。
- 调用 `autoUpdater.quitAndInstall(false, true)` 前设置 `isQuiting = true`，避免被现有“关闭窗口隐藏到托盘”逻辑拦截。
- 将非瞬时错误写入现有日志系统，网络瞬断只做低噪声处理。

### 4.2 IPC 设计

在 `src/main/index.ts` 注册轻量 IPC handler，建议使用现有 `registerMessagePackHandler`：

| IPC | 请求 | 返回 |
|---|---|---|
| `update:check` | 无 | 当前版本、最新版本、是否可更新、发行渠道、是否支持自动安装、Release URL |
| `update:download` | 无 | `{ success: true }` 或错误信息 |
| `update:status` | 无 | 已下载版本、发行渠道、是否支持自动安装、Release URL |
| `update:install` | 无 | `{ success: true }` 或错误信息 |

Main → Renderer 事件：

| 事件 | Payload |
|---|---|
| `update:available` | `currentVersion`、`newVersion`、`releaseNotes`、发行渠道、是否支持自动安装、Release URL |
| `update:download-progress` | `percent` |
| `update:downloaded` | `version` |
| `update:error` | `error` |

所有 payload 必须使用具名 TypeScript 类型，不使用匿名对象作为跨 IPC 的长期契约。

### 4.3 Renderer 更新状态

建议新增独立 hook 或 store，不把所有状态继续堆在 `App.tsx`：

```text
UpdateState
- phase: idle | checking | available | downloading | downloaded | installing | error
- currentVersion: string
- availableVersion: string | null
- downloadedVersion: string | null
- progress: number | null
- releaseNotes: string
- error: string | null
- distribution: installer | green | compat
- supportsAutoInstall: boolean
- releaseUrl: string
```

推荐实现：

- `src/renderer/src/hooks/use-app-updater.ts`：注册 IPC 事件、触发操作、维护状态。
- `src/renderer/src/components/updater/UpdateDialog.tsx`：更新弹窗和动作按钮。
- `src/renderer/src/components/updater/UpdateReleaseNotes.tsx`：安全渲染 Release Notes。
- `src/renderer/src/lib/updater/types.ts`：共享 Renderer 更新类型和版本比较函数。

如果现有 `App.tsx` 已经有部分更新状态代码，应先抽取和复用，不重复建立第二套更新通道。

## 5. 详细实施阶段

### 阶段 1：依赖与发布配置

修改：

- `package.json`
  - 增加 `electron-updater`。
  - 增加 `publish` 或在 `electron-builder.yml` 中配置 GitHub provider。
- lockfile
  - 使用项目当前包管理工具更新锁文件。
- `electron-builder.yml`
  - 配置 GitHub owner/repo。
  - 确认 `electron-updater` 被打包进运行时依赖；如果 Vite external，则加入 files 白名单。
  - 固化 NSIS artifact 命名，确保与 `latest.yml` 内文件名一致。
  - 配置正式安装版发行渠道标记。
- 新增 `dev-app-update.yml`
  - 仅用于开发环境手工测试，不提交任何 Token 或私密配置。

验收：

- `electron-builder --win` 能生成 NSIS 安装包。
- 发布构建能生成与安装包同批次的 `latest.yml` 和 sha512 信息。
- Release 不是 Draft，且安装包名称与元数据完全一致。

### 阶段 2：Main updater service

新增/修改：

- `src/main/updater.ts`
- `src/main/index.ts`
- `src/main/lib/distribution.ts`（如需要发行渠道判定）
- `src/renderer/src/lib/ipc/channels.ts`
- `src/renderer/src/lib/ipc/messagepack-channel-routing.ts`

实现要点：

1. Main 进程启动完成、窗口创建并完成必要代理配置后启动 updater。
2. updater 初始化只执行一次。
3. 启动检查失败不阻塞应用启动。
4. 手动检查期间重复点击返回同一 Promise 或明确的“检查中”状态。
5. 下载必须先经过一次有效检查；未检查时下载返回可理解错误。
6. 下载事件只在当前窗口存在时发送，窗口销毁时安全忽略。
7. 安装调用前设置退出标志，兼容托盘关闭拦截逻辑。
8. 只允许安装比当前版本更新的版本，避免降级和循环更新。
9. 记录关键事件：检查开始、发现版本、开始下载、进度、下载完成、安装请求、错误。

### 阶段 3：Renderer 更新 UI

新增/修改：

- `src/renderer/src/hooks/use-app-updater.ts`
- `src/renderer/src/components/updater/UpdateDialog.tsx`
- `src/renderer/src/components/updater/UpdateReleaseNotes.tsx`
- `src/renderer/src/components/settings/SettingsPage.tsx`
- `src/renderer/src/components/settings/GeneralPanel.tsx` 或专门的 About/Update 区域
- `src/renderer/src/locales/zh/settings.json`
- `src/renderer/src/locales/en/settings.json`
- 其他已支持语言的 settings 翻译文件

UI 最小闭环：

1. 设置页显示当前版本。
2. 提供“检查更新”按钮。
3. 检查中显示 loading，按钮防重复点击。
4. 无更新显示当前已是最新版本。
5. 有更新显示新版本和 Release Notes。
6. 安装版显示“立即下载”；绿色版显示“打开下载页”。
7. 下载显示百分比。
8. 下载完成显示“立即重启安装”和“稍后”。
9. 安装失败显示错误，并恢复可操作状态。
10. 网络失败不丢失已有更新信息，允许再次检查。

### 阶段 4：与现有生命周期和数据保护对接

重点检查：

- `src/main/index.ts` 当前的 close/minimize-to-tray 行为。
- `isQuiting` 的设置位置，确保 `quitAndInstall` 不被隐藏窗口逻辑拦截。
- Worker 停止和 IPC 清理顺序，确认自动重启不会留下锁文件或孤儿 Worker。
- `src/main/lib/logger.ts` 的日志格式和 updater 错误等级。
- `src/main/lib/settings-store.ts`，为 `autoUpdateEnabled` 提供持久化设置。
- 现有系统代理配置是否能被 `electron-updater` 使用；必要时为 updater 的请求配置代理或明确记录限制。

建议增加设置项：

- `autoUpdateEnabled: boolean`，默认 `true`。
- 关闭后仍允许用户通过设置页手动检查，但不自动下载。
- “自动检查更新”与“自动下载安装”不要混为一个开关；首期可只提供“启动时检查”开关，下载始终用户确认。

### 阶段 5：发布流水线和文档

修改：

- `scripts/` 下新增或扩展发布校验脚本。
- `docs/build-guide.md` 增加更新元数据说明。
- `docs/smoke-test-checklist.md` 增加安装版升级测试。
- `AGENTS.md` 中的发布流程补充元数据和更新验收要求。
- GitHub Actions 或现有发布脚本增加 Release 资产完整性检查。

发布检查必须验证：

- 版本号来自 `package.json`，且没有滞留旧版本。
- NSIS 安装包和 `latest.yml` 来自同一次构建。
- `latest.yml` 中的 URL/文件名与实际上传资产一致。
- sha512 校验值与实际文件一致。
- Release 已发布，不是 Draft。
- 安装包上传后可被 Electron updater 访问。
- 更新后的用户数据目录仍保留。

## 6. 文件级变更清单

### 新建

- `src/main/updater.ts`
- `src/main/lib/distribution.ts`（如果发行渠道判定独立出来）
- `src/renderer/src/hooks/use-app-updater.ts`
- `src/renderer/src/components/updater/UpdateDialog.tsx`
- `src/renderer/src/components/updater/UpdateReleaseNotes.tsx`
- `src/renderer/src/lib/updater/types.ts`
- `dev-app-update.yml`
- `docs/in-app-update-plan.md`（本文档）

### 修改

- `package.json`
- lockfile
- `electron-builder.yml`
- `src/main/index.ts`
- `src/renderer/src/App.tsx`（仅保留挂载和全局通知，避免重复状态）
- `src/renderer/src/lib/ipc/channels.ts`
- `src/renderer/src/lib/ipc/messagepack-channel-routing.ts`
- `src/renderer/src/components/settings/SettingsPage.tsx`
- `src/renderer/src/components/settings/GeneralPanel.tsx` 或 About 区域
- `src/renderer/src/locales/zh/settings.json`
- `src/renderer/src/locales/en/settings.json`
- `docs/build-guide.md`
- `docs/smoke-test-checklist.md`
- `AGENTS.md`

### 不应修改

- C# Worker 的 Agent Loop、Provider、Memory、Persona 业务代码。
- 用户数据库 schema，除非后续确认需要持久化更新历史。
- 用户的 `~/.wishful-claw/` 配置、日志和数据库数据。

## 7. 版本与发布约束

### 7.1 版本比较

- 使用 SemVer 规则比较版本，不用字符串比较。
- 统一去掉可选的 `v` 前缀。
- 正式渠道默认不接受 prerelease。
- 不允许当前版本等于或高于候选版本时弹出更新通知。
- 版本号必须与 `app.getVersion()` 和 `package.json` 一致。

### 7.2 GitHub Release 资产

Windows NSIS 自动更新至少需要同一版本发布中的：

- `WishfulClaw-{version}-setup.exe`
- `latest.yml`
- 如 electron-builder 生成，则同时保留对应 `.blockmap`

不能手工拼接不同版本的安装包和 `latest.yml`。否则会出现下载地址错误或 sha512 校验失败。

### 7.3 签名策略

首期先实现功能链路，但发布策略应预留签名：

- Windows 后续接入 Authenticode 签名，减少 SmartScreen 和升级信任问题。
- macOS 后续必须接入 Developer ID 签名、Notarization，并同时产出 zip，否则不应宣称 macOS 自动更新可用。
- 未签名构建或绿色包明确显示手动下载提示。

## 8. 测试计划

### 8.1 单元/静态检查

- 三套 TypeScript 检查：
  - `npx tsc --noEmit -p tsconfig.web.json`
  - `npx tsc --noEmit -p tsconfig.node.json`
  - `npx tsc --noEmit -p tsconfig.json`
- `npm run build`。
- `electron-builder` 配置校验。
- 版本比较函数测试：相等、普通升级、跨主版本、prerelease、`v` 前缀。
- 更新状态机测试：重复事件、重复下载、下载失败后重试、安装失败恢复。

### 8.2 Windows 安装版冒烟测试

| 场景 | 预期 |
|---|---|
| 当前版本已是最新 | 后台无打扰，手动检查显示最新 |
| 有新版本 | 弹出更新提示，显示版本和 Release Notes |
| 用户取消下载 | 保持旧版本，可再次操作 |
| 下载中 | 显示准确进度，不重复发起下载 |
| 下载完成 | 显示立即安装/稍后 |
| 立即安装 | 主窗口退出，安装器运行，应用自动重启 |
| 点击稍后 | 应用继续使用，不强制重启 |
| 网络超时 | 显示可理解错误，可再次检查 |
| `latest.yml` 缺失 | 明确提示发布元数据缺失 |
| sha512 不匹配 | 拒绝安装并显示失败，不破坏当前版本 |
| 应用有未完成 Agent/Worker | 安装前正常停止 Worker，重启后数据完整 |
| 托盘模式 | 更新安装不会被 close 事件拦截 |
| 绿色包 | 打开 Release 页面，不调用自动安装 |
| 设置关闭自动检查 | 不执行启动检查，但手动检查仍可用（如果产品决策保留） |

### 8.3 发布后验证

- 从旧版本安装包启动。
- 发布新版本到非 Draft GitHub Release。
- 旧版本检查到新版本。
- 在下载完成后核对安装包版本。
- 重启后确认 `package.json`/`app.getVersion()` 为新版本。
- 确认 `~/.wishful-claw/` 下配置、数据库、记忆、日志和工作区关联数据仍存在。
- 查看 Renderer、Main、Worker 日志中无持续性错误。

## 9. 风险与处理

### 风险 1：GitHub 在部分网络环境不可达

首期仍使用 GitHub Releases，原因是当前发布体系已经以 GitHub 为中心，接入成本最低。需要：

- 所有网络错误可重试。
- 支持系统代理或项目已有代理设置。
- 后续可增加 Generic Provider 镜像，并保留 GitHub fallback。

### 风险 2：元数据和安装包不同步

这是最容易导致“检查到更新但下载失败”的问题。必须禁止手动分别上传文件；发布脚本应从同一次构建目录读取并校验 `latest.yml`、安装包和 sha512。

### 风险 3：Windows 未签名导致安全拦截

签名不是本期软件内更新逻辑的前置条件，但会显著影响真实用户的安装体验。应将证书接入作为后续发布基础设施任务，不在代码中绕过系统校验。

### 风险 4：托盘关闭逻辑拦截安装

当前主进程关闭窗口时默认隐藏到托盘。安装前必须设置退出标志，并覆盖测试“安装调用 → Worker 停止 → 应用退出 → 安装器启动 → 应用重启”整条链路。

### 风险 5：Renderer 重复注册事件

更新事件监听必须集中在单个 hook 或 App 根级 effect 中，并且 effect cleanup 必须注销所有监听器。开发态 HMR 也要避免重复订阅。

## 10. 建议实施顺序

1. 先接入依赖、发布配置和本地开发更新配置。
2. 再实现 Main updater 和四个 IPC。
3. 用一个测试 Release 验证 Windows 安装版能发现并下载更新。
4. 再实现 Renderer 更新对话框和设置页入口。
5. 接入 Worker/托盘退出生命周期。
6. 补齐错误处理、日志、设置项和多语言。
7. 最后补发布脚本、冒烟测试和文档。

每个阶段都应保持可回滚；在 Windows 安装升级链路完成前，不提交正式版本发布或 tag。

## 11. 完成判定

只有以下条件全部满足，才算软件内更新功能完成：

- 正式 Windows NSIS 安装版可以检查到新版本。
- 用户可以在软件内确认下载并看到进度。
- 下载完成后可以在软件内确认安装和重启。
- 安装失败不会破坏当前版本或用户数据。
- 绿色版/兼容版不会误调用自动安装。
- GitHub Release 包含正确且同批次的安装包、`latest.yml` 和校验信息。
- 三套 TypeScript 检查、构建和升级冒烟测试通过。
- 更新入口可以从设置页进入，流程不是只有后台 IPC 而没有用户闭环。
- 日志中能区分检查失败、下载失败、校验失败和安装失败。

## 12. 参考实现

本计划参考了 Electron 生态中较常见的分层做法（`electron-builder` 出包 + `electron-updater` 校验下载），
以及上游同类桌面应用对更新状态机的处理方式。具体文件均已不存于本仓，无需索引。

> 本文档只输出实施计划，不包含本功能代码改动。后续开始实施前，应先确认发布仓库、是否接入 Windows 签名、以及“自动检查”设置项的产品命名。

---

# 13. 【追加需求｜需求 #14】Rust 壳补小时级后台巡检（已实施）

> **登记日期**：2026-12-10
> **需求编号**：#14（与 [upstream-sync.md](upstream-sync.md) 待办表、[upstream-sync-inventory.md](upstream-sync-inventory.md) 本仓独有清单同一编号）
> **归属**：**本仓独有**。上游不发布、不检查更新，巡检对它是纯负担 —— 所以**不能指望同步获得**，必须在本仓永久保留。
> **状态**：**已实施**，并入 `2.1.2` 发布（代码已进包，真机验收待发包后做）

## 13.1 为什么登记这条

本文 §3.2 写着「启动检查静默执行」、§4.1 写着「启动时调用一次 `checkForUpdates()`」—— 那是 Electron 时代。
2.0 换成 Rust 壳时，`src/tauri/src/updater/` 只搬了 `update:check` / `download` / `install` 三个手动入口，**没搬定时器**。

核实结果（2026-12-10，逐处查过）：

| 查的地方 | 结果 |
|---|---|
| `src/tauri/src/updater/` 整个目录 | **零定时器**（`spawn` / `sleep` / interval 全部为零） |
| `updater/check.rs` L157 | 注释自己写着「本仓没有小时级巡检 —— 那是 Electron 版 `updater-state.ts` 的职责，见 T-190 §5」（该注释已删） |
| `use-app-updater.ts` 挂载时 | 只调 `refreshStatus()`，读**本地状态快照**，不发网络请求 |
| 设置页「启动时自动检查更新」开关 | 读写 `settings.autoUpdateEnabled`，但**全仓没有一处读它**（只有 `SettingsPage.tsx` L503 那三行写） |
| 那个开关下面的文案 | 写「只在启动时检查」—— **当时是假的**，已改为实话 |

**「6 小时巡检」是 1.x 的东西**：`docs/progress/v2-iter-34.md` L39（`31b53119`，S-111，1h → 6h）。换壳时没跟过来。

## 13.2 为什么现在必须做

2.1.1 已发布，那份包里的 `handleCheckForUpdates` 只有两个分支：

```js
if (!result.success)        toast.error(...)
else if (!result.available) toast.success('当前已是最新版本。')
// available === true 时，什么都不做，函数就这么结束了
```

后果：**装 2.1.1 的用户点「检查更新」永远没反应**。

- 现在远端清单也是 2.1.1 → `available=false` → 弹「已是最新」。
- 2.1.2 发出去后 → `available=true` → 落进那个**空分支** → 按钮转一圈，什么也不发生。

**发新版救不了他们** —— bug 在他们手里那份代码里。需求 #13 只在 2.1.2 及以后的包里修好了按钮，对存量用户无效。

唯一能穿透存量包的路径是「**不用点按钮就自己发现**」，也就是这条巡检。所以 #13 和 #14 不是两件事，是一条链的两半：#13 修「点了不该沉默」，#14 修「没点也该知道」。

## 13.3 实施要点（已完成）

- [x] **壳侧挂后台任务**：新建 `src/tauri/src/updater/patrol.rs`，周期 6h，启动后首轮延迟 3 分钟；在 `boot_services.rs` 挂载。
- [x] **巡检命中时带 `silent: true`** —— `update:available` 多了一个 `silent` 字段，渲染层 `use-app-updater.ts` L79 本来就在读它。
- [x] **发现更新后只跳过本轮，不终止循环**。写成 `return` 会让用户点了「稍后」之后再也收不到通知。
- [x] **接上 `settings.autoUpdateEnabled`**：每轮开跑前重读一次，关掉就不巡检；设置页那行假文案已改成实话。
- [x] **结果落入 `UpdaterState`**（`announce()` 统一写状态，两条路都走它）。

**实现上的两个选择**（写下来是因为它们不显然）：

1. **`announce()` 加了 `silent` 参数，而不是新写一份广播**。两条路差别只有事件 payload 里的一个布尔值，状态写入完全一致；拆成两份就会迟早出现「巡检写了状态但主动检查没写」。
2. **`check()` 与 `patrol()` 共用 `run()`**。同样理由：拉清单、比版本、拉更新说明的代码只该有一份。

**首轮延迟取 3 分钟，不是 0、也不是小时级**：0 会和启动抢资源；小时级等于「今天开了机也看不到效果」，而巡检存在的意义正是让存量用户不必点按钮就知道有新版本。

**测试**：`patrol.rs` 内 6 条单测，覆盖「设置缺失按默认开」「显式 `false` 才关」「类型不对不永久关掉」「UA 可识别」。跑在 `npm run ci:checks` 的 `test:rust` 里。

## 13.4 一个必须避开的坑（已避开）

`updater/check.rs` 的 `announce()` 之前**明确不带 `silent`**，注释写着「主动检查（非后台巡检）要立刻点亮界面」。

巡检**没有另起一条广播**，而是给 `announce()` 加了 `silent` 参数，巡检传 `true`。那句「本仓没有小时级巡检」的注释也已删除 —— 它现在就是假话。

## 13.5 验收标准

- 装一个**低于线上版本**的包，开机后**不点任何按钮**，首轮 3 分钟 / 之后每 6 小时，顶栏出现更新图标。
- **不弹窗、不抢焦点** —— 用户正在打字时不能被夺走光标。
- 点顶栏图标才打开更新窗口，且版本号是最新的（不能显示旧快照）。
- 关掉 `autoUpdateEnabled` 后，下一轮不再巡检；重新打开不需重启应用。
- 无更新时不产生任何可见提示，也不反复空转。
- 发现新版后本轮结束、**下一个周期照常继续**（日志写「已静默通告，本轮到此为止」）；用户点「稍后」不会让巡检永久停摆。

> **真机验收状态**：待 `2.1.2` 发包后，用 `2.1.1` 的存量安装验。代码路径已通、单测已锁，但「开机三分钟顶栏亮起来」这一步必须在真机上看到才算数。

## 13.6 与同步的关系

这条属于**本仓独有代码**，已登记在 [upstream-sync-inventory.md](upstream-sync-inventory.md) 的「本仓独有」清单里。

同步上游时，上游改 `check.rs` / `mod.rs` 很可能把它覆盖掉 —— **每次同步后必须核这处**。

---

# 14. 【追加需求｜需求 #15】应用内更新下载进度不刷新 / 后台下载被重置（已实施）

> **登记日期**：2026-12-22
> **需求编号**：#15（与 [upstream-sync.md](upstream-sync.md) 待办表、[upstream-sync-inventory.md](upstream-sync-inventory.md) 本仓独有清单同一编号）
> **归属**：**本仓独有**。上游不发布、不检查更新，这条更新链只有本仓需要维护。
> **状态**：**已实施**，代码与回归已落地，待下个版本发包后真机验收

## 14.1 现象

1. 点击更新弹窗里的「开始下载」后，下载进度（百分比、速度、已传输字节）不刷新。
2. 点击「后台下载」关闭弹窗，过一会儿重新打开更新窗口，界面又回到「开始下载」，看起来像重新开始下载。

## 14.2 根因

### 问题 1：事件名对不上，渲染层根本没收到更新事件

- 壳侧 `updater/check.rs` 的 `emit()` 用 `app.emit("update:*", json)` 发裸 JSON。
- 但 `update:available` / `update:download-progress` / `update:downloaded` / `update:error` 同时出现在三份 MessagePack 事件名单里（渲染层 `messagepack-channel-routing.ts` / `src/tauri/src/events.rs` / `src/tauri/shim/api-shim.js`）。
- Tauri shim 的 `window.api.on` 会按名单把订阅名翻成 `update:*:msgpack`，而壳侧发的是裸名 ⇒ 订阅永远收不到事件。
- `update:check` 的返回值只能让界面进到 `available`，所以能发现新版；但下载进度、下载完成、失败事件全部静默丢失。

### 问题 2：重查 / 巡检会覆盖下载中的状态

- 从托盘或顶栏图标打开更新窗口时，`showUpdateDetails()` 会先 `refreshStatus()` 再调用 `recheckLatest()`。
- 壳侧 `announce()` 不区分当前相位，无条件写 `inner.phase = "available"`；渲染层 `checkForUpdates()` 与 `update:available` 监听也把相位直接改成 `available`。
- 后台下载中打开窗口，状态就被拉回 `available`，按钮变回「开始下载」；而壳侧 `downloading` 标志还是真的，点下去只会复用同一个 operationId，界面进度又被清空 —— 看起来就是「重新开始下载」。
- 同类问题：已下载好同一版本时，巡检广播也会把 `downloaded` 擦回 `available`。

## 14.3 实施要点（已完成）

- [x] 将四条 `update:*` 事件从三份 MessagePack 名单移除，统一走裸名 + 裸 JSON；`updater/check.rs` 的 `emit()` 改走 `events::emit_to_renderer()`，与 shim 的订阅名一致。
- [x] 壳侧 `Inner` 增加 `is_busy()` / `apply_available()`：下载或安装中、或已下载同一版本时，`announce()` 只返回 `available` 结果，不改相位、不清进度、不广播 `update:available`。
- [x] 壳侧无更新路径与检查失败路径也加保护：下载 / 安装进行中不清 `available_version`、不写 `phase = "error"`、不广播错误事件。
- [x] 渲染层抽 `components/updater/update-state.ts`：`applyUpdateAvailable()` / `applyUpdateCheckResult()` 在 `downloading` / `installing` 时保持原状态，已下好同一版本时保持 `downloaded`；`use-app-updater.ts` 的预置 `checking` 与失败分支同样跳过进行中状态。
- [x] 门禁 `scripts/check-event-direction.mjs` 增加断言：四条更新事件不允许回到 MessagePack 名单。
- [x] 回归：Rust 侧单测 4 条（下载中 / 安装中 / 已下载同版本 / 旧包被新版本替换）；TS 侧 `tests/updater-download-state` 覆盖事件名单与状态合并。

## 14.4 验收标准

- 点击「开始下载」后，进度条、百分比、速度、已用时间持续刷新直到 100%。
- 下载过程中点「后台下载」关闭弹窗，下载继续；再次打开更新窗口仍显示下载进度，不出现「开始下载」。
- 下载完成后弹窗显示「立即重启安装」，巡检或重查不会把它擦回「开始下载」。
- 下载 / 安装进行中，自动巡检或手动重查不会把界面切到错误或丢失进度。

# 15. 【追加需求｜需求 #17】同族数据目录被继承时抢库（已实施）

> **登记日期**：2026-12-23
> **需求编号**：#17（与 [upstream-sync.md](upstream-sync.md) 待办表、[upstream-sync-inventory.md](upstream-sync-inventory.md) 本仓独有清单同一编号）
> **归属**：**本仓独有**。上游没有「同族另一个产品线」要防。
> **状态**：**已实施**（`385caa45`）

## 15.1 现象

装好 WishfulClaw 2.14.0 后启动，弹窗报错：

> 数据目录 `C:\Users\…\.wishful-work` 已被另一个壳实例占用。

日志也写进了 `.wishful-work/logs`。

## 15.2 根因

- 两个同族产品共用 `WISHFULCLAW_DATA_DIR` 这个环境变量名。
- 进程链的根在 work 里时（work 的终端 / 由它派生的进程启动 claw），打包版会继承 `WISHFULCLAW_DATA_DIR=~\.wishful-work`。
- `startup.rs` 的 prod 分支只把 `~\.wishful-claw` 当「正式库」拦，`~\.wishful-work` 落到「显式指定到别处是有意行为」被原样尊重 —— 于是 claw 去抢 work 的单实例锁与 `index.db`。
- 实测：`User` / `Machine` 级该变量均为空，是进程继承，不是用户配置错了。

## 15.3 实施要点（已完成）

- [x] `src/tauri/src/data_dir.rs`：新增 `SIBLING_DATA_DIR_NAMES = [".wishful-work", ".wishful-work-dev"]`、`pub fn is_sibling_library(dir)`；prod 解析到同族目录时改写回 `~\.wishful-claw`，dev 解析到同族目录直接拒绝启动（退出码 2）；`WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1` 逃生舱保留；补 `#[cfg(test)] mod tests`（`sibling_library_is_recognised`）。
- [x] `src/tauri/src/startup.rs`：prod 继承分支排除同族目录。
- [x] 回归：`npm run check:rust` 通过、`npm run test:rust` 697 通过、`npm run ci:checks` 158/158。

## 15.4 验收标准

- 在 work 的终端里启动打包版 claw，数据目录仍是 `~\.wishful-claw`，不再抢 `.wishful-work`。
- dev 实例若被指到同族目录，拒绝启动并给出可读提示。
- `WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1` 仍能强制放行。

# 16. 【追加需求｜需求 #18】装完新版旧 1.x 仍留在机器上（已实施，待真机复验）

> **登记日期**：2026-12-23
> **需求编号**：#18（与 [upstream-sync.md](upstream-sync.md) 待办表、[upstream-sync-inventory.md](upstream-sync-inventory.md) 本仓独有清单同一编号）
> **归属**：**本仓独有**。旧版 Electron 1.x 的自动清理只有本仓需要。
> **状态**：**已实施**，待真机复验

## 16.1 现象

用户在本机装上 2.14.0 运行后，`C:\Program Files\WishfulClaw\` 里的 1.0.6 旧版仍在（旧 exe、卸载器、`resources\app.asar` 都在），`~/.wishful-claw/migrated-from-1x.json` 记录 `outcome: {"result":"none"}` —— 说明迁移清理逻辑根本没认出它。

## 16.2 根因

`src/tauri/src/migrate_1x.rs` 的探测面全部没覆盖 1.0.6 的实际形态（从本机注册表与安装目录抄下来的真实数据）：

- 注册表键是 **GUID**：`HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall\cfc79f30-8748-54f5-ad78-ed9ba15bc986`，而 `LEGACY_UNINSTALL_KEYS` 只试了 `wx-wishful-claw` / `com.wishfulclaw.app` / `Wishful Claw`；
- 该键的 `InstallLocation` **为空**，原逻辑只读 `InstallLocation`；
- 安装目录名是 **`WishfulClaw`**（无空格），`LEGACY_DIR_NAMES` 只有 `Wishful Claw`；
- 卸载器文件名是 **`Uninstall WishfulClaw.exe`**，`UNINSTALLER_NAMES` 里没有；
- 机级安装的静默卸载命令是 `"C:\Program Files\WishfulClaw\Uninstall WishfulClaw.exe" /allusers /S`（`QuietUninstallString`），原逻辑硬编码只有 `/S`，缺 `/allusers` 时旧卸载器按用户级处理，删不掉 Program Files 与 HKLM 项。

另一个风险：新版 Tauri 安装目录也叫 `%LOCALAPPDATA%\WishfulClaw`。如果只把目录名加入候选，会把 2.x 自己的 `uninstall.exe` 当成旧版自删。所以目录必须带 1.x 标记才算数。

## 16.3 实施要点（已完成）

- [x] 注册表改为扫三处 Uninstall 根键（HKLM、HKLM\WOW6432Node、HKCU），用 `parse_reg_blocks` 解析 `reg query /s` 输出，按 `DisplayName` 同时含 `wishful` 与 `claw` 筛选（自然排除同族 `WishfulWork`）。
- [x] 优先用 `QuietUninstallString` 拆出的 exe + 参数（保留 `/allusers`，缺 `/S` 时补上）；没有则用 `UninstallString`。绝不追加删数据开关。
- [x] 安装目录：`InstallLocation` 为空时从卸载器 exe 的父目录推导。
- [x] 新增 `is_legacy_1x_dir()`：目录里必须有 `resources\app.asar` 或 `WishfulClaw.exe` 才认作 1.x；2.x 的 `wishful-claw.exe` 不命中，`self_runs_from` 防线也保留。
- [x] `LEGACY_DIR_NAMES` 补 `WishfulClaw` / `wishful-claw`，`UNINSTALLER_NAMES` 补 `Uninstall WishfulClaw.exe` / `Uninstall wishful-claw.exe`。
- [x] 回归：`migrate_1x::tests` 新增 GUID 键解析、DisplayName 过滤（排除 WishfulWork）、带引号命令行拆分、1.x 标记拒绝 2.x 形状、无 `InstallLocation` 从卸载器推导目录等；`npm run test:rust` 701 通过。
- [x] **真机实测（2026-12-23，本机 1.0.6）**：手动执行 `"C:\Program Files\WishfulClaw\Uninstall WishfulClaw.exe" /allusers /S`，退出码 0（~20s），目录文件清空、HKLM 注册表项消失，`~\.wishful-claw` 数据目录完好 —— 证明 `/allusers /S` 这条路可用且不碰数据。

## 16.4 验收标准

- 装有 1.0.6 的机器装好新版启动后，`C:\Program Files\WishfulClaw` 被静默卸载干净，注册表项消失，`~\.wishful-claw` 数据目录不被触碰。
- 2.14.x 自己的安装不会被误判成旧版自卸。
- 未来另起版本升级时，`migrated-from-1x.json` 的失败态按老规矩再试。

# 17. 【追加需求｜需求 #19】启动时闪多个黑框（已实施，待真机复验）

> **登记日期**：2026-12-23
> **需求编号**：#19（与 [upstream-sync.md](upstream-sync.md) 待办表、[upstream-sync-inventory.md](upstream-sync-inventory.md) 本仓独有清单同一编号）
> **归属**：**本仓独有**（1.x 迁移清理是本仓独有的启动步骤）。
> **状态**：**已实施**，待真机复验

## 17.1 现象

启动新版时连闪几个黑框（命令提示符窗口）。

## 17.2 根因

`src/tauri/src/migrate_1x.rs` 在后台线程里 spawn 了多个控制台程序：

- `reg query`（注册表探测）
- `tasklist`（旧版是否仍在运行）
- `wmic`（旧版进程路径）
- 旧卸载器（`AsInvoker` 的 NSIS 卸载器，`/S` 静默时也会起控制台子进程）

它们全部直接 `Command::new(...)`，没带 `CREATE_NO_WINDOW`，于是 GUI 壳（无控制台）每 spawn 一个就弹一个窗口。仓内已有统一出口 `src/tauri/src/proc.rs`（T-284），但 `migrate_1x.rs` 漏了。

## 17.3 实施要点（已完成）

- [x] `migrate_1x.rs` 里所有子进程统一经 `proc::hide_console(&mut cmd)` 启动。
- [x] `legacy_running` 的进程名改为从旧目录实际 exe 取名（1.x 是 `WishfulClaw.exe`，2.x 是 `wishful-claw.exe`，此前写死 `wishful-claw.exe` 对旧版根本不生效）。
- [x] 回归：`npm run check:rust` 通过、`npm run test:rust` 701 通过。

## 17.4 验收标准

- 装过 1.x 的机器启动 2.14.x：无任何黑框弹出。
- 没装过 1.x 的机器启动：同样不闪框。

