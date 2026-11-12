# Tauri 壳打包指南（T-140）

> **首次打通时间**：2026-11-07 20:25。
>
> **状态**：✅ 已实测产出可安装的 NSIS 安装器，安装后独立启动、worker 正常拉起、前端加载内嵌资产。
>
> **本文解决什么**：本仓到 2026-11-07 为止**从来没打出过一次安装包**，所有验证都在 `cargo build` 的 debug exe 上。这份文档记录「第一次真打包」踩到的全部坑，以及唯一正确的入口。

---

## 1. 一句话用法

```powershell
npm run build:tauri          # 只出 exe，快速验证
npm run build:tauri:bundle   # 出 NSIS 安装器
```

产物（T-283 起全部归集到**项目根目录 `release/`**）：

| 产物 | 路径 |
|---|---|
| exe | `release/wishful-work.exe`（14.56 MB） |
| 运行时资源 | `release/worker/`（20.58 MB）+ `release/sidecar/`（97.59 MB）+ `release/es/`（0.25 MB） |
| 安装器 | `release/WishfulWork_1.0.6_x64-setup.exe`（T-294 起无空格；之前的包叫 `Wishful Work_...`） |
| 安装后布局 | `<安装目录>\wishful-work.exe` + `<安装目录>\worker\wishful-work-worker.exe` |

> **目录语义**：`release/` 是唯一的发布出口，里面是**可整棵直接运行/打包的目录**，不是单个 exe。
> 编译中间物在 cargo 默认位置 `src/tauri/target/`（几万个增量文件，gitignore），别去那里找包。
> 成品由 `build-tauri.mjs` 收尾归集，`release/` 里正跑着实例时会构建失败并提示 —— 脚本不替你杀进程。
>
> 安装器 36.88 MB > exe 14.56 MB 是**正常的**：包里还要塞 AOT worker 18.7 MB + node.exe 87.2 MB（压缩后）。
> 别拿体积判断 worker 有没有打进去 —— 要验证就静默安装后看文件（见 §4）。

---

## 2. 三个人为坑（不修就打包失败或打出假包）

### 坑 1：`beforeBuildCommand` 的相对路径基准是 `<repo>/src`，不是仓库根，也不是 `src/tauri`

**实测**：写 `node ../../scripts/build-frontend-tauri.mjs` → 解析成 `D:\claw\scripts\...`（MODULE_NOT_FOUND）。
写 `node scripts/build-frontend-tauri.mjs` → 解析成 `D:\claw\wishful-work\src\scripts\...`。

**正确**：`node ../scripts/build-frontend-tauri.mjs`

**这个坑为什么危险**：`npm run dev:tauri` 完全不受影响（dev 走 vite dev server，不跑 beforeBuildCommand），所以本地开发一切正常，只有真打包才炸。

### 坑 2：`tauri build` **不会**自动传 `--features custom-protocol`

**实测**：`npx tauri build --no-bundle` 直接编译失败：

```
error: release 构建缺 custom-protocol feature：请用 `cargo build --release --features custom-protocol`，
否则壳会连 devUrl 而不是加载 dist-renderer
   --> src\main.rs:175:5
```

**正确**：`npx tauri build -- --features custom-protocol`（注意 `--` 分隔）。

**这个 `compile_error!` 是好事**，别删。缺了它，release 二进制会静默去连 `devUrl`（127.0.0.1:5273），不开 dev server 就白屏 —— 而且你测出来的内存/性能全是 dev server 的代码量，不是真实产物。宁可不编，也不能编出假生产包。

### 坑 3：`open_devtools()` 在没有 `devtools` feature 时会编译失败

**实测**：

```
error[E0599]: no method named `open_devtools` found for reference `&tauri::Webview`
   --> src\pane.rs:226:16
```

`debug` 构建默认带 devtools，`release` 不带。而本仓此前只跑 debug，所以从来没暴露。

**修法**（已落地 `src/tauri/src/pane.rs`）：`#[cfg(feature = "devtools")]` 分支调用，另一分支返回可读错误。同时在 `Cargo.toml` 声明可选 feature `devtools = ["tauri/devtools"]`。

---

## 3. worker 必须用 AOT 自包含产物

**这是「能装到别人电脑上」的硬前提。**

| 产物 | 体积 | 依赖 | 能否分发 |
|---|---:|---|---|
| `bin/Release/net11.0/` | exe 0.12 MB + 21 个文件 | 本机 .NET 11 运行时 | ❌ 装到没装 .NET 的机器上直接起不来 |
| `resources/worker/`（AOT） | 单个 exe **18.47 MB** | 无 | ✅ |

`npm run build:worker:prod` 负责 AOT 编译，产物落到 `resources/worker/WishfulClaw.Worker.exe`。

`build-tauri.mjs` 里有体积闸：**小于 5 MB 直接报错退出**，防止有人把 JIT 版误打进安装包。

### bundle.resources 配置

```json
"bundle": {
  "resources": {
    "../../resources/worker/WishfulClaw.Worker.exe": "worker/WishfulClaw.Worker.exe",
    "../../resources/worker/e_sqlite3.dll":          "worker/e_sqlite3.dll",
    "../../resources/sidecar/runtime.mjs":           "sidecar/runtime.mjs",
    "../../resources/sidecar/node.exe":              "sidecar/node.exe"
  }
}
```

**目标路径必须是 `worker/`**，因为 Rust 侧 `worker.rs::resolve_worker_path()` 生产分支找的是：

```rust
dir.join("worker").join(exe_name)   // exe同级/worker/
```

路径对不上，装完启动就是「找不到 worker」，界面能开但一发消息就废。

> `resources` 的 key 是相对 **`tauri.conf.json` 所在目录**（`src/tauri`），所以是 `../../resources/...`。

### AOT ≠ 无外置依赖：`e_sqlite3.dll` 必须单独列出

**T-166 的血账。** AOT 把托管代码全打进 exe，但 `SQLitePCLRaw` 的 native 库是外置文件。
`bundle.resources` 漏了它，装完之后 worker 一起来就抛：

```
DbClient: initialization FAILED at dbPath=...\.wishful-work\index.db
error=TypeInitializationException: TypeInitialization_Type_NoTypeAvailable
   at Microsoft.Data.Sqlite.SqliteConnection..ctor(String)
```

报错**一个字都不提少了 dll**，看起来像 trim / AOT / 数据目录问题 —— 我因此白查了两轮目录。

防复发：`build-tauri.mjs` 在构建期做覆盖校验，扫 `resources/worker/` 与
`resources/sidecar/` 下的每个文件，逐个核对是否出现在映射源路径里，漏一个直接 fail：

```
[build:tauri] 失败：bundle.resources 漏了 1 个文件：worker/e_sqlite3.dll
  这些文件不会进安装包，装机后才会以「跑不起来」的形式暴露。
```

**给 `resources/` 加新文件时，必须同步加映射**，否则构建过不去 —— 这是有意的。

---

## 4. 验收怎么验（别只看构建成功）

构建成功 ≠ 装得上 ≠ 跑得起来。三步都要过。

### 4.1 静默安装到临时目录

```powershell
# 装到系统临时目录，别污染仓库
$target = "$env:TEMP\wishful-work-install-test"
& "$PWD\release\WishfulWork_1.0.6_x64-setup.exe" /S "/D=$target"
```

装完**必须亲眼看到这四个文件**：

```
<target>\wishful-work.exe                      10.90 MB
<target>\worker\WishfulClaw.Worker.exe         18.49 MB   ← bundle.resources 生效的证据
<target>\worker\e_sqlite3.dll                   1.89 MB   ← 少了它 DB 起不来（T-166）
<target>\sidecar\runtime.mjs + node.exe        87.4  MB   ← 渠道运行时
```

> **`/D=` 只对全新安装可靠。** 机器上已有安装记录时，NSIS 会沿用注册表里的
> `HKCU\Software\wishfulwork\<产品名>` → `InstallLocation`，静默装完**退出码 0 但装到旧路径**
> （曾经装进源码树内部，还被源码树判据当成 dev）。顺序：卸旧 → 删注册表键 → 再装。

### 4.2 从安装目录启动，查日志三行

```powershell
$env:WISHFULCLAW_DATA_DIR = "<临时数据目录>"
$env:WISHFULCLAW_INSTANCE_KIND = "dev"
& "<target>\wishful-work.exe"
```

日志里必须出现：

```
[main] Wishful Work 1.0.6 启动｜模式: 生产（tauri::is_dev=false，custom-protocol=true）
[worker] spawning worker: <target>\worker\WishfulClaw.Worker.exe --ipc \\.\pipe\...
[worker] worker 就绪
```

三个判据对应三件事：

| 日志 | 说明 |
|---|---|
| `is_dev=false, custom-protocol=true` | 加载的是**内嵌资产**，不是 dev server |
| `spawning worker: <target>\worker\...` | 找到**随包** worker，没回退去源码树找 |
| `worker 就绪` | 管道连上了，不是只启动了个进程 |

### 4.3 2026-11-07 实测读数

```
[main] Wishful Work 1.0.6 启动｜模式: 生产（tauri::is_dev=false，custom-protocol=true）
[worker] spawning worker: ...\install-test\worker\WishfulClaw.Worker.exe --ipc \\.\pipe\wishful-claw-18e5c29c000c90c435ac
[worker] worker pipe 已连接
[worker] worker 就绪
[main] memory role=worker pid=35748 ws=25.0MB managed=6.2MB sessions=0
```

worker ws **25.0 MB**（AOT 版），对比 Debug JIT 的 139~162 MB。界面正常渲染，无白屏。

### 4.4 2026-11-08 完整实测（含 IPC 与渲染，本轮）

上一节只看了日志三行。这一轮用 CDP 真连进去，把「能起」验成「能用」：
按安装布局把 `exe + worker/ + sidecar/` 摆到临时目录，独立 `WISHFULCLAW_DATA_DIR`，
带 `WISHFUL_CLAW_CDP_PORT=9336` 启动。

日志（8 进程，冷启动）：

```
[main] Wishful Work 1.0.6 启动｜模式: 生产（tauri::is_dev=false，custom-protocol=true），项目数据目录: .wishful-work
[worker] spawning worker: ...\install-check\worker\WishfulClaw.Worker.exe --ipc \\.\pipe\wishful-claw-18e60d916fbac9dc5984
[worker] worker pipe 已连接
[worker] worker 就绪
[main] 托盘句柄已建立 / 托盘已创建
[main] 主窗口已创建
[main] memory total ws=526.4MB processes=8
```

CDP 直连读数（`scripts/probes/cdp-eval.mjs --port 9336`）：

| 项 | 实测值 | 判据 |
|---|---|---|
| 页面 URL | `http://tauri.localhost/` | **不是** `127.0.0.1:5273`，说明加载内嵌资产 |
| `document.title` | `Wishful Work` | 打包名生效 |
| `#root` 子节点数 | 3 | React 真挂载，非白屏 |
| 首屏内容 | 「欢迎使用 Wishful Claw」引导页 | 全新库走引导流程，符合预期 |
| `window.api.projectDirName` | `.wishful-work` | 与 dev 的 `.wishful-work-dev` 隔离 |
| `window.api.ping()` | `{ok:true, pid:18740}` | IPC 端到端通，pid 是 worker |
| `settings:get` | 返回 4 个插件配置 | worker 真读到了库 |

冷启动内存分布（`memory total ws=526.4MB`，8 进程）：

| 进程 | WS |
|---|---:|
| main（`wishful-work.exe`） | 50.9 MB |
| renderer | 127.4 MB |
| browser（WebView2） | 132.9 MB |
| gpu-process | 115.2 MB |
| worker（AOT） | **25.0 MB** |
| utility ×3 + crashpad + conhost | 74.9 MB |

**worker 25.0 MB 是 AOT 自包含的标志**。Debug JIT 是 139~162 MB，差 6 倍 ——
装机版走的是源码树之外的独立产物，没退回 `bin/Release`。

安装器产物：`Wishful Work_1.0.6_x64-setup.exe` **33.78 MiB**（当时 `productName` 还带空格；
T-294 之后叫 `WishfulWork_...`）。

### 4.5 2026-11-08 补验：功能链路（发消息 → 回复 → 落库）

4.4 只验到 `ping()` 通。**IPC 通不等于能用** —— T-164 就是在这里收的尾，
结果下一轮发现整个功能链路是断的（见 T-165）。这节补上真正的验收。

```powershell
# 前提：exe + worker/ + sidecar/ 已按安装布局摆在源码树外，
# 启动时带 WISHFUL_CLAW_CDP_PORT=<port>
node scripts/probes/pkg-functional-check.mjs <port>
```

判据三条，缺一不可：

| 判定 | 判据 | 说明 |
|---|---|---|
| 回复出现 | 最后一个 `[data-message-id]` 节点含预期文本 | 别用全 body 匹配，分不清谁说的 |
| 消息落库 | 消息数增量 > 0 | 直接读 `index.db`，不信前端状态 |
| 后端建会话 | worker `sessions > 0` | `sessionCount` 来自 T-039 观测通道 |

实测输出（3 秒拿到回复）：

```
回复出现      ✅
消息落库      ✅ +2 条
后端建会话    ✅ sessions=1
消息节点      13 条（渲染层）

✅ 打包版功能链路通：发消息 → 模型回复 → 落库 → 后端建会话
```

#### 三个会让这步假失败的坑

**① exe 必须在源码树外。** `WishfulClawDataDir` 的源码树判据会让树内的 exe 永远判成
`is_dev=true`，那样验的不是装机路径。

**② 继承来的 `WISHFULCLAW_DATA_DIR` 要看清落点。** T-165 之后壳会主动改写
（见 T-165），stderr 会有一行 `[shell] 数据目录被继承到正式库 …，改写为 …`。
看到这行是**正常**的；没这行也没事（说明本来就没污染）。但要确认 worker 的日志里
`dbPath=` 与壳的目录一致 —— 两边分叉时，`db/initialize` 只会回一句
`TypeInitialization_Type_NoTypeAvailable`，跟目录毫无关系，极易误判成 AOT 问题。

**③ 探针选择器。** `[class*="message"]` 在本仓渲染层只命中 1 个 SVG
（`className` 是 `SVGAnimatedString`），正确选择器是 `[data-message-id]`。


---

## 5. NSIS 下载超时的绕法

**症状**：

```
Downloading https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip
failed to bundle project: `timeout: global`
```

**原因**：Tauri 首次打包要从 GitHub 拉 NSIS 和 `nsis_tauri_utils.dll`，国内网络容易超时。GitHub 本身能连通（HEAD 返回 200），是下载慢。

**绕法**：手动下 zip 塞进 `%LOCALAPPDATA%\tauri\NSIS`。

```powershell
$zip = "$env:TEMP\nsis-3.13.zip"
Invoke-WebRequest "https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip" -OutFile $zip
$root = "$env:LOCALAPPDATA\tauri\NSIS"
Expand-Archive $zip -DestinationPath $root -Force
# ⚠️ zip 里多一层 nsis-3.13/，要摊平到根，否则 tauri 报 "missing some files"
Get-ChildItem "$root\nsis-3.13" -Force | Move-Item -Destination $root -Force
Remove-Item "$root\nsis-3.13" -Recurse -Force
```

摊平后根目录下应该直接能看到 `makensis.exe`。

> 摊平后第一次跑仍会打印 `Warn NSIS directory is missing some files. Recreating it.` 然后重新下载 —— **这是正常的**，它要补 `nsis_tauri_utils.dll`。补完就过了，不用再管。

---

## 6. 已知未做（诚实记账）

| 项 | 状态 |
|---|---|
| 代码签名 | ❌ 未做。安装时 SmartScreen 会警告「未知发布者」 |
| 自动更新 | ❌ 未做。Rust 壳零 `updater` 代码，`tauri-plugin-updater` 未引入 |
| 多实例策略 | ⚠️ 单实例锁按 `data_dir` 区分。装出来的版本和 dev 壳用不同数据目录时可以并存 |
| 4 个辅助窗口 | ❌ T-072 未做。产物早编进 `dist-renderer`，缺宿主（见 `tauri-missing-channels.md`） |
| 卸载残留 | ⚠️ 卸载器不删 `%USERPROFILE%\.wishful-work` 数据目录（设计如此，但要知道） |

---

## 7. 故障速查

| 现象 | 原因 | 解法 |
|---|---|---|
| `Cannot find module 'D:\claw\scripts\...'` | `beforeBuildCommand` 路径基准错 | 改成 `node ../scripts/...` |
| `release 构建缺 custom-protocol feature` | 没传 feature | `tauri build -- --features custom-protocol` |
| `no method named open_devtools` | release 不带 devtools feature | 用 `#[cfg(feature = "devtools")]` 包起来 |
| `failed to bundle: timeout: global` | NSIS 下载超时 | 手动塞 `%LOCALAPPDATA%\tauri\NSIS`（§5） |
| 装完启动能开界面，一发消息就废 | worker 没进包 | 查 `<安装目录>\worker\` 有没有 exe；查 `bundle.resources` 目标路径 |
| 界面正常但 `DB initialization failed: TypeInitialization_Type_NoTypeAvailable` | `<安装目录>\worker\` 缺 `e_sqlite3.dll`（AOT 的 native 库不外置进 exe） | 对照构建机 `resources/worker/` 列产物；`bundle.resources` 补映射（§3） |
| `/S` 装完退出码 0，目标目录却没出现 | 沿用注册表旧 `InstallLocation` | 卸旧 → 删 `HKCU\Software\wishfulwork` → 重装（§4.1） |
| 装完白屏 | 缺 `custom-protocol`，去连 devUrl 了 | 查日志 `is_dev` 是不是 `false` |
| `cargo build` 报文件占用 | 运行中的 exe 锁住了 | 默认已用 `CARGO_TARGET_DIR` 绕开；或先停 dev 壳 |
| 构建成功但 exe 只有 19 MB（旧数据） | 前端带了 sourcemap | 用 `build:frontend:tauri` 别用 `:map` |
