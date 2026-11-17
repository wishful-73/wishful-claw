# wishful-work

**WishfulClaw 的完整项目副本 + Tauri 换壳线。** 这不是一个只有壳子的仓库 —— 前端（`src/renderer`）、Rust 壳（`src/tauri`）、C# 运行时（`src/runtime`）、测试（`tests`）、构建脚本全在，`npm install` 之后能独立构建、独立跑起来。

> 产品定位与功能说明见 [README.product.md](./README.product.md)（就是主仓那份 README 原文）。

## 为什么单独一个仓库

主仓 `wishful-73/wishful-claw` 只跑 Electron 一条线。换壳尝试如果留在主仓里，代价是三样都脏：

- `npm run dev` / `build` / `dist` 的每一次都要绕开 Rust 目录；
- Rust 壳要拉 3.6 GB 的 `target/`、要装 Rust 工具链，`git status` 永远是花的；
- 任何一次误改都可能动到生产构建 —— 而生产构建是这个项目的命。

2026-11-04 老大定：**新建私有仓 `wishful-work`，把完整项目 + 所有换壳尝试放进来，主仓把 Tauri 相关删掉。** 三套打包方式（Electron / Tauri，以及已否决的 Avalonia 存档）互不影响。

## 仓里有什么

| 路径 | 是什么 |
|---|---|
| `src/main/` `src/preload/` `src/renderer/` | Electron 主进程 / 预加载 / React 渲染层 |
| `src/runtime/` | C# agent 运行时（`WishfulClaw.Agent` / `Worker` / `Contracts` / `Core` …） |
| `src/shared/` | 前后端共用类型与常量 |
| `tests/` | 测试套件（TS 与 C# 两套） |
| `src/tauri/` | **完整 Rust 壳（Tauri 2）**：多窗口、反向请求、worker 拉起、renderer 注入 shim |
| ~~`experiments/`~~ | **2026-11-17 退役**：换壳原型（`tauri-shell` / `avalonia-shell`）源码已删。结论与实测数据见 [S-306](docs/archive/main-repo/S-306-tauri-shell.md) 与 [S-295](docs/archive/main-repo/plans/iter-v3-5/requirements/S-295.md) |
| `docs/` | 全部需求与迭代文档（本仓 `T-xxx`；主仓历史在 `docs/archive/`） |
| `scripts/` | 构建、测试、打包、发布脚本 |

## 怎么跑

三条路，互不冲突。

### 1. Electron（生产形态，与主仓同源）

```powershell
npm install                       # 首次
npm run dev:full                  # 编 C# worker + electron-vite dev
```

### 2. Tauri 壳

```powershell
npm install
npm run dev:full                  # C# worker + 前端 dev server + Rust 壳，一条命令拉起
```

`dev:full` 会**复用 5273 上已经在跑的前端服务**，没跑才自己起一个 —— 任何时刻只允许一个前端服务，避免两份渲染层各自占内存。首次运行 `cargo` 会拉很久的依赖。

单独跑壳：

```powershell
cd src/tauri
cargo run                         # tauri.conf.json 里 devUrl = http://127.0.0.1:5173
```

### 3. 只跑前端

```powershell
npx vite --config electron.vite.config.ts
```

## 换壳进度（2026-11-04 快照）

**方向可行、无阻断项**，但**没产品化**，也没做完端到端验收。

已经验过的六项（2026-11-03）：多 webview 独立导航 / eval / IPC / 增删、React HMR 零重写、壳体积 3.26 MB、内存空窗 292~347 MB、迁移清单。**一个硬结论**：浮层必须用原生窗口，HTML 浮层会被 WebView2 整块遮住（该解法现由 `src/tauri/src/overlay_window.rs` 实现；取证原型 `experiments/tauri-shell/` 已于 2026-11-17 退役删除）。

收益口径要认清：

- **赚** 体积（Electron 安装包 108.5 MB → 30 MB 级）+ React 零重写 + 省掉 Electron 主进程 219.9 MB；
- **赔** 输入注入（robotjs）、截图（desktopCapturer）、发布更新链，全要 Rust 重写；
- **不赚不赔** 内存 —— WebView2 那 ~293 MB 是三家共付的硬成本，换壳治不了主仓那个 2 GB 的老账。

详细数据在 `docs/plans/` 下的 S-295 / S-306 文档里（本仓带了一套完整 `docs/`）。

## 与主仓的关系

**同源、不同步。** 本仓是 2026-11-04 从主仓 `98687742`（v1.0.5 之后）的完整快照 + Tauri 线合体，之后两条线各自演进：

- 主仓继续做 Electron 生产版（版本号、发布、官网）；
- 本仓做换壳验证。

要同步主仓的某个修复过来，用 `git diff` / cherry-pick 手工搬，**不要**指望自动同步 —— 两边的 `package.json` 脚本、`.gitignore`、`docs/` 已经分叉。

## 硬约束

1. **不碰主仓**：主仓的 Electron 生产构建、`package.json` 的 `build` / `dist` / `pack`、版本号、生产数据目录（`~/.wishful-claw`），一律不动。
2. **构建产物不入库**：`node_modules/`、`release/`、`target/`、`gen/schemas/`、`bin/`、`obj/` 都在 `.gitignore` 里。
3. **私有仓**：里面是探索中的东西，不是成品。

## 沿革

| 日期 | 事件 |
|---|---|
| 2026-11-03 14:50 | 主仓登记 S-306（Tauri 尝试） |
| 2026-11-03 15:59 | Avalonia 出局，Tauri 成唯一主线 |
| 2026-11-04 13:41 | P0-1 代码落地，端到端验收没做完 |
| 2026-11-04 13:46 | 老大叫停推进 |
| 2026-11-04 15:0x | 首次移交（只搬了壳，**不合格**） |
| 2026-11-04 15:2x | 重建为**完整项目**：主仓全量源码 + 壳，主仓已删 Tauri 目录 |
| 2026-11-04 17:1x | Rust 壳从仓库根挪到 `src/tauri/`（与 `src/main` `src/renderer` `src/runtime` 平级），`worker.rs` / `vite.renderer.config.mts` 的仓库根改为上溯两级 |
| 2026-11-04 17:2x | 编号体系与主仓隔离：本仓迭代 `w3-iter-{M}`、需求 `T-{NNN}`（Tauri 的 T，**固定三位补零**，从 `T-001` 起），主仓的 `v3-iter-*` / `S-*` 不再续写。规则见 `docs/iteration-naming.md` |
| 2026-11-09 10:3x | **迭代命名定型 `t3-iter-{M}`**：分支 `dev/t3-iter-{M}`、目录 `docs/plans/t3-iter-{M}/`、进度 `docs/progress/t3-iter-{M}.md` 三处同名，只差一层 `dev/`。旧 `dev/w3-iter-*` + `iter-w3-*` 已 `git mv` 改名，全仓引用一次性替换（40 个文件），无死链 |
