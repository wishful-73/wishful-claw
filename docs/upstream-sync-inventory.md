# 上游同步差异清单

> 这份清单回答一个问题：**同步时哪些东西要保住、哪些要删掉、哪些必须人工核。**
>
> 数据来源：`git ls-tree` 的 blob hash 比对，不读工作区、不受未跟踪文件干扰。

## 先说清楚：机制变了

这份清单最初写于同步还靠「脚本铺文件 + 重放补丁」的年代。**那套机制已经废弃**，
现在同步就是一次 `git merge`（见 [upstream-sync.md](upstream-sync.md)）。

因此下面的归属分类仍然有参考价值 —— 它告诉你**哪些路径属于本仓、不能被上游覆盖** ——
但「下次同步的动作」那一列变了：

| 类别 | 旧动作 | 现在的动作 |
|---|---|---|
| 本仓独有 | 脚本 `KEEP_PREFIXES` 保护 | `.gitattributes` 的 `merge=ours` + 合并后还原 |
| 本仓下架 | 补丁重放删除 | 下架清单 `0001-public-fork-baseline.delete.txt` |
| 纯品牌差异 | 补丁重放改写 | 归一规则 `0001-identity-normalize.json` |
| 本仓改动 | 补丁重放 | **不再需要补丁** —— git 三方合并自然保留 |
| 真改动冲突 | 人工逐个核 | 只有两边动同一块时才冲突，git 会指出来 |

**最大的简化**：以前那 267 个「本仓改动」要逐个维护在补丁里，现在 git 自己记得 ——
因为 `sync` 分支带着上游历史，git 知道每个文件的每一行是谁改的。

## 总账（2026-12-02 的实测，数字仅供参考）

| 类别 | 数量 | 判据 |
|---|---|---|
| 完全一致 | 1912 | blob 一致 |
| 本仓独有 | 235 | 上游没有这个路径 |
| 本仓下架 | 1487 | 上游有、本仓刻意不搬或合规删除 |
| 纯品牌差异 | 203 | 归一化后逐字相同 |
| 本仓改动 | 约 51 | 两边都改过，需保住本仓口径 |

数字会随上游演进变化，**判据不变**。

## A. 本仓独有 —— 不许覆盖、不许删

已全部被 `.gitattributes` 的 `merge=ours` 与脚本的还原步骤覆盖。

| 目录 / 文件 | 是什么 | 保护方式 |
|---|---|---|
| `site/website/` | 官网前端 | `merge=ours` + `site/` 不参与同步 |
| `site/feedback/` | 反馈服务（后端 + 部署脚本） | 同上 |
| `docs/**`（136 个） | 本仓自己的文档体系 | `merge=ours` + 合并后整体还原 |
| `experiments/avalonia-shell/` | 桌面壳实验（不参与构建） | 不参与同步 |
| `scripts/`（同步工具、合规闸门、块表/清单生成器、发版脚本） | 本仓工具链 | `OWN_FILES` + `.gitignore` 白名单 |
| `src/tauri/src/updater/`（`manifest.rs` / `diff.rs` / `blockmap.rs`） | **自写更新链**：清单解析、差分、块表 | `merge=ours` 之外仍需逐次核（上游也在改这一带） |
| 设置页「检查更新」入口 + 弹窗自弹链路（`SettingsPage.tsx` 的 `handleCheckForUpdates`、`components/settings/check-update-outcome.ts`、`App.tsx` 的 `updatePhase` 效应、`use-app-updater.ts` 的 `silentAnnounce`） | **本仓独有**：上游不检查更新，这条链只为本仓服务。已于需求 #13 打通（`dbaede59`），回归在 `tests/settings-check-update/` | `merge=ours` 之外必须逐次核 —— 上游没有这条需求，改动不会冲突，但**归一规则会把它当成普通功能代码** |
| 小时级后台巡检（需求 #14，已实施）：`src/tauri/src/updater/patrol.rs` + `announce()` 的 `silent` 参数 + `boot_services.rs` 的挂载 | **本仓独有**：上游不发布、不检查更新，巡检对它是纯负担。**实施前 Rust 壳一个定时器都没有**（1.x Electron 的 6h 巡检没跟过来） | **同步时最容易被覆盖的一处** —— 上游改 `check.rs` / `mod.rs` / `boot_services.rs` 都会碰到它，每次同步后必核 |
| 更新事件裸 JSON 通道 + 下载中状态保护（需求 #15，已实施）：`events.rs` / `messagepack-channel-routing.ts` / `api-shim.js` 中不含 `update:*`；`updater/state.rs` 的 `is_busy()` / `apply_available()`；`components/updater/update-state.ts` | **本仓独有**：上游不发布、不检查更新，更新事件只为本仓服务。四条 `update:*` 事件一旦被上游同步回 MessagePack 名单，壳侧裸 JSON 就再也收不到；下载中重查回退 `available` 会表现为下载进度被重置 | 同步后必核：三份名单不含 `update:*`；`use-app-updater.ts` 仍使用 `update-state.ts` 的守卫；`check-event-direction.mjs` 的名单断言仍存在 |
| dsh 平台包代际修复（需求 #16，已实施）：`dsh-semver.ts` 支持 `||`、`dsh-vendor-tree.ts` 的 `HOST_REQUIRED_VENDOR_PACKAGES` / `inspectVendorTree()`、`dsh-platform.ts` 的 `PINNED_DSH_VERSION = '0.2.1-rc.5'` / `chooseDshInstallSpec()` | **本仓先修、上游未修**：新装市场 1.88.8 会因 peer 范围被 npm 挑到 `0.2.3-alpha.1`（import 缺 `EntryValidationError`）或 `0.3.0-rc.4`，宿主验证过的只有 `0.2.1-rc.5` | 同步后必核这三个文件仍在；上游未修则不要被旧逻辑覆盖（最好回补上游），回归 `test:dsh-platform` / `test:dsh-semver` |
| `patches/` | 归一规则、下架清单（仅两张表，`.patch` 机制已废） | 不入库，本机持有 |
| 同族数据目录守卫（需求 #17，已实施）：`data_dir.rs` 的 `SIBLING_DATA_DIR_NAMES` / `is_sibling_library()` + `startup.rs` prod 继承分支 | **本仓独有**：上游没有「同族另一个产品线」要防。继承来的 `WISHFULCLAW_DATA_DIR=~\.wishful-work` 若不拦，打包版会去抢 work 的 `index.db` / `shell.lock` | 同步后必核两处仍在：prod 继承到 `~\.wishful-work` 必须改写到 `~\.wishful-claw` |
| 旧 1.x 清理探测面（需求 #18，已实施）：`src/tauri/src/migrate_1x.rs` 的 `parse_reg_blocks` / `is_legacy_1x_dir` / `QuietUninstallString` 参数 | **本仓独有**：旧版 Electron 1.x 只在本仓发过，上游不需要迁移。1.0.6 的真实形态是 GUID 注册表键、InstallLocation 为空、目录 `WishfulClaw`、卸载器 `Uninstall WishfulClaw.exe`、静默命令 `/allusers /S` | 同步时上游若改了 `migrate_1x.rs`，注意不要退回去猜固定键名 / 只传 `/S`；目录必须经 `is_legacy_1x_dir` 过滤（否则会误删 2.x 自己的 `%LOCALAPPDATA%\WishfulClaw`） |
| 迁移子进程不弹黑框（需求 #19，已实施）：`migrate_1x.rs` 所有 `Command::new` 经 `proc::hide_console` | **本仓独有**：同 #18。GUI 壳 spawn 控制台程序不带 `CREATE_NO_WINDOW` 就弹黑框 | 同步后必核 `migrate_1x.rs` 内仍有 `proc::hide_console`（`reg` / `tasklist` / `wmic` / 卸载器） |
| `release-notes/` | 各版本发布说明 | `merge=ours` |
| `site/website/public/screenshots/` | 官网截图 13 张 | `merge=ours`；**且需人工审画面**（见下） |

> ⚠️ **官网截图必须逐张审画面，不能只审文件名。** 2026-12-09 审计发现 13 张里有 5 张泄露内部信息：
>
> | 文件 | 泄露内容 |
> |---|---|
> | `hero-main.png` | 左侧项目列表写着上游仓名；正文带 `v3-iter-9`、`S-352` 等内部迭代号 |
> | `run1.png` | 标题「Wishful Claw (开发版)」；右侧文件树露出 `.agents` / `.kb-update` / `.plan` / `.workbuddy-ai`；正文带 `35迭代`、`S-129` |
> | `home1.png` | 绝对路径 `D:\claw\wishful-claw`；会话标题带 `35迭代` / `32迭代`；版本号 `v0.2.34` |
> | `goal_chat.png` | 正文露出「【官网素材登记】…`website/public/screenshots/`…」整段内部派活记录与会话 ID |
> | `scheduled-task.png` | 「全面审查29迭代」等内部迭代号；同一组会话标题 |
>
> 共同根源：**这些图是在开发机上截的，截的是真实工作区**，而工作区里有上游仓、内部需求台账、
> 迭代号与绝对路径。重截时的最低要求：另开一个干净项目（只放演示用文件）、窗口标题不带「开发版」、
> 状态栏与侧栏不显示本机路径、会话列表改名成通用示例。

## B. 本仓下架 —— 不要带回来

| 内容 | 数量 | 处理 |
|---|---|---|
| `docs/archive/`、`docs/plans/`、`docs/requirements/`、`docs/progress/` | 1000+ | 不参与同步（`docs/` 整体还原） |
| `scripts/probes/` | 200+ | 不参与同步 |
| `src/**/workbuddy*` 等三方接入 | 8 | 下架清单删除 |
| `build/installer.nsh`、`dev-app-update.yml` | 2 | 1.x 残留，不搬 |

判据是**「这段代码是不是在复用别人的账号额度」**，不是「名字里有没有某个词」。

## C. 必须人工核的

只有一类：**两边改了同一块代码**，git 报冲突。

实测上游 2.0.11 → 2.0.16 的 348 个改动文件里，与本仓改造撞行的只有 6 个 ——
`package.json`、`build-tauri.mjs`、`check-version.mjs`、`check-nsis-template.mjs`、
`installer.nsi`、`.gitattributes`。其中 `package.json` 已由 `merge=brand` 自动处理。

冲突处理原则：**功能逻辑取上游，品牌与发布链取本仓。** 分不清就停下来看两边 diff 的意图。

## 同步前自检

```bash
# 1. 血缘锚点还在吗（换机器后必查）
git merge-base sync upstream/main

# 2. 预演不落盘，先看冲突面
git switch sync
npm run sync:upstream -- --dry-run

# 3. 合规闸门单独跑一遍（不依赖整个 ci:checks）
node scripts/check-compliance.mjs
```

第 1 步报错说明 `sync` 分支丢了，按 [upstream-sync.md](upstream-sync.md) 的「血缘锚点」一节重建。

## 复现差异清单

想重新统计某两个版本之间的归属分布：

```bash
# 上游某两个 tag 之间改了哪些文件
git -C <上游> diff --name-only <tag-a> <tag-b>

# 本仓相对上游某版本的差异（按 blob 比对，不信工作区）
git diff --stat <上游 tag> sync -- .
```
