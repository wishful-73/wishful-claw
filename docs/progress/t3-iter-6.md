# t3-iter-6：插件体系落地 + 结转清算

- 状态：**✅ 已完成，已合并 main**（2026-11-12 开，2026-11-16 收尾）
- 版本：`2.0.1`（本仓自持版本序列，不再跟主仓 `1.0.x`）
- Tag: `work-plugin-foundation-20261116`
- Commit: `d4328b7`（merge --no-ff）
- 分支：**`dev/t3-iter-6`**（已合并，可删）
- Plan: [`docs/plans/t3-iter-6/plan.md`](../plans/t3-iter-6/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-6/changelog.md)
- 需求编号：**T-300 起**
- 迭代定位：**先把裁定收口，再落地代码。**

## 接手清单（单留在原目录）

| 编号 | 一句话 | 卡在哪 |
|---|---|---|
| [T-248](../plans/t3-iter-3/requirements/T-248.md) | dsh 插件接入（Cordis ABI shim） | 判定实验已过，等裁定「先接哪批插件」 |
| [T-297](../plans/t3-iter-5/requirements/T-297.md) | 工具插件运行时体系（含 dsh 插件市场） | 四个裁定点待拍板 |
| [T-299](../plans/t3-iter-5/requirements/T-299.md) | `SshListConnections` 字段错位 | 两处待拍板（改 C# 读法 / 改 sidecar 序列化） |
| [T-284](../plans/t3-iter-3/requirements/T-284.md) | 执行中弹 cmd 黑窗 | 缺装机确认 |
| [T-271](../plans/t3-iter-3/requirements/T-271.md) | 首次 Ctrl+V 无反应 | 卡手测，需三条测量数据 |
| [T-265](../plans/t3-iter-3/requirements/T-265.md) | 浏览器回执 6 项 | 已修待复核 |

## 本迭代新增需求

| 编号 | 一句话 | 状态 |
|---|---|---|
| [T-300](../plans/t3-iter-6/requirements/T-300.md) | 产品版本改本仓独立序列（`1.0.7` → `2.0.0`） | ✅ 完成（`577ef85`） |
| [T-301](../plans/t3-iter-6/requirements/T-301.md) | 安装流程按「首装 / 更新」分流：更新只点一次完成 | ✅ 已实施 · 待装机验收（2026-11-13 补修两个阻断打包的缺陷，见 T-310 §9.5） |
| [T-302](../plans/t3-iter-6/requirements/T-302.md) | SSH 执行把本地 `workingFolder` 当远端目录，远端命令整条失败 | 📝 已登记 · 待实施（两处待拍板，见单 §4.5） |
| [T-303](../plans/t3-iter-6/requirements/T-303.md) | SSH 执行不发 `ssh:exec-output`，常驻终端看不到过程 | 📝 已登记 · 待实施（发送端为零，修复面 3 行） |
| [T-304](../plans/t3-iter-6/requirements/T-304.md) | `terminal:start` 把 shell 存活当命令状态，同一命令第二次跑不起来 | 📝 已登记 · 待实施（已实测复现，三处待拍板） |
| [T-310](../plans/t3-iter-6/requirements/T-310.md) | 安装器视觉：品牌位图 + 模板接线 + 版本号门禁 | ✅ 已实施 · **2026-11-13 09:54 返工**（位图重绘 + 底部署名；MUI2 无字体开关，见单 §10.3） |
| [T-311](../plans/t3-iter-6/requirements/T-311.md) | 内嵌浏览器被站点判「使用环境异常」：UA 去 Edg 标记 | 🔧 已实施 · 待真机验收 |
| [T-312](../plans/t3-iter-6/requirements/T-312.md) | 协议标签漏进正文：工具调用被吞、agent loop 静默终止 | ✅ 已修 · 真机待验（2026-11-13 补修 DSML 包裹形态，C# 96 + TS 35 断言） |
| [T-313](../plans/t3-iter-6/requirements/T-313.md) | NSIS 模板是渲染产物收仓，重构路径即失配 | 🔧 方案 B 已实施 · 待换机验收（门禁拦住写死路径；反向验证抓出「报错但 exit 0」并修掉） |
| [T-314](../plans/t3-iter-6/requirements/T-314.md) | MUI2 没有字体宏，安装器字体只能自绘 | 🔍 已定性 · 不做（T-315 绕开） |
| [T-315](../plans/t3-iter-6/requirements/T-315.md) | 安装器三页完全自绘（NsDialogs + GDI+） | 🔧 已实施 · 待真机验收 |
| [T-316](../plans/t3-iter-6/requirements/T-316.md) | `nsis/utils.nsh` 是过期副本，还被拷进全局 Include | ✅ 已修 |
| [T-317](../plans/t3-iter-6/requirements/T-317.md) | 安装器 600×500 收口 + 「正在运行」恒误报 | ✅ 已修 |
| [T-318](../plans/t3-iter-6/requirements/T-318.md) | 安装器首屏：文字失真（字画进位图）+ 安装位置要常显 | ✅ 已修（字改系统 label；去掉二级步骤，改「更改位置」文字按钮） |
| [T-319](../plans/t3-iter-6/requirements/T-319.md) | 进度页百分比从不推进：没人写 `Stage`/`ExtractProgress`，DLL 却在读 | ✅ 已修（改读 stock `PBM_GETPOS`；全程 7–8 s） |
| [T-320](../plans/t3-iter-6/requirements/T-320.md) | 路径输入框：浅灰圆角框里嵌一块纯白方角 | ✅ 已修（Edit 背景跟框同色 + `EM_SETBKGNDCOLOR`） |
| [T-321](../plans/t3-iter-6/requirements/T-321.md) | 左上角白块盖住圆角：MUI header 位图控件 id=1046 没人管 | ✅ 已修（补进 `stockControls` 白名单） |
| [T-322](../plans/t3-iter-6/requirements/T-322.md) | 安装器版式照抄 dsh-harness：600×600 画布 + 600×196 锁图 + 进度页跟随 | ✅ 已修（欢迎页/进度页截图确认；94% 停 6 秒留账） |
| [T-323](../plans/t3-iter-6/requirements/T-323.md) | 安装器四项：540 高 / 去边框 / 品牌图 1:1 / 运行中可直接结束 | 🔧 已改 · **待兄弟验收**（自测四项通过，2026-11-13 15:40） |
| [T-324](../plans/t3-iter-6/requirements/T-324.md) | `build-tauri --bundle` 报 `os error 32`，安装器只能手动 makensis | ✅ 已落地 `--nsis-only`（实测 66.8 s 出包，跳过 cargo 6m49s） |
| [T-325](../plans/t3-iter-6/requirements/T-325.md) | 安装器三页文案各不相同：标语从位图里拿出来逐页绘制 | 🔧 已改 · **待兄弟验收**（三页截图各不相同，2026-11-13 17:40） |
| [T-326](../plans/t3-iter-6/requirements/T-326.md) | 安装器窗口仍有 1px 边框：DWM 边框色压在页面白底上 | ✅ 已修 · 已验证（before/after 逐像素比对，灰带消失、阴影圆角保留） |
| [T-327](../plans/t3-iter-6/requirements/T-327.md) | 安装器窗口跑出屏幕：居中用了两套坐标系 | ✅ 已修 · 已验证（`centred=True fully-on-screen=True`） |

## 相关提交

待补。
