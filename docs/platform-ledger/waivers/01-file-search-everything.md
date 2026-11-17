# W01 文件搜索（Everything / `es.exe`）

| 项 | 内容 |
|---|---|
| 结论 | **不适用（Windows 专有）** |
| 理由 | Everything 是 Windows 平台的第三方索引器，mac / linux 没有等价物。我们的实现不是「调一个搜索 API」，而是**整套绑死在它上面**：自动探测 `everything.exe` 路径、手选时校验文件名必须是 `everything` / `everything64`、取数靠 `es.exe` 子进程 + 超时 + 失败分类 + 结果计数解析 |
| 证据 | `launcher/config.rs:everything_exe_path`、`launcher/es/run.rs`、`launcher/mod.rs` 的 `launcher:get-everything-status` / `detect-everything` / `pick-everything-exe` 五条通道、`launcher/icons.rs`（结果图标） |
| 若要支持 | 目标平台**另立「文件搜索」需求**，用平台原生检索（mac `NSMetadataQuery` / `mdfind`，linux `locate`/`tracker`），**不复用**这套实现，也不做「能跑就行」的兼容层 |
| 裁定 | **待老大确认**（首版登记，未裁定） |
| 日期 | 2026-11-17 |

## 变更史

- 2026-11-17 首版：由 `docs/platform-ledger/` 建立时盘点入库。
