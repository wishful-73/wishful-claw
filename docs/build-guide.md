# 构建与打包

> 2.0 起壳是 **Tauri 2**，本文只回答「怎么在本机把东西编出来」。
> 「怎么发版、往哪上传、清单长什么样」见 [release-workflow.md](release-workflow.md)。
> 目录职责见 [project-structure.md](project-structure.md)。

## 工具链

| 层 | 干什么 | 入口 |
|---|---|---|
| Rust 壳 | 窗口 / 菜单 / 托盘 / 更新 / 桥接 | `src/tauri/`（Cargo 默认落 `src/tauri/target`） |
| 渲染层 | React 19 前端 | `scripts/build-frontend-tauri.mjs` |
| Node Sidecar | 宿主能力（渠道 / SSH / MCP / 终端 / 扩展） | `scripts/build-sidecar.mjs`（esbuild 打成一个 `.mjs`） |
| .NET Worker | Agent 本体（Native AOT，发布时精简） | `scripts/publish-aot-worker.mjs` |

## 常用命令

| 命令 | 用途 |
|---|---|
| `npm run dev:full` | 起开发实例（改代码热更）；`npm run dev:stop` 收工 |
| `npm run build:frontend:tauri` | 只编渲染层（`--sourcemap` 版带映射） |
| `npm run build:worker` | `dotnet build` 整个 sln（调试用） |
| `npm run build:worker:prod` | AOT 发布 Worker（装包前必须跑，见下） |
| `npm run build:rust` | 只编壳（`scripts/cargo-sandbox.mjs build`） |
| `npm run build:tauri` | 壳 + 资源归集，**不出安装包** |
| `npm run build:tauri:bundle` | **出安装包**（唯一发版入口） |
| `npm run build:tauri:nsis` | 只重打安装器（快路径，见下） |

## 打包

一条命令：

```bash
npm run build:tauri:bundle
```

它依次做：AOT Worker → 渲染层 → sidecar → `tauri build` → NSIS → 归集到仓根 `release/`。

**产物（2026-11-28 真机实测，2.0.7）**

| 文件 | 大小 |
|---|---|
| `WishfulClaw-2.0.7-x64-setup.exe` | 37.07 MB |
| `WishfulClaw-2.0.7-x64-setup.exe.blockmap` | 68 KB（差分块表，1880 块；**必须随包上传**，缺了客户端静默退全量） |
| `latest.yml` | 388 B（`files[0].url` 是**相对文件名**，`size` + `sha512` 与产物逐字节一致） |
| `wishful-claw.exe` | 13.52 MB |
| `sidecar/` | 98.03 MB（含 `node.exe` 与 node-pty 原生载荷） |
| `worker/` | 21.10 MB |
| `es/` | 0.25 MB |

`release/` 里不属于本次构建的旧安装包（连同 `.sig` / `.blockmap`）会被清掉 —— 判据收在归集入口，避免「名字很像、内容却是上一版」的包被一起拷走。

> ⚠️ 块表自己是**本次产物**，却曾经被这条规则自己删掉（2026-11-28 实测）：白名单只认 `.exe` 名单，块表不在其中。现象是 `release/` 里没有块表，而客户端只是安静地退全量。修法是把 `blockMapName` 加进白名单 —— 改这段时别只看 `.exe`。

### `--nsis-only` 的前置条件

它复用上一次的产物、只重跑 makensis（实测 84 秒，对比完整构建 4m39s 的 Rust 阶段），**但要求先完整跑过一次 `build:tauri:bundle`**：它读的是 `src/tauri/target/release/nsis/x64/{installer.nsi,SimpChinese.nsh}`，这个工作目录只有 bundle 过程才会生成。

改了源码或版本号请老实跑 `:bundle` —— `--nsis-only` 打出来的包**不含任何源码改动**，脚本自己会念一遍这句话。

## 常见问题

**Q: AOT 编译报缺 `cl.exe` / `link.exe`**
装 .NET SDK 时勾「使用 C++ 的桌面开发」（MSVC 生成工具）。AOT 需要本机有完整 MSVC 工具链，不是只有 SDK。

**Q: 打出来的包运行报 `MODULE_NOT_FOUND`**
先看 sidecar 自检：构建脚本会校验「外部依赖只有 `node-pty`」。若新依赖有动态 `require` 子路径或原生二进制，要在 `build-sidecar.mjs` 里显式处理，别指望 esbuild 自动收。

**Q: 包能装但找不到 Worker**
`build:tauri:bundle` 会检查 AOT 产物是否就位。手工跑 `pack` 之类的旧路径不会重编 Worker —— 2.0 里没有那条路径了，统一走 `:bundle`。

**Q: 归集时提示 `release/xxx` 正被占用**
`release/` 里跑着的实例还开着。先关掉再从 `release/` 启动的进程 —— 脚本不替你杀进程。

**Q: 打包很慢 / `target` 占了几十 GB**
Cargo 的增量目录才是大头，不在 `release/`。`npm run clean:target` 可以收拾历史分叉（构建正在进行时它会拒绝执行）。
