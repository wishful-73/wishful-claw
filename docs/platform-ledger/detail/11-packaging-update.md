# 11 打包、安装与更新

| 项 | 内容 |
|---|---|
| 归属层 | 构建 |
| 状态 | `需重写` |
| Windows 实现 | `src/tauri/tauri.conf.json:bundle`（`targets: ["nsis"]`）、`src/tauri/nsis/installer.nsi`、`tauri-plugin-updater` |
| 依赖的 Windows 原语 | NSIS、WebView2 bootstrapper（`downloadBootstrapper`）、minisign 签名、NSIS 静默安装 |
| 其它平台等价物 | macOS：`.app` + `.dmg` + Developer ID 签名 + notarytool 公证；linux：`.deb` / AppImage / `tar.zst`，更新源另选 |
| 判据 | 双击安装 → 装到历史目录 → 点完成即可用；版本号五处一致；卸载清干净 |

## 现状

- **唯一发布出口**是 `npm run build:tauri:bundle`（AGENTS.md 写死），`build:tauri:nsis` 只重封装安装器。
- 安装段里把 `node-pty` 的 `prebuilds/win32-x64/conpty/*` 逐个列进 `File` 与卸载段（`conpty.dll`、`OpenConsole.exe`、`conpty.node`、`conpty_console_list.node`）—— 换平台必须按目标 prebuild 目录重列，否则终端起不来。
- 更新走 `tauri-plugin-updater`：签名校验 + 后台下载 + NSIS 静默安装；`native-tls` 是为了不走 rustls（Windows 上 rustls 不读系统根证书，企业代理场景会失败）。
- WebView2 用 `downloadBootstrapper` 在线装，并带 `MINIMUMWEBVIEW2VERSION` 版本比较。

## 缺口

- **整条链是 Windows 单平台**：`targets: ["nsis"]`、模板是 `.nsi`、更新包格式是 NSIS。换平台不是改参数，是加法：mac 要 `.app` 打包 + 签名 + 公证（需 Apple 开发者账号，年费），linux 要 deb/AppImage。
- 签名与公证是**外部依赖**（证书、账号、CI 机密），不是代码问题 —— 这也是「先 linux 后 mac」更划算的原因。
- 安装流程本身有独立需求在改（检测历史安装、装到历史目录、去掉欢迎页与开始菜单），本台账不重复记。

## 2026-11-20（t3-iter-9 收尾）：2.0.4 出包

- 版本号 6 处同步到 `2.0.4`（`package.json` / `package-lock` 两处 / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` / `installer.nsi` 的 `VERSION` 与 `VERSIONWITHBUILD`）。
- `scripts/check-version.mjs` 会连**前端产物** `src/tauri/dist-renderer` 里的 `app-version.ts` 一起核：
  只改源码不改包时它会红在「五处 2.0.4 / 前端产物 2.0.3」—— **这是对的，别用 `--nsis-only` 绕过**，它跳过前端与 cargo。
- 出包前先确认 `release/` 里的旧实例没在跑（否则归集拷贝 `EBUSY`）；`D:\tools\WishfulWork` 那份正式包不占 `release/`，可以同时开着出包。

## 2026-11-30（t3-iter-12 收尾）：2.0.8 出包

- 版本号同歩到 `2.0.8`（同 2.0.4 那六处）。`package-lock.json` 里另有两处 `2.0.7`（`@types/trusted-types` / `proxy-addr`），**不是根条目**，改不得。
- `release/WishfulWork-2.0.8-x64-setup.exe` **15.82 MB**（2.0.7 为 37.65 MB）。差的就是 T-526 摧掉的随包 `node.exe`（87.4 MiB）：解释器改由数据目录的按需运行时提供，安装器的 `Delete "$INSTDIR\sidecar\node.exe"` 负责清理老安装残留。
- **T-531（本轮新撞出的构建卫生缺陷）**：归集源是 `src/tauri/target/release/sidecar` —— tauri 把 `bundle.resources` **逐次覆盖写**进去、**从不清理**的目录。上一版留下的 `node.exe` 被整棵拷进兔装树，导致「安装包 15.82 MB、兔装树 `sidecar/` 98.03 MB」这种自相矛盾的产物。修法：归集前 `rmSync(exeDir/sidecar/node.exe)`（删在 tauri build **之后**，因为 build 之前那个目录里还是上一版的）。重封后 `sidecar/` **10.59 MB**，`release/` 内 node.exe 反查为空。
- 本单的经验值：**「体积缩了」要分两处核 —— 安装包与兔装树**。安装包从 NSIS 的 `File` 段取文件，兔装树从 `target/release/` 整棵拷，两条路径不共享清理逻辑，一处干净不代表另一处干净。

## 2026-12-01（t3-iter-13 收尾）：2.0.11 出包 + 桌面快捷方式补洞

- 版本号六处同步到 `2.0.11`。**本轮补上了 `package-lock.json` 根条目**（顶层 `version` 与 `packages[""].version`）—— 它从 2.0.8 起就没跟上（2.0.9 / 2.0.10 两次漏改），而 `scripts/check-version.mjs` 只核那五处源头，**根条目不在门禁范围内**，所以一直绿着。下次改版本号记得顺手看它。
- `release/WishfulWork-2.0.11-x64-setup.exe` **15.83 MB**（构建 521.6 s）；worker 用 .NET 11.0.100 AOT，**19.18 MiB**。未签名，不产 `latest.json`。
- **T-543（真机撞出的安装器缺陷，影响所有 GUI 双击安装）**：`installer.nsi` 的 Install 段只在 `${If} $PassiveMode = 1 ${OrIf} ${Silent}` 时 `Call CreateOrUpdateDesktopShortcut`。而 T-301 把 `MUI_PAGE_FINISH`（唯一带「创建桌面快捷方式」复选框的页面）换成了自绘完成页 ⇒ **GUI 双击安装永远不建桌面图标**，从 T-301 起就这样，只是没人按「装完看桌面」验收过。第 285 行注释还写着「unconditionally」，注释与代码矛盾。修法：改为无条件调用；函数内部仍尊 `/NS`（`NoShortcutMode`）与 `/UPDATE`（升级不复活用户删掉的图标）。
- **开始菜单未到最后一层**：创建逻辑本身无条件，落点 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\WishfulWork\WishfulWork.lnk`（`tauri.conf.json` `installMode: currentUser` ⇒ 用户级），代码里没找到跳过分支。真机「找不到」要先 `Test-Path` 那条路径，区分「没建」还是「Win11 要展开所有应用」。
- 本机无法复现 2.0.10 / 2.0.11：本机只装了 2.0.7（`D:\tools\WishfulWork`），旧 `.lnk` 也是那时建的。

## 2026-12-04（t3-iter-15 收尾）：2.0.13 出包 + NSIS 模板化跨实现对账

- 版本号六处同步到 `2.0.13`；`release/WishfulWork-2.0.13-x64-setup.exe` **15.99 MiB**（构建 781.9 s）。壳 15.10 MB / worker 21.58 MB / sidecar 10.60 MB / es 0.25 MB。未签名，不产 `latest.json`。
- **T-547（P0）已结**：`installer.nsi` 从「51 条 `File /a` + 54 行写死 `D:\claw\wishful-work\…`」改成模板（渲染时注入），本次真 `--bundle` 后 `check-nsis-template` 报
  「渲染清单一致：51 个资源文件、9 个目录」「与 tauri 渲染结果一致：**52 条 File**」—— **跨实现逐条对平**，不再只是“本机能建包”。
  这一条的意义：以前换构建目录 / 换人 / CI 就是“打进旧文件但包里看不出来”，现在列表由 tauri 的渲染结果当基准。
- `package-lock.json` 根条目跟着改成 `2.0.13`（t3-iter-13 记过的坑）。
- 构建耗时观察：release 全量编译 10m05s（`clean-target` 收尾回收 1912.1 MB），`ci:checks` 在**出包后**跑才不假红（版本守卫要读前端产物）。

## 2026-12-04（t3-iter-16 收尾）：2.0.14 出包 + T-560 灰框两道来源

- 版本号同步到 `2.0.14`；`release/WishfulWork-2.0.14-x64-setup.exe` **16,770,211 B**（release 里旧的 2.0.13 已清）。
  壳 15.11 MB / worker 21.58 MB / sidecar 10.60 MB / es 0.25 MB。未签名，不产 `latest.json`。
- **`package-lock.json` 根条目从 2.0.12 真正补到 2.0.14** —— 本文件和 t3-iter-15 都记过这个坑，
  但上一轮只记不改；`check-version.mjs` 不核根条目，所以红灯从来不会亮。这次已改。
- **T-560（灰框，第三次）本迭代收尾**：不是一条 bug，是两条叠加，前两轮（T-326 / T-372）都只追了后一条。
  | # | 来源 | 颜色/宽度 | 触发 |
  |---|---|---|---|
  | 主 | `WM_NCACTIVATE(TRUE)` 走 `DefDlgProc` → `DefWindowProc` 画 legacy 对话框非客户区 | `COLOR_3DFACE` `#F0F0F0`，**8 逻辑像素**，四边 | 每次激活；全量重绘能清，再激活又回来；`lParam = -1` 压不住 |
  | 次 | DWM 自己的 1px 窗口边框色 | 默认 `#8B8687`，**1 逻辑像素** | DWM 重画边框时（激活/失活） |

  修法：`WM_NCACTIVATE` 两向直接 `return TRUE` + `ApplyBorderNone()` 在 `WM_NCACTIVATE`/`WM_ACTIVATEAPP` 补设。
- **测量方法本身是错的，这是三轮没修掉的真正原因**（对“窗口边缘颜色不对”类问题永久有效）：
  - 别用 `PrintWindow` 判有没有边框 —— 它不含 DWM 合成层，永远全白；
  - 截图进程第一句必须 `SetProcessDpiAwarenessContext(-4)`（否则 150% 下 1 逻辑像素被压成亚像素）；
  - **边缘固定出现的颜色先当嫌疑人，别当背景**：`#F0F0F0` = `COLOR_3DFACE`（对话框带），
    `#8B8687` = DWM 边框色 —— 来源不同，修法也不同。
- **新探针（不安装、不动注册表）**：
  - `scripts/probes/installer-live-ring.ps1 -Pid0 <PID>` —— 对用户正开着的安装器活体量边；
  - `scripts/probes/installer-pages-probe.ps1` —— 三个页面（欢迎 / 进度 / 结束）都能建出来量，
    因为真安装到了进度页会按**进程名**杀掉 `wishful-work.exe`（`installer.nsi` 593/735）。
    宿主必须是 32 位 PowerShell（`window-frame.dll` 是 x86），委托必须 `CharSet.Unicode`
    （否则品牌图路径按 ANSI 出去、`Image` 加载失败、`ShowProgress` 静默返回 0）。

## 2026-12-07（t3-iter-18 收尾）：2.0.16 出包

- 版本号六处同步到 `2.0.16`；`release/WishfulWork-2.0.16-x64-setup.exe` **15.98 MiB**。壳 15.10 MB。未签名，不产 `latest.json`。

## 2026-12-08（t3-iter-19 收尾）：2.0.17 出包 + 首启探测不再弹黑窗

- 版本号六处同步到 `2.0.17`（`package.json` / `package-lock.json` 两处 / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` / `installer.nsi` 的 `VERSION` 与 `VERSIONWITHBUILD`）；
  `release/WishfulWork-2.0.17-x64-setup.exe` **15.98 MiB**（16,752,867 B），壳 `wishful-work.exe` 15.10 MB。未签名，不产 `latest.json`。
  **体积与 2.0.16 持平**是对的 —— 本轮没有增删依赖。
- **T-606：首启探测的黑窗**。`probe_node()` / `probe_pwsh_version()` 各接一行现成的 `proc::hide_console`，
  探测逻辑一个字符不动。守卫闸 `test:probe-hide-console`（10 断言，已反向验过「去掉调用就红」）。
  **这一类修正的危险不在改错，而在下次重构把这两行当冗余删了而看不出任何异常。**
- **T-599 的验收方法值得记**：不等装机，用一个环境变量把数据目录抬走就能在新包上冷启动取证 ——
  `WISHFULCLAW_DATA_DIR=<临时目录>` 起 `release/wishful-work.exe`，与用户已装的正式版（另一数据根）互不干扰。
  实测日志里 `GET /dsh-startup/config → 404` **只 1 条**，静置 2 分 15 秒无增长（修前 ~40 条 / 4 秒）。
  **平台层启示：只要数据目录可重定向，「必须拿干净机器验」就不是硬约束。**
- 本机同时存在两份安装：`D:\tools\WishfulWork`（2.0.7，用户自装、长期开着）与本轮 `release/` 下的 2.0.17。
  两份各写各的数据根，可以同时运行 —— 这也是上面那条取证方法成立的前提。

## 备注

- 构建细节：`docs/tauri-build-guide.md`。
- 版本号五处同步清单见 AGENTS.md「迭代收尾与发布」表格，`scripts/check-version.mjs` 会核。
- **数据目录可重定向**（`WISHFULCLAW_DATA_DIR` → `src/tauri/src/data_dir.rs:resolve_data_dir`）：
  同一个 exe 可以开多个互不干扰的实例，这是「不靠干净机器验新包」与「多路径并存安装」两件事的共同底座。
  注意 `is_prod_library` 守卫：dev 版指到正式库会拒启（退出码 2）。
