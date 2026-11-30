# t3-iter-12：插件契约面收口 + 运行时按需

- 状态：**✅ 已收尾，已合并 main**（2026-11-27 开，2026-11-30 收尾）
- 版本：`2.0.8`
- Tag: `work-contract-runtime-20261130`
- Commit: 合并 `--no-ff`，见 tag
- 分支：**`dev/t3-iter-12`**（从 `main` 的 `6a18978` 切出 = t3-iter-11 收尾 merge；已合并，可删）
- Plan: [`docs/plans/t3-iter-12/plan.md`](../plans/t3-iter-12/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-12/changelog.md)
- 需求编号：**T-522 起**（T-522 ~ T-530，九条）
- 迭代定位：**用户自己装的插件要真能落在界面上、真能存住，同时把「装完就吃 87 MB 的 node」这一笔账改掉。**

## 为什么开这个迭代

t3-iter-11 解决了「插件能装载、能跑、能回话」，但装完之后仍然是空的：座位没渲染、`agent/*` 事件从来不响、`configForms` 写进去刷新就丢。这三条（T-495 / T-496 / T-497）11-26 就登记了，一条都没动。

中途老大插了两条主线：**先量内存再优化**（T-522 / T-523），以及**安装包别背 node**（T-526，从 T-520 接手）。后者一路长出了 PowerShell 7 运行时（T-527）、下载层重试续传（T-528）、Agent 侧 shell 注入（T-529）——它们共用同一套「下载 + 校验 + 解压 + 版本记录」基建。

## 本迭代单据（九条）

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-522](../plans/t3-iter-12/requirements/T-522.md) | 内存：可复现的测量口径 + 首轮归因 | 🔧 工具已落地，归因已出；**优化本身未动**，移交下一轮 |
| [T-523](../plans/t3-iter-12/requirements/T-523.md) | 内存可动项清算：钱花在哪、哪几块真能省 | 📋 结论已出（满打满算 50 MB 量级），**待拍板后动手** |
| [T-524](../plans/t3-iter-12/requirements/T-524.md) | 壁纸在场时顶部吸附卡是一条不透明白带 | ✅ 已验收（降到 25% 后过目通过） |
| [T-525](../plans/t3-iter-12/requirements/T-525.md) | 壁纸在场时常规消息流仍是实底（半透规则挂错门） | ✅ 已验收 |
| [T-526](../plans/t3-iter-12/requirements/T-526.md) | Node.js 按需下载：安装包不再背 87 MB，用到才取 | ✅ 验收通过（setup 87.4 MB → 15.80 MiB，真下载实测 v26.13.1） |
| [T-527](../plans/t3-iter-12/requirements/T-527.md) | Shell 设置入口统一 + PowerShell 7 运行时 | 刀 1–5 落地，真壳安装成功；卸载 / 打开目录待点验 |
| [T-528](../plans/t3-iter-12/requirements/T-528.md) | 运行时大包下载断了就从头再来 → 重试 + 断点续传 | ✅ 刀 1–3 落地并真网实测；剩卸载与「打开目录」待点验 |
| [T-529](../plans/t3-iter-12/requirements/T-529.md) | 选了 pwsh 只有终端变、Agent 的 Bash 永远 5.1（`WISHFUL_SHELL` 从未注入） | ✅ 已验收（老大实机确认 Agent 侧用上 pwsh） |
| [T-530](../plans/t3-iter-12/requirements/T-530.md) | 市场更新自己失败并回滚：`dsh.profile.bundles` 留着悬空条目，同步器只加不减 | ✅ 已验收（老大点市场更新通过） |
| [T-531](../plans/t3-iter-12/requirements/T-531.md) | 兔装树 `release/sidecar/node.exe` 是上一版残留：T-526 的「不再随包」只对安装包成立 | ✅ 已修（收尾出包时撞出来；`sidecar/` 98.03 → 10.59 MB） |

## 交付要点

- **座位**：`registry.ts` 的 `SLOTS` 12 → 20，`settings.section.icon` / `conversation.composer.dock` / `conversation.input.dock` / `conversation.input.model.label` / `conversation.session.header.utilities` / `settings.plugin.item` / 会话行内与右键动作 逐个挂到真实落点；有意不做的八个座位进 `DELIBERATELY_UNPROVIDED_SLOTS`，不再以「座位未实现」的 warn 冒充欠账。
- **壁纸穿透**：根因不是比例，是**门挂错插件** —— 五组半透规则全挂 `body[data-we-wallpaper]`（wallpaper-engine 的私有标记），而现用壁纸来自 `dsh-boot-suite`，实测一条 `data-we-*` 都没有、命中率 0，T-485 与 T-524 那两次修从来没生效过。改成 `lib/theme/wallpaper-presence.ts` 用 1×1 探针求值 `--dsw-alias-bg-base` 的 alpha，写 `body[data-wc-wallpaper]`，不认插件名；旧选择器保留。
- **运行时按需**：node 摘包（`installer.nsi` 安装段 `Delete "$INSTDIR\sidecar\node.exe"` 清老残留）、运行时准备服务（下载 + SHA256 + 解压 + 版本记录 + 取消/重试）、市场与渠道两处触发点、设置 → 运行与性能 的检查更新；同一套基建长出 pwsh 运行时。
- **下载层**：断点续传 + 指数退避重试；`verify_download()` 抽出单测 —— 摘要不符时两个摘要都进错误文案且 `.part` 先删（否则半截包下次被当「已下载」续传）。

## 门禁

| 项 | 结果 |
|---|---|
| `npm run typecheck`（三段） | 0 错 |
| `npm run ci:checks` | **130/130**（2.0.7 基线 129，本轮新增 1 条测试；含 `test:rust` 23.3s） |
| 版本守卫 | 五处一致 **2.0.8**（含前端产物 `dist-renderer/app-version.ts`） |
| 出包 | `release/WishfulWork-2.0.8-x64-setup.exe` **15.82 MB**（2.0.7 为 37.65 MB） |
| 免装树 | `release/sidecar/` **10.59 MB**，全树 node.exe 反查为空（T-531） |

## 移交下一轮

- **T-522 / T-523**：测量口径与归因已成，优化未动。T-523 §一 的结论是「没有白白漏掉的大块」，动之前要先认「收益 50 MB 量级、且有观感风险」这笔账。
- **T-527 / T-528 的两个按钮**：卸载与「打开目录」待真壳点验。- **人眼验收总账**：`docs/manual-verification.md` 里 2.0.7 那批仍待老大统一过。
