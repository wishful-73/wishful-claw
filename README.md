# wishful-work

WishfulClaw 的**换壳与桌面框架尝试**。与主仓 `wishful-73/wishful-claw` 完全隔离，不参与主仓的构建、类型检查与测试。

## 为什么单独一个仓库

这些尝试**不影响也不该影响**主仓的日常开发：主仓的 `electron-vite dev` / `build` / `dist` 一行都不能被拖累，而 Rust 壳要拉 3.6 GB 的 `target/`、要装 Rust 工具链，放在同一个仓里只会让每次 `git status` 和 CI 都变脏。

2026-11-04 老大定的处置：**先搬出来独立成私有仓，主仓把 Tauri 相关尝试删掉。**

## 目录

| 目录 | 是什么 | 状态 |
|---|---|---|
| `shell-tauri/` | **完整 Rust 壳**（Tauri 2）。多窗口、反向请求、worker 拉起、renderer 注入 shim 全在这 | 可运行，未产品化 |
| `experiments/tauri-shell/` | 最早的**样张**：多 webview / HMR / 浮层 airspace 六项验证 | 验收完成，留作证据 |
| `docs/S-306-tauri-shell.md` | 需求登记与全部实测数据（523 行） | 存档 |

## 路线结论（2026-11-03 定）

- **Tauri 是换壳方向的唯一主线**，Avalonia 全线路（含 A′）已否决 —— 理由不是「微软贪心」，是横向对比：UI 878 文件 / 15.2 万行要重写，7 类生态无等价物，还要背 XAML/C# + React/TS 双栈维护，而内存维度两边打平。
- 收益口径要认清：**赚**体积（108.5 MB → 30 MB 级）+ React 零重写 + 省掉 Electron 主进程 219.9 MB；**赔**输入注入（robotjs）、截图（desktopCapturer）、发布更新链全要 Rust 重写；**内存一项不赚不赔**（WebView2 ~293 MB 是三家共付的硬成本，换壳治不了 S-247 那 2 GB）。

## 怎么跑

`shell-tauri` 的前端复用主仓的 renderer，**开发时需要主仓在 5173 上起着**：

```powershell
# 主仓（D:\claw\wishful-claw）
npm run dev:renderer      # 或 electron-vite dev 的 renderer 部分

# 本仓
cd shell-tauri
cargo run                 # 首次会拉依赖，很久
```

`tauri.conf.json` 里 `devUrl` 指向 `http://127.0.0.1:5173`。

> `scripts/dev-tauri.mjs` 是当时的一键启动（worker + 前端 + 壳）。它是**从主仓搬来的原样版本**，脚本里 `REPO` 解析的是「本文件上一级目录」，也就是说它当初假设自己躺在主仓里、`shell-tauri/` 就在旁边。在本仓直接用会因为找不到 `src/runtime` 而失败 —— 要么把它放回主仓的 `scripts/`，要么自己改 `REPO` 那一行。留在这里是为了不丢。

## 硬约束

1. **不碰主仓**：主仓的 `package.json` 的 `build` / `dist` / `pack`、Electron 生产构建、版本号、生产数据目录，一律不动。
2. **构建产物不入库**：`target/`、`node_modules/`、`dist-renderer/`、`bin/`、`obj/` 都在 `.gitignore` 里。
3. **私有仓**：里面是探索中的东西，不是成品。

## 沿革

- 2026-11-03 14:50 主仓登记 S-306（Tauri 尝试）
- 2026-11-03 15:59 Avalonia 出局，Tauri 成唯一主线
- 2026-11-04 13:41 P0-1 代码落地，端到端验收没做完
- 2026-11-04 13:46 老大叫停推进
- 2026-11-04 15:0x 移交到本仓，主仓删除对应目录
