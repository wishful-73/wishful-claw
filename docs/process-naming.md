# 进程命名与标识：为什么任务管理器里显示「WebView 2 管理器」

> 结论先行：**那不是壳的名字，那是 Edge WebView2 运行时的宿主进程。**
> 你用 Alt-Tab 看到的是「Wishful Claw」，用任务管理器「详细信息」看到的是
> 一堆 `msedgewebview2.exe`——两者都是真的，只是看的地方不一样。

实测时间：2026-11-04 · 壳 `wishful-claw-shell.exe` 1.0.6 · WebView2 运行时 145.0.3800.82

---

## 1. 一张表说清四个「名字」

同一时刻，同一个应用在不同地方会显示成不同的名字。搞混了就会得出错误结论。

| 你看到的位置 | 显示的名字 | 由什么决定 | 能不能改 |
|---|---|---|---|
| Alt-Tab / 标题栏 | `Wishful Claw` | `WebviewWindowBuilder::title()` | ✅ 能 |
| 任务管理器「应用」组 | `Wishful Claw`（图标 + AUMID 归组） | `SetCurrentProcessExplicitAppUserModelID` | ✅ 能 |
| 任务管理器「详细信息」名称列 | `wishful-claw-shell.exe` | 可执行文件名（`Cargo.toml`） | ✅ 能（需改 bin 名） |
| 任务管理器「详细信息」里那 6~7 项 | `msedgewebview2.exe` | **WebView2 运行时，不是你的程序** | ❌ 改不了 |

**「WebView 2 管理器」指的就是最后一行那一组。** 它们不是壳的进程，是壳**借来**的
浏览器引擎进程。任务管理器把它们归在同一个父进程下，看起来就像是壳的一部分。

---

## 2. 为什么 WebView2 会以独立进程出现

WebView2 是 Chromium 内核的多进程架构。壳（Rust/Tauri）只负责**创建并托管**它，
真正的渲染、网络、GPU、存储都在 `msedgewebview2.exe` 的子进程里跑。

实测一次启动（隔离数据目录，冷启动 12 秒后）：

```
-- PID 22352  msedgewebview2.exe   ← 浏览器主进程（宿主）
   ├─ 30732  msedgewebview2.exe  --type=crashpad-handler
   ├─ 22212  msedgewebview2.exe  --type=gpu-process
   ├─ 15428  msedgewebview2.exe  --type=utility (NetworkService)
   ├─  6008  msedgewebview2.exe  --type=utility (StorageService)
   └─ 35480  msedgewebview2.exe  --type=renderer      ← 你的 React 跑在这里
```

宿主进程的命令行里带着这一行关键参数：

```
--webview-exe-name=wishful-claw-shell.exe --webview-exe-version=1.0.6
```

这就是 WebView2 **声明「我是被谁托管的」**的地方。任务管理器读到这个才知道该把这组
进程挂到 `wishful-claw-shell.exe` 底下。

> **这不是 Tauri 特有的。** 任何用 WebView2 的 Windows 程序都一样——Electron、
> Windows 搜索框（`SearchHost.exe`）、微信输入法（`wetype_upd`）、必应壁纸
> （`BingWallpaper`）——我在这台机器上全部抓到了同样的 `--embedded-browser-webview=1`
> 参数。**这是 WebView2 运行时的身份，不是应用的。**

---

## 3. 为什么改不了

`msedgewebview2.exe` 这个**文件名**来自 Windows 系统目录：

```
C:\Program Files (x86)\Microsoft\EdgeWebView\Application\145.0.3800.82\msedgewebview2.exe
       FileDescription : Microsoft Edge WebView2
       CompanyName     : Microsoft Corporation
```

它是微软签名的系统组件，被所有 WebView2 应用**共享**（运行时按版本号装一份）。
你要改它的进程名，等于去改微软的安装文件——不行，也没意义。

---

## 4. 能改的部分，本轮改了什么

### 4.1 窗口标题（T-018）

改之前是 `心相智能助手`，与 Electron 版的 `Wishful Claw` 完全不一致。
用户在两套壳之间切换会明显看出差别。

```rust
// 改前
.title("心相智能助手")
// 改后
.title(brand::WINDOW_TITLE)
```

### 4.2 AppUserModelID（T-018）

不设 AUMID 时，Windows 会按 exe 路径自行推断。同一应用从不同路径启动（比如开发版
和安装版），任务栏就会出现**两个独立图标**，固定图标也会失效。

```rust
// main() 第一件事，必须在建窗口之前
brand::set_app_user_model_id();
```

FFI 直接声明，不为一个函数拉 `windows-sys` 依赖：

```rust
#[link(name = "shell32")]
extern "system" {
    fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
}
```

### 4.3 统一到 `brand.rs`

三个名字以前各写各的，现在只有一个真源：

```rust
pub const WINDOW_TITLE: &str = "Wishful Claw";       // 窗口标题
pub const PRODUCT_NAME: &str = "Wishful Claw";       // exe 版本资源 / 安装包
pub const EXE_NAME: &str = "wishful-claw-shell";     // 进程名 / webview-exe-name
pub const APP_USER_MODEL_ID: &str = "com.wishfulclaw.desktop";  // 任务栏归组
```

---

## 5. 实测验证

| 检查项 | 改前 | 改后 |
|---|---|---|
| `MainWindowTitle` | `心相智能助手` | **`Wishful Claw`** ✅ |
| WebView2 `--user-data-dir` | `%LOCALAPPDATA%\com.wishfulclaw.desktop\EBWebView` | **`<data_dir>\webview\EBWebView`** ✅ |
| 隔离目录下 `webview` 子目录 | 不存在 | **存在** ✅ |
| 任务管理器进程数 | 9（1 壳 + 1 worker + 7 WebView2） | 9（不变） |

---

## 6. 如果你还想改「进程名」

改 `Cargo.toml` 的包名或加 `[[bin]]`：

```toml
[[bin]]
name = "WishfulClaw"      # 让进程名变成 WishfulClaw.exe
path = "src/main.rs"
```

**但要注意三个连带影响**，这也是我没有直接改名的原因：

1. **`memory.rs` 的 `classify()` 会失效**
   ```rust
   if lower.starts_with("wishful-claw-shell") { return "main" }
   ```
   改 bin 名必须同步改这里，否则内存面板会把壳自己认成 `other`。

2. **WebView2 的 `--webview-exe-name` 会跟着变**——这其实是好事，一致了。

3. **构建缓存全部失效**，`target` 目录名、fingerprint 全变，需要全量重编一次。

目前 `EXE_NAME` 常量已经把这件事准备好了一半：`classify()` 改成读这个常量，
改名就只剩改 `Cargo.toml` 一处。**要不要真的改 bin 名，等你拍板**——这条属于
「大方向」，改回来代价不小。

---

## 7. 一句话总结

> **`msedgewebview2.exe` 是浏览器引擎的进程，不是你的壳。**
> 你的壳是 `wishful-claw-shell.exe`（PID 在进程树根部），
> 窗口标题是 `Wishful Claw`，任务栏归组 ID 是 `com.wishfulclaw.desktop`。
> 那 6~7 个 `msedgewebview2.exe` 是它雇来的工人，名字是微软的。
