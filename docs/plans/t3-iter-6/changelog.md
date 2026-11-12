# t3-iter-6 变更日志

> 本迭代从 2026-11-12 起。此前的日志在 [`../t3-iter-5/changelog.md`](../t3-iter-5/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

## 13:45 T-300 产品版本改本仓独立序列：`1.0.7` → `2.0.0`

兄弟口径："本仓不跟着主仓的版本号走了，改成 2.0.0。"

跟主仓 `1.0.{N}` 有三条坏处，都不是小毛病：**撞车**（历史上 `1.0.6` 就撞主仓 `dev/v3-iter-6`，两仓都装自己的包，看号分不清）、**语义错位**（主仓那是「官方发布号」，本仓从不发布）、**升级判断失效**（更新检查比版本号，同号时永远算不出「有没有新版」）。

改的五处 + 三处口径文档，逐条列在 [`requirements/T-300.md`](requirements/T-300.md)。
递增规则定死：**迭代收尾 `PATCH +1`**，壳换代或破坏性变更才动 `MINOR`，主仓涨多少与本仓无关。

**没动的**：`build-tauri.mjs` 注释里的 `Wishful Work_1.0.6_x64-setup.exe`（T-295/T-296 的现场举例，改了失真）、所有历史快照文档、`updater/tests.rs` 的 `snapshot_json("1.0.6")`（测试入参不是版本常量）。

**验证**：`check-version` → 四处一致 `2.0.0`；`ci:checks` 全绿。

## 12:20 开迭代

base = t3-iter-5 收尾提交（`v1.0.7`），分支 `dev/t3-iter-6`，新增需求从 T-300 起。

接手 6 条（T-248 / T-297 / T-299 / T-284 / T-271 / T-265），顺位见 plan §三：
先把最确定的 T-299 清掉，再收口 T-297 的四个裁定点，然后才动 T-248 的代码。

### 上一迭代的尾巴：推送已补上

t3-iter-5 收尾时 `main` 合并（`885f798`）和 tag（`work-auth-restore-20261112`）本地都完成了，但推送当时失败：直连 `Connection was reset`、代理 `127.0.0.1:7897` 未监听。

13:53 自己拉起 Clash Verge（`C:\Program Files\Clash Verge\clash-verge.exe`，PID 27656 + `verge-mihomo` 12848）后补推成功：

- `refs/heads/main` = `885f798`
- `refs/tags/work-auth-restore-20261112` = `63545a4`（annotated tag 对象）
- `main` 与 `origin/main` 已同步，`main_ahead=0`

**教训**：代理没开就自己开 —— `Start-Process` 起来、等 10 秒、`Get-NetTCPConnection` 确认 7897 在听，再推。先前「推不上去 → 记成待办等兄弟」是偷懒，不是没办法。
