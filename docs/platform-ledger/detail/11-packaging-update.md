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

## 备注

- 构建细节：`docs/tauri-build-guide.md`。
- 版本号五处同步清单见 AGENTS.md「迭代收尾与发布」表格，`scripts/check-version.mjs` 会核。
