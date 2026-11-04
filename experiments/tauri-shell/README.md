# tauri-shell —— S-306 样张与 Electron 迁移代价清单

> 本目录是 **S-306「Tauri 换壳」** 的可行性样张，**刻意不接入任何构建/扫描**：
> 不进 `package.json`、不进 `tsconfig`、不进 `electron-vite`、不进 `ci-checks`、不进 `dotnet sln`。
> 规矩与 `experiments/avalonia-shell`、`experiments/webview-airspace` 一致。
>
> 建立：2026-11-03 ｜ 上游依赖：`tauri = "2"` + `features = ["unstable"]`，**不 vendor、不 patch**（与 Zephium 的做法相反）

## 一、这个样张证明了什么

| # | 项目 | 结论 | 证据 |
|---|---|---|---|
| 1 | React + Vite HMR 直接跑 | ✅ | 主窗口指向 `http://127.0.0.1:5211`，HMR 正常，**零 UI 重写** |
| 2 | 同窗口多 webview | ✅ | `window.add_child()` × 3 成功 |
| 3 | 子 webview 独立导航 | ✅ | `right` 单独导航到 `?nav=2`，其余不受影响 |
| 4 | 子 webview 独立 eval | ✅ | 3 个各自注入 DOM 互不影响 |
| 5 | 子 webview 独立 IPC | ✅ | `ping` 收到来自 shell / child-left / child-right / child-third |
| 6 | 子 webview 动态增删 | ✅ | `third.close()` 成功 |
| 7 | HTML 浮层盖住子 webview | ❌ **不行** | `z-index: 2147483647` 仍被整块遮住 |
| 8 | 原生透明浮层窗口盖住一切 | ✅ | `transparent` + `always_on_top` + `set_owner` 有效 |

**第 7、8 条是本次最硬的发现**：airspace 在 wry 上完全成立，浮层必须走原生窗口，与 Zephium `stage.rs`「Owned popup, not a child」一致。

## 二、内存实测（2026-11-03，release 构建）

测量口径：**进程树 ∪ 所有 `--webview-exe-name=tauri-shell-probe.exe` 的 msedgewebview2**。
⚠️ 只用进程树会严重漏算 —— WebView2 的 browser 进程按 user data folder 共享，见 `.probe/mem-v2.ps1` 头部注释。

| 状态 | 壳 | WebView2 | **TOTAL RSS** | PRIVATE |
|---|---|---|---|---|
| 空窗 `about:blank` | 34.2 MB | **293.3 MB / 5 进程** | **347.3 MB / 8 进程** | 160.7 MB |
| 载入（React + 2~3 子 webview + overlay）18s | 36.9 MB | **606.1 MB / 8 进程** | **663.0 MB / 11 进程** | 346.4 MB |
| 静置 64s | 36.9 MB | 610.2 MB / 8 进程 | 666.9 MB / 11 进程 | 341.5 MB |

**对照**：

| 平台 | 空窗 | 说明 |
|---|---|---|
| Tauri（本样张） | **347.3 MB** | 壳 34.2 + WebView2 293.3 |
| Avalonia（`experiments/avalonia-shell`） | 187.4 MB | 纯 XAML，**不含 WebView2** |
| Electron（生产） | 主进程 219.9 + renderer 150~200 | S-247 |

⇒ **结论：Tauri 空窗 347 MB 与 Electron 同量级，换壳在内存上几乎没有收益。** 省的是体积（108.5 MB → 30 MB 级）与 UI 零重写。
⇒ Rust 壳本身只有 34.2 MB（对比 Electron 主进程 219.9 MB），**壳确实轻**，但 WebView2 那 293 MB 是硬成本，换谁都要付。

## 三、release 体积

| 项 | 结果 |
|---|---|
| `tauri-shell-probe.exe` | **3.26 MB** |
| release 目录（排除 deps/build/incremental） | **6.11 MB / 1565 文件** |
| 构建耗时 | `cargo build --release` **3m 40s**，1 条 dead_code 警告 |

⚠️ 未含 React 产物与 agent 运行时，**不能当最终安装包体积对外说**。

## 四、Electron 迁移代价清单

### 4.1 规模基线

- 主进程：**192 个 `.ts` 文件 / 30,998 行**
- 渲染层：React（Tauri 下零重写，这是最大利好）

### 4.2 Electron API 使用面（按文件数）

| API | 文件数 | Tauri 等价物 | 迁移难度 |
|---|---|---|---|
| `app.` | 32 | `tauri::App` / `AppHandle` | 中 |
| `BrowserWindow` | 21 | `WebviewWindowBuilder` | 中 |
| `webContents` | 18 | 无直接等价 —— 需拆成 command + eval | **高** |
| `session.` | 15 | `CoreWebView2Environment` / profile | **高** |
| `shell.` | 14 | `tauri-plugin-opener` / `shell` | 低 |
| `Menu` | 12 | `tauri::menu` | 中 |
| `clipboard` | 9 | `tauri-plugin-clipboard-manager` | 低 |
| `Notification` | 8 | `tauri-plugin-notification` | 低 |
| `ipcMain` | 7 | `#[tauri::command]` / `emit` | **高**（全量重写） |
| `screen.` | 7 | `Monitor` API | 低 |
| `Tray` | 4 | `tauri::tray`（需 feature） | 中 |
| `globalShortcut` | 3 | `tauri-plugin-global-shortcut` | 低 |
| `nativeImage` | 3 | `image` crate | 中 |
| `ipcRenderer` | 2 | `@tauri-apps/api` | 中 |
| `protocol.` | 2 | custom protocol | **高** |
| `autoUpdater` | 1 | `tauri-plugin-updater` | **高**（见 4.4） |

### 4.3 三块真正的硬骨头

#### ① `@jitsi/robotjs` —— 原生插件，必须 Rust 重写

`src/main/ipc/desktop-control.ts:69` 用 `createRequire` 加载原生模块，实际调用面：

```text
setMouseDelay / moveMouse / mouseClick / mouseToggle(down|up) / scrollMouse
setKeyboardDelay / typeString / keyTap
```

⇒ Tauri 侧要换成 `windows` crate 的 `SendInput` / `SetCursorPos`。**桌面操作 8 个工具的执行体全部依赖这条线。**

#### ② `desktopCapturer` + `nativeImage` —— 截图链路

`src/main/ipc/desktop-screenshot.ts:9`：

```text
desktopCapturer.getSources({ thumbnailSize })
nativeImage: .crop() / .getSize() / .createFromBitmap() / .toPNG()
screen: 显示器物理坐标
```

⇒ Tauri 侧要换 Windows Graphics Capture 或 `BitBlt`/`PrintWindow`，加 `image` crate 做裁剪与 PNG。**注意 DPI 换算逻辑（`safeImageScale`）要在新实现里原样保住，那是踩过坑的。**

#### ③ 全局热键桥 —— C# + PowerShell

`src/main/priority-hotkey-bridge-script.ts` 上半段是 C#（`DllImport` / `SetWindowsHookEx` / `SendInput`），下半段是 PowerShell 加载与退出照料。

⇒ 这套在 Tauri 下可以退役，直接用 `tauri-plugin-global-shortcut` + Rust 原生 hook，**但要先确认它现在承担的优先级判定逻辑能等价复现**。

### 4.4 自动更新链路必须换

- 现状：`electron-updater` + `latest.yml` + blockmap 增量
- Tauri：`tauri-plugin-updater` + `latest.json`，**签名与增量语义都不同**

⇒ 官网发布脚本（`scripts/deploy.mjs installer`）、下载目录四件套、GitHub Release 三资产**全要改**。这条会牵连发布流程文档。

### 4.5 浮层架构必须重构

| 现状（Electron） | Tauri |
|---|---|
| 输入框状态条 / 浮窗 / 通知卡片 = 纯 CSS 定位在 `<webview>` 之上 | **必须拆成独立原生窗口** |
| 与主窗口天然同层，无需同步 | 要跟主窗口位置同步（样张用 50ms 轮询，生产应改监听 `WM_MOVE`/`WM_SIZE`） |
| — | 额外处理：跨窗口通信、焦点管理、`skip_taskbar`、DPI、多显示器 |

**这是最容易被低估的一块。** 不是阻断项（Zephium 已产品化），但工作量真实。

## 五、样张用法

```powershell
# 1. 起前端（端口 5211，strictPort）
cd experiments\tauri-shell\web; npm run dev

# 2. release 样张
target\release\tauri-shell-probe.exe            # 完整：React + 3 子 webview + overlay
target\release\tauri-shell-probe.exe --empty    # 空窗基线（about:blank）
```

采样内存（**必须用 v2，口径才对**）：

```powershell
.probe\mem-v2.ps1 -RootPid <样张PID> -Label "载入态"
```

## 六、踩过的坑（留给下次）

1. **`mem.ps1` 进程树口径对 WebView2 无效** —— browser 进程按 user data folder 共享，残留实例会让新实例复用，树里根本抓不到。曾据此得出「空窗 44.8 MB」的错误结论，实际 347.3 MB。已改用 `mem-v2.ps1` 按 `--webview-exe-name` 关联。
2. **`.ps1` 必须纯 ASCII** —— PowerShell 5.1 按 ANSI/GBK 读脚本，UTF-8 无 BOM 的中文会变乱码并导致解析失败（`杩涚▼`）。不要用 Write 工具直接写含中文的 `.ps1`。
3. **`[System.IO.File]::ReadAllBytes` 用 .NET 进程 CWD**，不跟随 PowerShell `cd` ⇒ 一律用绝对路径。
4. **子 webview 地址在 `main.rs` 里硬编码 `127.0.0.1:5211`** —— release 构建下若无 Vite 在跑，子 webview 会加载失败。要跑完整样张必须先起前端。
5. **`add_child` 需要 `features = ["unstable"]`**，与 Zephium 一致。上游标注为不稳定特性，升级 Tauri 时要重点回归。
