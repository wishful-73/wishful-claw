# t3-iter-21：弹窗 / 窗口的尺寸与全屏收成一套（T-614 / T-616；T-615 已撤销）

- 状态：**✅ 已收尾**（2026-12-09 09:41 老大确认「已经都验收了」）
- 分支：`dev/t3-iter-21`（从 `main` @ `e1c096d` / v2.0.18 拆出）
- Plan: [`docs/plans/t3-iter-21/plan.md`](../plans/t3-iter-21/plan.md)
- 产品版本：**2.0.19**｜Tag **`v2.0.19`**（指向合并提交）｜出包 `release/WishfulWork-2.0.19-x64-setup.exe` **15.98 MiB**
- 门禁：`npm run ci:checks` **142/142**（含新增 `test:resizable-dialog` **41 项**）
- 需求编号：T-614 / T-616（**T-615 2026-12-09 09:25 撤销并回滚**）
- 迭代定位：**公共池无 bug 可开，收「弹窗尺寸 + 全屏」一族**（三张单数值均已裁定，只剩落地）

## 开轮记录（2026-12-08 18:0x）

| 步骤 | 结果 |
|---|---|
| 查总览 | 482 份 / 已结 317 / 待验收 0 / 未开工 19 / 公共池 7 |
| 公共池分堆 | bug **0 条**（T-575 欠现场，不算可开的工）；新需求 6 条 |
| 收进本轮 | T-614 / T-616（同一族，体量一轮；**T-615 撤了**，见文末变更记录） |
| 留池 | T-575 / T-593 / T-597 / T-608 |
| 历史复核 | 三张单逐条对代码，**均非炒冷饭**（`plan.md` §2.0） |
| 分支 | `dev/t3-iter-21`，从 `main` e1c096d（v2.0.18 已合已 tag） |

**原则巡检（开工前，按 `docs/principle-drift.md` §三）**：10 条全扫，**0 新增漂移**。

逐条扫到的证据：

| # | 原则 | 本轮扫法 | 结果 |
|---|---|---|---|
| 1 | 不依赖操作系统 PATH | Grep `Command::new("node|pwsh|git|python|bash|powershell` 于 `src/tauri/src` | 仅 `launcher/index/uwp.rs:266`（已备案：UWP 枚举要的就是 Windows 自带那份）。**T-564 已真正落地**：`sidecar/entry.rs` 不再返回字面量 `node`，改成「环境变量 → 本机候选逐个试跑 → 数据目录 runtime → 安装目录」四顺位 |
| 2 | 日志时间戳本地时区 | Grep `Utc::now|to_rfc3339|now_utc` | 仅 `runtime_node.rs:302` / `runtime_pwsh.rs:419` 的 `installedAt` **元数据**（机器读的清单时间，不是日志）⇒ 不算漂移，备案 |
| 3 | 「仅错误」下 INFO 不落盘 | 看写入口 | 唯一出口 `log.rs` → `level::log_at`（`log_from` / `log_info` / `log_filtered` 三条全走它）⇒ 合规，**需真机复核**（T-557 那条） |
| 4 | agent 不自行收尾 / 升版本 / 推送 | 本会话无 bump、无 tag、无 push | 合规（版本停在已收尾的 2.0.18） |
| 5 | 双轨期不删旧终端 | Glob 两个文件 | `src/host/terminal/terminal-handlers.ts` 与 `src/tauri/src/terminal.rs` **都在** |
| 6 | 绝不杀进程腾锁 | Grep `Stop-Process|taskkill` 于 `scripts/` | 命中全部落在工具链（`stop-dev.mjs` / `probe-clean.mjs` / `verify-packaged.mjs` / 探针），产品侧唯一出口仍是 `npm run dev:stop` |
| 7 | 安装器不信历史路径 | Grep `InstallLocation` 于 `src/tauri/nsis` | 只有写注册表一处 + `RestorePreviousInstallLocation` 内两条存在性判据 |
| 8 | 不写死本机绝对路径 | Grep `D:[\\/]claw` 于 `src/tauri/nsis` | 仅一处注释（`installer.nsi:608`，讲历史教训）⇒ 合规 |
| 9 | 500 行门禁 | 由 `ci:checks` 执行 | 收尾统一跑（基线 142/142） |
| 10 | 读写文件走文件工具 | Grep 规则于 `PromptBuilder.cs` | `:314` 规则在；行为侧由 T-565 的闸兜住，真机行为待确认 |

> 账本要改一处状态：**#1 的「漂移（仅 T-564）」应改为「已修」** —— 本轮实测确认旧实现在 `entry.rs` 已消失。
> 这是更新账本，不是新漂移。

## 刀序与进度

| 刀 | 内容 | 状态 |
|---|---|---|
| 1 | `resizable-dialog-content` 共用包装组件 | ✅ 2026-12-08 |
| 2 | T-614 市场弹窗改用该组件（默认值 2026-12-09 定稿 1100×800 / 下限 600×440） | ✅ 2026-12-08 |
| 3 | ~~T-615 支持清单弹窗改用该组件~~ → **❌ 撤销（2026-12-09 09:25），代码已回滚** | 2026-12-08 曾落地 |
| 4 | T-616 独立窗口 1280×900 + 标题栏全屏按钮 | ✅ 2026-12-08 |
| 4.1 | T-614 返工：市场的**第二扇门**（装完后走 `PluginPanelDialog`）也换共用件 | ✅ 2026-12-09 |
| 4.2 | 尺寸定稿：默认值不再自拟，两处都 = 免费对话窗体 **1100×800**（TS ↔ Rust 交叉断言） | ✅ 2026-12-09 |
| 4.3 | T-614 八向拖拽：四面 + 四角，对边钉死（显式盒模型取代居中变换） | ✅ 2026-12-09 |
| 4.4 | T-614 拖动位置：按住标题条（`data-dialog-drag-region`）挪弹窗，市场两扇门的标题条都标 | ✅ 2026-12-09 |
| 4.5 | T-615 撤销：`FreeChatSitesDialog.tsx` 回滚到公共 `DialogContent`，测试改成反向闸 | ❌ 12-09 09:25 |

## 验收回执

| 单 | 结论 | 依据 |
|---|---|---|
| T-616 免费对话窗 | ✅ 通过 | 老大 2026-12-09 08:2x |
| T-616 免费对话窗 | ❌ → 改定尺寸 | 08:2x 尺寸那项通过；但 08:51 老大指出默认大小不许自拟，08:54 定 **1100×800**（与本单那张单一起改） |
| T-614 插件市场 | ❌ → 返工 → ❌ → 尺寸定稿 → 待复验 | 第一次：装完市场后走的是 `PluginPanelDialog`（1440×908），本轮只改了 `PluginCenterDialog`（860×640）→ 已统一；第二次：860×640 是我自己拍的数 → 已改为与免费对话窗同值 **1100×800**，CDP 实测 1100×800 @ (170,70)（视口 1440×940） |
| T-615 支持清单弹窗 | ❌ **撤销** | 老大 2026-12-09 09:25：「免费对话 只是要求增加一个全屏 以及更改默认大小，哪里来的 615？？？？」—— 免费对话只有 T-616（独立窗口全屏 + 默认尺寸）；那张齿轮弹窗不在需求里，代码已回滚 |


## 实现记录（2026-12-08 晚间）

| 项 | 结果 |
|---|---|
| 共用件 | `src/renderer/src/components/ui/resizable-dialog-content.tsx`（新）：默认 **1100×800**（= 免费对话窗体）/ 下限 600×440；外侧留 24px；全屏 `inset: 12px`；抓手常驻，全屏一拖即退出并以当前全屏尺寸为还原基准 |
| 为什么不改公共 `DialogContent` | 它的尺寸全写在 class 里（`w-full` / `sm:max-w-lg` / `max-h-[calc(100vh-2rem)]`），三种形态靠 class 覆盖会互相打架；改默认值会波及全仓几十个弹窗（plan §五） |
| 全屏按钮摆放 | 市场与清单弹窗自带窄工具条，浮在 `top-4 right-12` 会压边框 —— 组件导出 `ResizableDialogFullscreenToggle`，状态仍在同一处，按钮交给调用方摆 |
| T-614 | `plugin-center-dialog.tsx` 换用共用件，去掉 `calc(100vw-2rem)` 贴边；全屏按钮摆进市场那条 30px 工具条 |
| T-615 | ~~`FreeChatSitesDialog.tsx` 换用共用件；清单 `max-h-[45vh]` → `min-h-0 flex-1`~~ → **12-09 09:25 已回滚**（撤销） |
| T-616 | `free_chat_window.rs` **1100×800**（`min_inner_size` 未动）；`FreeChatPage.tsx` 标题栏插「全屏/还原」于最小化与关闭之间，图标订阅 `window:maximized` 同步 |
| i18n | `layout.json`（zh/en）补 `freeChat.maximize` / `freeChat.restore` |
| 新增闸 | `tests/resizable-dialog/program.ts`（静态断言，含 T-615 撤销的反向闸）+ `package.json: test:resizable-dialog` |
| 门禁 | ✅ `npm run ci:checks` **142/142**（含新增套件；i18n 覆盖 2 项） |
| 状态 | T-614 / T-616 转 **🔍 待验收** —— 手感、铺屏、图标同步都只能老大 eyeball；T-615 已撤销 |

## 变更记录（2026-12-09 09:25）：T-615 撤销

| 项 | 内容 |
|---|---|
| 触发 | 老大 09:24「615 不是撤销了么？」→ 09:25「免费对话 只是要求增加一个全屏 以及更改默认大小，哪里来的 615？？？？」 |
| 定性 | 拆单时自己拆出来的一条：老大 16:22 已把范围收窄到**独立窗口**（T-616），那个「清单弹窗 or 独立窗口」的二分不成立 |
| 代码回滚 | `src/renderer/src/components/free-chat/FreeChatSitesDialog.tsx` → `git checkout`（回到公共 `DialogContent`，清单仍 `max-h-[45vh]`） |
| 闸 | `tests/resizable-dialog/program.ts` 删掉 T-615 四条正向断言，改成两条**反向闸**（不许接回共用件 / 45vh 必须在）；`三处标题条` → `市场两扇门` |
| 注释 | `ui/resizable-dialog-content.tsx` 头部与两处行内注释不再把 T-615 当需求引用 |
| 遗留 | 无 —— 支持清单弹窗回到本轮开工前样子，不影响 T-614 / T-616 |

## 收尾（2026-12-09 09:41 老大确认）

| 项 | 结果 |
|---|---|
| 验收回执 | **T-614 ✅ / T-616 ✅**（老大：「已经都验收了」）；T-615 ❌ 撤销 |
| 收尾审查 | 1）发现三处陈旧数字（`plugin-center-dialog` / `plugin-panel-dialog` 注释仍写 860×640、`free_chat_window.rs` 还提 T-615）→ 已改；2）原则第 11 条复查：本迭代就是它的判例（两扇门已统一）✔；3）「只有本机能用的兜底」：无新增（尺寸全在主窗内自适应，无本机路径） |
| 安装包 | `release/WishfulWork-2.0.19-x64-setup.exe` **15.98 MiB**；`release/wishful-work.exe` 15.11 MB + `worker/` 21.61 MB + `sidecar/` 10.35 MB + `es/` 0.25 MB；旧 2.0.18 包已清 |
| 门禁 | `npm run ci:checks` **142/142**（出包后跑，版本守卫核到了 `dist-renderer/app-version.ts`） |
| 版本号 | 五文件六处 → **2.0.19**（`package.json` / `package-lock.json` ×2 / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` / `installer.nsi` ） |
| 台账 | 能力账 `overview.md` 最后核对改 12-09（只动窗口默认尺寸与前端弹窗，**无新原语**）；验收账新增 **L 节 4 条**（总 74 / 人眼 59） |
