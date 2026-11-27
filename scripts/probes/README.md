# scripts/probes —— 仍被门禁调用的量具

这个目录在公开仓里**只保留两件东西**：`ipc-gap-scan.mjs`（量具）和 `ipc-gap-verify.mjs`（量具的自检）。
其余文件留在开发机磁盘上，不入库 —— 见文末「为什么只剩这两件」。

## 保留的两个

| 脚本 | 用途 |
|---|---|
| `ipc-gap-scan.mjs` | **覆盖口径**：算「壳侧已实现」对 `MESSAGEPACK_INVOKE_CHANNELS` 分母的缺口 |
| `ipc-gap-verify.mjs` | 上一行的**自检**：固定答案 + 算术自洽，量具坏了先报错。已进 `npm test`（`scripts/run-tests.mjs` 里的「守卫:IPC量具自检」） |

```powershell
node scripts/probes/ipc-gap-scan.mjs      # 人读
node scripts/probes/ipc-gap-scan.mjs --json
node scripts/probes/ipc-gap-verify.mjs    # 自检，期望 24 通过 / 0 失败
```

两者都只读源码、不连运行中的壳，所以能在 CI 里跑。

## 为什么只剩这两件

探针的价值在「当时那台机器、那个壳、那一次事故」，换了壳之后大部分判据已经没有对端可连：

- `cdp-*.mjs` / `pane-*.js` / `heap-*` / `native-*` / `dom-*` 这一大票都靠 CDP 端口连**外壳进程**做堆与 DOM 归因，
  测的是旧壳那套多 webview 进程模型；新壳（Tauri）没有 Chromium 远程调试端点，这些量具跑不起来，留着只会误导。
- `main-repo-*` / `sync-*` / `bug-audit` / `shared-diff` 这一组是**跨树对账**脚本，比对目标硬编码在别的检出目录上，
  结论只对当时那两块磁盘成立，不属于可分发的工程。
- 剩下的一次性探针（`t410b-*`、`probe-t472-*` 之类）都是单次事故的重放脚本，事故已闭环。

要复跑它们，从 git 历史里翻（`git log --diff-filter=D -- scripts/probes`），或者在本机磁盘上直接跑 —— 文件都还在。
