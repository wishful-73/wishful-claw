# t3-iter-6 变更日志

> 本迭代从 2026-11-12 起。此前的日志在 [`../t3-iter-5/changelog.md`](../t3-iter-5/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

## 16:27 迭代收尾并打 2.0.1：未完结的八条移交 t3-iter-7

老大原话：「相当于当前迭代先收尾，没做完的移交到下个迭代，主要是这样你编辑工具就好了」。收尾只做三件事：结账、移交、出包。

**版本号三处同步到 2.0.1**：`package.json` / `src/tauri/tauri.conf.json` / `src/tauri/Cargo.toml`。打包脚本读的是 `tauri.conf.json`，另两处不同步就会出现「产物名 2.0.1、Cargo 里还是 2.0.0」的错配。

**移交清单（八条，全部是「代码已改、只差真人按键」）**：T-301 安装流程分流、T-323 安装器四项、T-325 安装器文案、T-328 标题栏、T-307 浮层圆角、T-309 分割线命中区、T-330 设置页录 `Alt+Space`、T-331 僵尸终端。

**新债登记**：常驻终端二次 `start` 时 `__WC_DONE_<token>__` 漏出（PSReadLine 折行重绘截断回显 ⇒ 包装尾段正则匹配不上）。这是 T-304 的残余，**时序相关、时灵时不灵**，必须靠真实 pty 复现后才能定修法 —— 归到 T-304 名下继续，未并入本轮。

---

## 16:2x T-335 `Edit` 把 `Read` 的行号前缀兜掉：两个候选，单行 Tab 不剥

**根因不是模型粗心**：`FileReadTool` 回的是 `     3\t正文`，模型唯一的文本来源就长这样，照抄即带前缀；而报错只说 `not found`，它无从知道多抄了什么。

**方案与最初设想不一致的地方，是实测逼出来的**。单据 §三 只写了 `^\s*\d+\t` 一条规则，跑判据 2 直接 ❌ —— 模型经常剥了行号、**把那个 `\t` 留下**，而 `\t` 前面没有数字，这条正则不匹配。于是改成候选列表：

| 候选 | 规则 | 对应 |
|---|---|---|
| 1 | `^\s*\d+\t` → 去掉行号与紧随的 Tab | 形态 1（整段照抄） |
| 2 | `^\t` → 只去掉那一格 Tab | 形态 2（剥了行号忘了 Tab） |

**候选 2 加了「非空行 ≥ 2」的硬限制**，这是安全判据 S1 逼出来的：单行 `\tif (x)` 是合法的 Tab 缩进 oldText，无脑剥掉会匹配到文件里 8 空格缩进的同名行 —— 改错地方比报错严重得多。多行整块带 Tab 且剥完还能唯一命中，才几乎只可能是照抄残留。

**第二个偏差**：报错文案原本想用调用方的 `strippedLineNumbers` 分支，判据 6 实测 ❌ —— 那个变量**只在「剥完命中」时为真**，恰恰是「剥完仍找不到」这一刻最需要说清。改成 `DescribeMiss` 自己判 `LooksLikeLineNumberCopy()`。顺带修掉一个真 bug：`ClosestLine` 原先拿带行号的 probe 去比，`     3\t` 与任何一行共享 0 个字符，明明有近乎一致的行也报不出来。

**验证**：新增 `tests/.../T335Suites.cs`（判据 1-9 + 安全 S1/S2），回归 **125 条全绿**；`npm run ci:checks` **84/84**；`WishfulClaw.Agent` 编译 0 警告。正常调用零行为变化（走不到候选那一步，回执也不带 `strippedLineNumbers`）。

---

## 08:58 T-313 NSIS 模板写死路径：门禁现在能拦住「仓库搬家 / 换机器」

**方案 B 落地**（单据 §三 明确「先止血，方案 A 排下个迭代」）：`scripts/check-nsis-template.mjs` 新增 `checkPinnedPaths()`，在版本号校验之前跑。

| define | 判据 |
|---|---|
| `INSTALLERICON` / `MAINBINARYSRCPATH` | 前缀必须落在本仓库根之下 |
| `ADDITIONALPLUGINSPATH` | 前缀必须落在本机 `%LOCALAPPDATA%` 之下（非 Windows 跳过，不判失败） |

取前缀而非全等：仓库改名、深浅不变时不误报，只拦真正搬家。报错附四步重新生成流程 —— 这份副本没有占位符，光报错不告诉人怎么办等于没修。

**反向验证抓出真 bug**：把 `INSTALLERICON` 改成 `D:\wrong-place\...` 后，门禁打了完整报错，但 `exit code` 仍是 **0**，还接着打印「通过」。原因是新增的 `pathsOk` 没接进任何退出判断，两处 `process.exit(...)` 用的还是只含 `versionOk` 的表达式 —— **只测正常路径必然漏掉这类缺陷**。修法：两处判断都改成 `pathsOk && versionOk` / `!pathsOk || !versionOk`。

**验证**：正常路径 `exit=0`；错误路径修前 `exit=0`（复现）、修后 `exit=1` 且不打印「通过」；恢复原值 `exit=0`；`npm run ci:checks` 83/83 全绿。

## 11-14 T-328 安装器标题栏：删掉最小化，安装中的关闭要能真的中止

**起因**：兄弟三问——标题栏这两颗按钮该不该有、安装中点关闭应该怎么办、为什么点了没反应。

**取证**（四条路，全部在 `D:\temp` 沙箱，没碰真实安装目录）：

| 打法 | 结果 |
|---|---|
| `WM_CLOSE` 到顶层（安装中） | ALIVE，消息被丢弃 |
| `WM_COMMAND IDCANCEL` | ALIVE，同样被丢弃 |
| `BM_CLICK` stock 取消按钮（当时 `enabled=False`） | ALIVE —— **假阴性** |
| `EnableWindow(TRUE)` 后再 `BM_CLICK` | **EXITED —— 真能中止** |

第三条最关键：它证伪了「NSIS 锁死了」这个假设。不是不能中止，是按钮被禁用了。

**改法**：
1. **最小化整个删掉**。它只是让窗口消失、让人以为装完了。三处一起动：
   `ui-pages.nsh` 的 `−` 按钮块 + `InstallerMinimize` 函数；`ui-lifecycle.nsh` 的
   `0x800A0000 → 0x80080000`（去掉 `WS_MINIMIZEBOX`）；C++ 里 `x >= 504` 的命中分支和
   `−` 的 GDI+ 绘制。拖拽热区顺手从 504 放宽到 548，把腾出的位置并进去。
2. **安装中的 × 改成「确认 → 中止」**。`ProgressProc` 里先 `MessageBoxW` 问一句，
   选「是」才走 `GetDlgItem(parent, 2)` → `EnableWindow(TRUE)` → `BM_CLICK`，也就是上表第四条。
   文案走 `LangString INSTALLER_ABORT_CONFIRM`，经 `InstallerShowProgress` 新增参数传进 DLL，
   不在 C++ 里硬编码中文。

**验证**：欢迎页按钮列表已无 `−`，点 `×` → EXITED；安装中点 `×` 弹出
`caption='WishfulWork'` 的确认框（`是(&Y)` / `否(&N)`）；选「否」框关闭、装到完成页；
选「是」→ **`+0.7s -> EXITED`**；窗口样式 `style=0x940C0000 minimizeBox=False sysMenu=True`。

**探针踩了两个坑，记下来免得下次再掉**：
- `SendMessageW` 是同步的，覆盖窗的 `WM_LBUTTONDOWN` 一进模态 `MessageBoxW` 就阻塞，
  发送端永远等不到返回，探针挂死 300 秒。改 `PostMessageW` 就好。
- **NSIS 主窗口的 class 也是 `#32770`**。第一版按「可见的 `#32770`」找确认框，抓到的是
  主窗口自己，把「上一步/下一步/取消」当成了 MessageBox 按钮，得出一份完全相反的结论。
  判据得是「含 `是`/`否` 按钮对」。

---

## 19:21 T-324 `--nsis-only`：改模板不必再等 6m49s 的 cargo

**起因**：T-323/T-326/T-327 都是「只动 NSIS 模板」的活，每改一行都要走完整
`--bundle`，其中 6 分半的 cargo 编译跟安装器毫无关系。外加 `os error 32` 一撞，
只能退回去手工敲 makensis，而手工产物**进不了 `release/`** —— 用户装到旧包还以为是新改的。

**做法**：`scripts/build-tauri.mjs` 加 `--nsis-only`（npm：`build:tauri:nsis`）。
只替换 `tauri build` 那一步，前后流程（worker 检查、sidecar 校验、签名判定、归集、
旧产物清理）全部照旧。关键是不绕归集：makensis 出的 `nsis-output.exe` 先拷成
`bundle/nsis/<productName>_<version>_x64-setup.exe`，让 `expectedPrefix` 那套判据认出它。

模板以**仓库**为准覆盖回 `target/release/nsis/x64/installer.nsi` —— 这条路径的全部价值
就是「改完模板立刻看到效果」，用 target 里那份旧的等于什么都没改。

`nsis-output.exe` 被占用时硬失败并说清「关掉安装器窗口再重试」，不替你杀进程（T-267）。

**实测**（2026-11-13 19:21）：

| | 完整 `--bundle` | `--nsis-only` |
|---|---|---|
| 耗时 | 6m49s（cargo）+ 约 94 s | **66.8 s** |
| cargo / 前端 | 编 | 跳过 |
| 归集 `release/` | 做 | 做（同一段） |

产物 `WishfulWork-2.0.0-x64-setup.exe` 39,039,014 B，落位正常。

**顺带修的埋雷**：`homedir()` 在 `installNsisIncludes()` 里用，但 `node:os` 从来没导入 ——
只有 `LOCALAPPDATA` 缺失（CI / 非标准会话）时才炸。

makensis 那 5 条 `warning 6010/6001`（`FindWixInstall`/`Skip`/`WixMode` 未引用）来自
tauri 自带 MultiUser 宏，改动前就有，与本需求无关。

## 19:05 T-326 / T-327 安装器：去掉窗口 1px 边框 + 修好居中跑出屏幕

**老大原话**：「边框目前看着还是不安逸，要是能去掉就好了，特别是安装完成页面，边框跟内部的有差异看着非常别扭」。

**T-326 根因**：页面本身没有描边。`InstallerApplyFrame` 的 `DwmExtendFrameIntoClientArea`
用 `MARGINS{1,1,1,1}` 把 frame 压进客户区（去掉它阴影就没了），再叠 Win11 默认的
`DWMWA_BORDER_COLOR`，两层都用系统边框色 —— 就是那道线。改一行：
`DwmSetWindowAttribute(window, 34, &DWMWA_COLOR_NONE, 4)`。阴影、圆角、`margins` 全不动。

**为什么 T-325 及更早的截图看不见它**：`PrintWindow` 抓的是客户区，DWM 画的边框从来不进图。
这次改用桌面抓帧（`CopyFromScreen`，窗口外多抓 24px）才看见。before/after 逐像素比对：
左边 `#343537`、上边 `#B1B3B5` 的灰带 → 纯白，`x≤23`（窗口外）仍是桌面底色。

**T-327：截图时发现的连带 bug**。窗口落在 `810,399 · 900×810`，看着像越界，其实是
`GetSystemMetrics`（物理 2520×1608）和 `MulDiv`（`GetDeviceCaps` 太早返回 96 ⇒ 尺寸停在逻辑
600×540）两套单位混算。居中整段从 `ui-lifecycle.nsh` 挪进 `InstallerApplyFrame`：
尺寸用 `GetWindowRect` 实测，基准用 `MonitorFromWindow` + `GetMonitorInfo` 的 `rcWork`，
同一套 API 体系，不可能再打架。

**验证**（新探针 `probe-window-rect.ps1`，只读位置不挪窗口）：

```
window  = 810,399  900x810
work    = 0,0      2520x1608
margins left=810 right=810 top=399 bottom=399
centred=True fully-on-screen=True
```

**踩的坑（记下来别再犯）**：
- `SetForegroundWindow` 有前台锁，靠它 + 真实鼠标点击推不动安装器 —— 两次都卡在
  欢迎页、沙箱 0 文件。改成直接给父窗口发 `WM_NOTIFY_OUTER_NEXT(0x0408)` wParam=1，
  等价于点「立即安装」，且照样走页面 leave 回调。
- 抓图前必须 `SetWindowPos(HWND_TOPMOST)`，否则 `CopyFromScreen` 抓到的是压在下面的开始菜单。
- 不能用 `probe-finish-nomouse.ps1` 报的 `window 60,60` 当结论 —— 它自己会把窗口挪去截图。

**产物**：`release\WishfulWork-2.0.0-x64-setup.exe` = **39,039,547 B**（19:05:10，含 T-326+T-327）。

## 17:40 T-325 安装器三页文案各不相同：标语从位图里拿出来逐页绘制

**老大原话**：「启动页 进度页 完成页，每页的词都是一样的，可以去官网找点词嘛。。又不是没有可以描述的」「https://www.wishful-claw.work/ 这是我们自己的官网」。也问了「为什么一定要画图呢，毕竟我这个就是加文字呀」——问得对，标语本来就不该在图里。

**根因**：不是文案没配，是**那句话根本不在代码里**。`make-ui-assets.ps1:45` 把 `branding-text.json` 的 `sidebarSubtitle` 用 `DrawString` 画进 `brand.bmp`，三页共用这几张位图 ⇒ 一套像素，一句话。要改词就得重跑脚本重新出图。

**第二层坑（花了最多时间）**：第一版把标语拆成 `${NSD_CreateLabel}`，落在 196px 品牌块底部留白（158..178）。**改完不显示**，但控件树探针证明文字是对的：`child class=Static visible=True text='跑在你自己电脑上的 AI 工作台'`。定性实验（`probe-tagline-move.ps1`）在运行时把该 label 提到 z-order 顶端，文字立刻出现 ⇒ 品牌图是 `SS_BITMAP` 原生 static，**铺满自己的整个矩形**，落在该矩形内的兄弟 label 全被它盖住：控件可见、文本正确、就是看不见。**所以标语不能进品牌块的矩形**。

**改法**：品牌块 `196 → 158`，只留 logo + 字标（`mark 26..114`、字标 `124..154`），标语站到块**下方** `Y=276`。位图输出改 `600×158` / `1200×316`。

**三句文案（全部取自官网原文）**：欢迎 `跑在你自己电脑上的 AI 工作台` / 进度 `读文件、敲命令、开网页、控软件——都在本机跑` / 完成 `不止于聊，更在于行`。原先的 `INSTALLER_SUBTITLE` 删除，换成三条 `INSTALLER_TAGLINE_*`。

**落点**：`ui-pages.nsh` 加 `$InstallerTagline` label，`InstallerRender` 按 phase 换词（`success` → FINISH，否则 WELCOME）；进度页由 `window-frame.cpp` 自绘，`ProgressPage` 加 `tagline[128]`、`InstallerShowProgress` 多收一个 `const WCHAR* tagline`、绘制段加 muted 色 13px `DrawString`。顺手删掉死变量 `$InstallerMutedColorref`（只赋值无人读，宏用的是编译期颜色）。

**验证**：`make-ui-assets.ps1` 出 600×158；`build-window-frame.ps1` → 153 600 bytes；`makensis` exit=0。三页截图 `t325-welcome-2.png` / `t325-progress-2.png`（落屏 2520×1680）/ `t325-finish.png`，三句各不相同，标语都不压图。`release\WishfulWork-2.0.0-x64-setup.exe` = 39 046 328 B。

**验证踩的坑**：① 探针不 `SetProcessDPIAware()` 就是虚拟化 600×540 矩形配 900×810 的 `PrintWindow`，截图悄悄裁到左上角（`e2e-3-finish.png` 一度 237×39）；② `.ps1` 里写 CJK 字面量被 PowerShell 5.1 按 GBK 读，`-like '*工作台*'` 永不匹配，改码位拼接 `[char]0x7ACB`；③ 验安装器只能用 `/D=<沙箱>`，事后 `SetWindowText` 改路径框会被页面 EN_CHANGE 回滚到注册表里的 `InstallLocation`；④ 自绘的 `HarnessInstallerProgress` 子窗口 `PrintWindow` 抓不到，落屏兜底最可靠；⑤ 完事后清 `D:\temp\ww-*`。

---

**老大原话**：「1.高度需要收一下 2.安装页面的都不要边框 3.本地优先的AI工作台 这几个字只有进度页面的正常，启动和结束页面都是失真 4.启动安装时，如果正在运行应该是有个停止当前应用选项，而不是让用户自己去关，也不是只有一个提示」。

**① 高度**：`600×600` → `600×540`，整列上移 64（`BRAND_Y 174→110`、`PROGRESS_Y 482→396`、`BUTTON_Y 490→452`、`STATUS_Y 512→420`）。`window-frame.cpp` 的 `kBrandTop` / `kTrackY` / `kCaptionY` 与两处 GDI+ 缓冲区同步改 `540`。

**② 去边框**：`InstallerDrawEditFrame` 从「1px 描边 + 页面底色」改成**实心填充**（亮 `#F2F4F7` / 暗 `#212125`，圆角 12），内缩 12→14、行高 34→44、字号 14。`EM_SETBKGNDCOLOR` 仍然必需：只改 `SetCtlColors` 时 Edit 擦背景用自己缓存的刷子，第一次输入就在填充上刷白条。

**③ 字标失真的真根因找到了**：不是字体、不是 2x 图不够大，是**交给谁缩放**。欢迎页/完成页走 `${NSD_SetStretchedImage}` → stock `SS_BITMAP` 控件，内部 `StretchBlt` 用 `COLORONCOLOR`（最近邻），把 1200 宽压到 900 就掉笔画；进度页走 GDI+ `HighQualityBicubic`，所以只有它清楚。新增 DLL 导出 `InstallerScaleBrand(src,dst,w,h,dpi,dark)`：GDI+ 先把 2x 图 bicubic 缩到设备像素尺寸存成 24bpp BMP，NSIS 侧改 `${NSD_SetImage}` **1:1 贴**，`StretchBlt` 彻底退出链路。亮/暗色先填页面底色，24bpp 不带 alpha 闪不出黑边。

**④ 运行中给「结束它并继续」**：新增 `InstallerConfirmStopApp`（`MB_YESNO|MB_ICONQUESTION`，`/SD IDNO`）。新增 DLL 导出 `InstallerStopProcess(path)`，按**完整路径**匹配（不是按文件名，避免误杀另一份安装），`TerminateProcess` 后 `WaitForSingleObject` 等它真退。两个入口都接：欢迎页点「立即安装」、进度页开跑前最后一道。拒绝时保持原行为（欢迎页留原地提示、进度前 `Quit`）。

**验证（自测，等兄弟装机验收）**：`build-window-frame.ps1 -Force` → 153088 bytes；`makensis` exit=0；四项逐条在沙箱里自测（`t323-welcome.png` / `t323-done.png` / `t323-running-2.png` / `t323-running-3.png`）。

**验证踩坑**：验「运行中被结束」不能拿正式版开刀 —— 用 `cmd.exe` 改名叫沙箱里的 `wishful-work.exe` 做替身（判据是完整路径+exe 名，能对上，又碰不到真安装）。且 `SendKeys` 与 `BM_CLICK` 都驱不动那个 MessageBox，**必须真实鼠标事件**（`SetCursorPos` + `LEFTDOWN`/`LEFTUP`）。点「是」后替身进程数归零、安装器继续到完成页，实锤。

**出包**：`node scripts/build-tauri.mjs --bundle --skip-worker` 一次跑通（先清掉残留 `nsis-output.exe`，否则 `os error 32`），`release\WishfulWork-2.0.0-x64-setup.exe` 37.24 MB，用**发布目录里那个包**重开一次首屏眼验，确认带的是新 UI。

---

## 14:45 T-322 安装器版式照抄 dsh-harness：600×600 画布 + 600×196 锁图

**老大原话**：「你现在弄出来的还是太丑了，要不还是抄 dsh-harness 彻底点把」。抄之前先量了参考实现（`D:\claw\deepseek-harness\apps\desktop\installer`）：它 `INSTALLER_WINDOW_SIZE 600` 宽高共用（正方），`BRAND_Y 174` / `BRAND_HEIGHT 196` / `PROGRESS_Y 482` / `STATUS_Y 512` / `BUTTON_Y 490`。

**承认方向反了一次。** T-318 把字标做成真静态标签，理由是「字画进位图 150% 缩放会糊」。但 dsh 的 brand 是**一整张 600×196 锁图**（logo + 字 + 标语全在图里）——它不糊是因为出了 2x 版（1200×392），150% 下 1:1 上屏不重采样。我们的问题是「56 矮条 + 下面堆两个 label」，字号配比全靠手调，怎么调都不像设计稿。所以字标回位图，但必须是 2x。

**画布 600×500 → 600×600**（宽高同值），品牌区 56 → 196，轨道 286 → 482，状态文字 314 → 512，与 dsh 逐项对齐。`INSTALLER_FIELD_ARGB` / `Var InstallerField` 一并删掉：新输入框是白底 + 1px 描边，T-320 的「框底」概念作废。

**进度页（`window-frame.cpp`）跟着改**：`kBrandTop 174` / `kBrandHeight 196` / `kTrackY 482` / `kCaptionY 512`，缓冲区也从 `500` 抬到 `600`——否则新品牌图下半截被裁。文案字体 14px 并加 `TextRenderingHintAntiAliasGridFit`：GDI+ 默认 `SystemDefault` hinting 中文小字发糊，这是「文字失真」在进度页上的那一半。

**截图工具踩的三个坑（写进文档了）**：① `PrintWindow(PW_RENDERFULLCONTENT)` **画不出进度页**——它是子窗口，只处理 `WM_PAINT` 不处理 `WM_PRINTCLIENT`；② `CopyFromScreen` 能拿到，但必须先 `SetWindowPos(HWND_TOPMOST)` + `BringWindowToTop`，否则截到挡在前面的微信；③ `IsVisible` 不是 user32 导出名（是 `IsWindowVisible`），`Add-Type` 里写错导致整个 P/Invoke 类编译失败、症状是「TypeNotFound」而不是「函数找不到」。

**验证**：`build-window-frame.ps1` → 152576 bytes；`makensis` exit=0（5 条老 warning）；截图欢迎页 / 进度页都干净。**余账**：94% 停约 6 秒（87 MB `sidecar\node.exe` 解压时 stock 进度条不动），未做「无进展平滑爬行」——那是对真实进度撒谎。

---
## 14:30 T-320 / T-321 输入框里嵌白方块 + 左上角白块盖圆角

**老大原话**：「最大的问题是输入框。你看不到么」。图里两处：灰圆角框里嵌一块**纯白方角**，右侧还多一截灰；左上角贴着一块白方块压在圆角上。

**输入框（T-320）**：几何是对的（外框 `96,438 576×57`，Edit `117,452 534×28`，左右各缩 21），问题是**颜色**——Edit 走通用宏刷成纯白 `FFFFFF`，框底是 `#F2F4F7`。白方角坐进灰圆角，怎么算内缩都会破角。新增 `InstallerFieldColors`：背景跟框同色 + 一条 `EM_SETBKGNDCOLOR`（只改 `SetCtlColors` 不够，Windows 擦背景用自己缓存的刷子）。`EM_SETBKGNDCOLOR` 由 `WinMessages.nsh` 提供，自己 `!define` 直接 already defined 报错。

**左上角白块（T-321）**：窗口树里 `id=1046 rect=0,0 225×79 SS_BITMAP parent=主对话框` = MUI 的 header 位图（`branding\header.bmp` 150×57，**整张纯白**）。我们三页全是自绘，它只剩副作用。删掉 `MUI_HEADERIMAGE` 定义**不够**（控件照建），真正生效的是把 `1046` 补进 `stockControls` 白名单。

**顺带**：探针 `GetWindow($h,4)` 是 `GW_OWNER`，一直打成 `parent=0x0`，改用 `GetParent` 才看出 1046 挂主对话框；补 `GetDlgCtrlID` 才不用靠尺寸猜。新探针 `probe-welcome-shot.ps1` 用 `PrintWindow(PW_RENDERFULLCONTENT)`，不再把桌面残影拍进来。

---

**两条来自老大的原话**：「文字还是失真」「点击选择安装位置后才出来输入框和选择，我希望直接就是出来安装位置 + 文字按钮『更改位置』，输入框能不能美化一下」。**第三条是自查发现的**：点「立即安装」后叠加层一直「正在准备安装… 1%」，而文件其实在落盘、安装也会成功。

**文字失真的根因不是字体，是「字画进位图」。** `make-ui-assets.ps1` 之前把 `WishfulWork` 和标语用 `TextRenderingHint::ClearTypeGridFit` 合成进 `brand.bmp`，一张 600×196 的品牌条。位图只有一套像素栅格，125%/150% 缩放时 Windows 重采样整张图，字形边缘就糊。改法：**位图只留 logo**（600×56 / 1200×112），标题与标语改成 `${NSD_CreateLabel}` 真静态标签，由 GDI 按实时 DPI 栅格化。30 行绘图代码删掉，问题消失。

**安装位置从「二级步骤」变常显。** 删掉 `$InstallerChoose` / `$InstallerExpanded` / `InstallerExpandPath` 和 `InstallerPaintButton` 里那个分支，`$InstallerBrowse` 直接是文字链接「更改位置」，路径框永远在页面上。输入框不再是裸 `CreateText`：`InstallerDrawEditFrame` 画离屏位图（圆角 10 + 1px 描边 + `0xFFF2F4F7` 底），编辑框内缩 14px 塞进框里。

**顺手修掉 GDI 颜色 R/B 互换**：`SetTextColor` 要 COLORREF（`0x00BBGGRR`），之前传 ARGB，橙 `#EA580C` 被画成蓝。新增 `INSTALLER_PRIMARY_COLORREF 0x0C58EA`；另把启动勾选框那三处字面量（`42/339/32`）收成宏，`$InstallerField` 亮色分支改回读 `INSTALLER_FIELD_ARGB`。

**1% 是读了一个永远没人写的属性。** `ProgressProc` 只读 `HarnessInstaller.Stage` / `HarnessInstaller.ExtractProgress`，但全仓 `SetPropW` 只有 `HarnessInstaller.Ready`（`ui-lifecycle.nsh:71`、`ui-pages.nsh:193`）—— 那两个属性零写入方，于是恒 0，进度钉在建制时的 1%，直到 `InstallerFinishProgress` 直接跳完成。改成 `SampleProgress()`：先读属性，为 0 时退到 **`PBM_GETPOS` 读 stock 进度条**（`page->bar = source`）。另外 `WM_TIMER` 从「每 16 ms 无条件 `InvalidateRect`」改成 33 ms 且**只在 percent/caption 变化时重绘**，600×500 的 GDI+ 缓冲不再每秒画 60 次。模块加 `GET_MODULE_HANDLE_EX_FLAG_PIN`（NSIS 每次插件调用后卸载 DLL，窗口还活着，类不能比代码活得久）。进度条填色改品牌橙，1% 时不再是个黑疙瘩。

**验证**（`probe-final-verify.ps1`，真鼠标点按钮 + 沙箱 `/D=`，包是 `release/WishfulWork-2.0.0-x64-setup.exe` 38 992 598 B @13:45）：

```
shot final-1-welcome.png 900x750        ← 150% DPI，logo 居中、标题/标语锐利、路径框常显、更改位置、立即安装
click attempt 1: left welcome=True
t=1500ms overlay=True caption='正在解压文件… 94%'   ← shot final-2-progress-1500ms.png：橙色进度轨 94%
t=6000ms overlay=True caption='正在解压文件… 94%'
（完成页）clicked finish → exit code=0
installed files=53 mb=133 exe=True
```

全程 **7–8 秒**（133 MB / 53 文件），比「卡一分钟」快一个量级。

**踩的坑（三个，都值得记）**：

1. **安装器 include 目录是全局的**（`%LOCALAPPDATA%\tauri\NSIS\Include`），`build-tauri.mjs` 在 `tauri build` **之前**就拷过去。本轮先 `makensis` 再改 nsh，差点让包和源码不一致 —— 改完 nsh 必须重跑整条 bundle。
2. **探测脚本不声明 DPI 感知 = 坐标全错**：150% 下 900×750 的窗口报 600×500，`PrintWindow` 把整窗塞进 600×500 的 DC，控件位置全偏，我一度以为 logo 没居中。
3. **`PrintWindow` 不合成部分 Static 标签**：标题/标语在窗口树里 `vis=True`、rect 正确，截图里却是空白，害我以为标签没建出来。真相要用 `CopyFromScreen`（前景窗口）拍才有。
4. 附带：`GetClassNameW` 在本机 PowerShell 探测里对部分窗口返回空串，按类名找 `HarnessInstallerProgress` 永远找不到，改按窗口文本判断立刻对上。

**沙箱装完要清注册表**：沙箱只重定向 `LOCALAPPDATA`，`HKCU\…\Uninstall\WishfulWork` 会被写成 `D:\temp\ww-*`，不清掉下次安装器默认目录就跑到临时目录去。本轮清过一次。

**没做**：94% 会停约 6 s（stock 条按 `File` 逐条推进，最后那个 87 MB 的 `sidecar\node.exe` 期间不动）。想更平滑要解析 stock 详情行里的逐块百分比，全程才 7 s，不值当。

## 12:05 T-317 安装器 600×500 收口 + 修掉「正在运行」恒误报

**老大拿包实测回了三句**：「高度有点太高了，页面显得有点空旷」「原来的在运行中的提示还是默认行为，并且是在进度页才出来，理论上首个页面就该出来」「一直在弹窗，实际上并没有运行啊」。

**第三条是真 bug，而且每次必现。** `window-frame.cpp` 的 `InstallerFindProcess` 注释写着 `Returns 0 while running, 1 when absent, -1 if the list cannot be read`；`ui-lifecycle.nsh` 却按 `> 0` 判「在跑」，注释也写反了。程序没跑时返回 `1`，`1 > 0` 恒成立 ⇒ 装什么包都弹「正在运行」然后 `Quit`。而且这句挂在 `.onInit`，窗口还没画出来先弹原生 MessageBox —— 老大说的「默认行为」观感就是这里来的。

**尺寸是 T-315 只改了一半。** 上一轮把 `INSTALLER_WINDOW_SIZE 600` 拆成宽高两个宏、高度改 500，但 `ui-pages.nsh` 三处仍引用已删的 `INSTALLER_WINDOW_SIZE`，`ui-lifecycle.nsh` 按正方形居中，`window-frame.cpp` 建窗和离屏位图也还是 600×600，品牌条/进度轨/说明文字仍按 600 高排在 `y = 174/482/512`。等于改了个没人读的常量。

**改法**：

- `ui-theme.nsh` 把 `INSTALLER_BRAND_Y 174 → 84`、`INSTALLER_BUTTON_Y 490 → 388`、`INSTALLER_PROGRESS_Y 482 → 380`，新增 `INSTALLER_STATUS_Y/HEIGHT`、`INSTALLER_PATH_Y/HEIGHT`；
- `ui-pages.nsh` 全部改读宏（窗口、品牌条、路径行、浏览按钮、状态行、勾选框、编辑框文字度量），不再留 `434/438/542` 这类字面量；
- `ui-lifecycle.nsh` 按宽高分别居中，删掉只够正方形用的 `$InstallerSize`；
- `window-frame.cpp` 建窗与离屏位图 600×500，品牌 `Rect(0,84,600,196)`，进度轨 `380/382`，说明文字 `RectF(48,408,504,22)`；
- 新增 `InstallerProbeAppRunning` 按 DLL 真实契约落映射（`0→在跑`、`1→没跑`、负→查不到），欢迎页渲染完立刻探一次并把提示写进**页内状态标签**，`InstallerWelcomeLeave` 再探一次决定放不放行；`.onInit` 那句删掉；进度页只留一道静默兜底闸；路径错误也改成内联文案，不再 `MessageBox`。

**验证**：`window-frame.dll` 重编 152 576 B（跟 HEAD 同尺寸，常量折叠没变结构）；完整 `npm run build:tauri:bundle` 出 `release/WishfulWork-2.0.0-x64-setup.exe` 39 008 057 B（37.20 MiB）。沙箱 `LOCALAPPDATA` 起安装器，`PrintWindow` 拍首屏 **900×750 = 600×500 @150%**，无任何弹窗、无「正在运行」文案，点「立即安装」正常进进度页（进度轨 y=382、说明文字 y=410）。静默安装 `/S /D=D:\temp\ww-probe-install` → 8 秒装完、64 个文件、`wishful-work.exe` 15 291 904 B、`uninstall.exe` 在。

**踩的坑（值得记）**：截图脚本第一版用 `CopyFromScreen` + 未声明 DPI 感知 ⇒ 只截到窗口左上 2/3（600×500 逻辑被当成物理）；改 `PrintWindow` 后能截到被挡在后面的窗口，但**脚本里不要写中文字面量** —— PS 5.1 会把无 BOM 的 `.ps1` 当 GBK 读，「立即安装」变乱码永远匹配不上，必须存成 UTF-8 BOM。

**更该记的教训**：GUI 点「立即安装」时 `$INSTDIR` 是注册表里的老路径 `D:\tools\WishfulWork`，直接把**已装好那份的 exe 截成 0 字节**（进程被我 kill 在中途）。已从 `release\wishful-work.exe` 还原（同为 2.0.0 构建）。**以后验安装器只许 `/D=` 指沙箱目录，禁止对真实安装目录点安装。**

**没验的**：覆盖升级实测、卸载器、真实「应用在跑」时的拦截（现在跑了也不误报，反向那条要用沙箱目录里起一份同名 exe 才测得出来，留一条给老大）。

## 11:2x T-315 安装器三页完全自绘：不换路线，换画法

**老大的原话是「有种劣质拼凑的感觉」，还追问了一句「我们是 tauri 纯 rust 的，不应该重绘会更简单么」。** 先回这个问题，再动手。

**为什么不改成自建 Tauri 安装器**：难的不是画界面，是装机机制。NSIS 白送的东西 —— 解压 136 MB payload 带进度、开始菜单与桌面快捷方式、`UninstallString` 注册、「程序和功能」里的版本号、静默安装、覆盖升级、卸载器本体 —— 换 Rust 全得自己写，而卸载器无论如何还是要一个独立 exe。**画界面只占这条链路的三成，把它换成 HTML/CSS 换来另外七成从零写，是亏的。** 而且参照物 dsh-harness 自己就是 NSIS + C++ DLL，照抄等于照抄它已经付过的代价。

**真问题是画的地方不对**：MUI2 把页面骨架焊死，T-310 只能换两块矩形位图，所以出来的是「Win95 骨架 + 新皮肤」。改成 `Page custom` + NsDialogs + GDI+ 自绘，窗口由 `window-frame.dll` 去标题栏（`WM_NCCALCSIZE` 返 0、`WM_NCHITTEST` 把八向缩放压成 `HTCLIENT`），自己做圆角背景与最小化/关闭。

**移植清单**：`ui-theme` / `ui-drawing` / `ui-pages` / `ui-path` / `ui-lifecycle` / `ui-strings` 六个 `.nsh`，加 `ui/window-frame.cpp` 与 5 个头文件、编译脚本、位图生成脚本。`window-frame.dll` 152 576 B 入仓（`.gitignore` 的 `*.dll` 全局规则开了例外，`cl` 的 `.obj`/`.lib`/`.exp` 不入）。

**逐条剥掉 electron-builder 的挂载假设**：`${APP_EXECUTABLE_FILENAME}`→`${MAINBINARYNAME}`、`${APP_64_UNPACKED_SIZE}`→`${ESTIMATEDSIZE}`、`${isUpdated}`（升级分流已由 T-301 在 `.onInit` 做）、`UAC_IsAdmin` + `StdUtils::ExecShellAsUser`（本仓 per-user，进程已是用户完整性级别，`Exec` 直接能起）、全部 `LANG_ENGLISH` 分支。`uninstall.nsh` 那 37 行依赖 4 个 electron-builder 变量，**不移植**。

**顺手加的两个能力**：`/THEME=light|dark|auto`（非法值 `SetErrorLevel 2` + `Quit`，不再静默忽略），`InstallerCheckAppRunning`（安装前查同名进程）。

**踩到的坑**：`cl` 参数顺序必须「源文件 → `/Fo` → `/link`」，反了报 `D8003 缺少源文件名`；只搬 `.nsh` 会 `C1083 progress.h`，5 个头文件要一起搬；`installer.nsi` 必须保持纯 ASCII —— 现在唯一的非 ASCII 是 L94 `ADDITIONALPLUGINSPATH` 里含用户名「龚翼」，属 T-313 遗留，`tauri` 渲染模板丢 BOM 时这行就是定时炸弹。

**验证到哪一步**：`makensis /V2 /INPUTCHARSET UTF8` → exit 0，出包 37.2 MB；欢迎页实拍 `.wishful-claw/notes/installer-welcome.png` 确认无边框圆角窗口、自绘最小化/关闭、橙色圆角主按钮、**一个系统标准按钮都不剩**。A/B 反证：拿 `git show HEAD:` 的旧 `installer.nsi` 同样编译会报 `SetContext not found` —— 旧失败是编译目录选错（必须在 `target/release/nsis/x64`，`SetContext` 宏只在 tauri 内置的 `utils.nsh` 里），与本次改动无关。

**没验的**：完整 `npm run build:tauri:bundle` 链路、装机、覆盖升级。等老大拿包。

## 11:1x T-314 MUI2 没有字体宏：结论型，不产出代码

**起因**：T-310 想给安装器换字体，`!define MUI_FONT` / `MUI_CAPTION_FONT` 全部无效，也没报错。

**查清**：把 `%LOCALAPPDATA%\tauri\NSIS\Include` 下每个 `.nsh` 全 grep 一遍 `FONT`，只有 `WM_SETFONT` 和 `ICC_NATIVEFNTCTL_CLASS` 两条 Win32 常量命中 —— MUI2 里**根本不存在**字体 define。这类符号是纯静默陷阱：写了不报错，也不生效。

**为什么不去硬塞**：能改，唯一的路是 `CreateFont` + 遍历子窗口 `FindWindowEx` + 逐个 `WM_SETFONT`。代价是铲平 MUI 自己的字号层级（它靠默认字号区分标题/说明/小字）、多语言下固定布局挤字、以及 Tauri 升级后控件树一变就静默失效。

**正解**：要控字体就自己画那页 —— 已被 T-315 覆盖，字体由 `InstallerPixelFont` 按 DPI 造 `Microsoft YaHei UI` 两档，完全不碰 MUI。

**登记成单而不是记在脑子里**：这坑我没踩过一次，是踩了半小时才查到同一个结论，下次换个新上下文还会再踩。

## 11:0x 拆掉 T-312 留下的 500 行门禁欠账

`ProtocolLeakStreamFilter.cs` 530 行且没有任何标记，`check-file-size` 从 T-312 那刀起就是红的。

**能真拆，不是豁免**：`Classify` / `StripDsmlPrefix` / `PrefixCandidates` / `IsDsmlPartial` / `SkipBars` / `MatchesLower(string,…)` 这一坨**不碰 `_pending`、不写状态**，只是吃一个已小写化的探测串吐结论。抽到 `ProtocolLeakPrefixes.cs`（196 行），`PrefixVerdict` 一并搬过去与结论放一起；缓冲区版 `SkipDsmlPrefixAt` 和 `MatchesLower(int,string)` 留在状态机（360 行）。

**验证**：`dotnet build src/runtime/WishfulClaw.sln` 0 警告 0 错误；`ProtocolLeakRegressionTests` **96 条全过**；无标记超行 1 → 0。

## 19:0x T-299 SSH 连接摘要：`auth_type` 读得到 + 12 个字段补齐

**这条 bug 从来不报错，所以只能靠断言钉死。** `ssh:connection:list` 的 sidecar 按前端约定回 snake_case（`ssh-handlers.ts` 的 `toMeta` 注释就写着 `Returns snake_case fields to match SshConnectionRow / rowToConnection`），C# 侧按自己的习惯读 `authType`。`JsonHelpers.GetString` 走 `JsonElement.TryGetProperty`（序数、大小写敏感），读不到就 `?? ""` —— **不抛异常、不进日志、永远空串**。

另一半是摘要按旧假设截成六个字段：`private_key_path` / `startup_command` / `default_directory` / `group_id` 全丢，agent 分不清哪条能免密、进去该 `cd` 到哪。

**改法**（方案 A）：`SshConnectionSummary` 换成 12 字段记录，键名统一 snake_case；`has_password` / `has_passphrase` 也透传 —— 那是 agent 判断「能不能免密」的依据，且不泄密。工具描述补上值域说明。

**拍板了原文悬着的一件事**：键名用 snake_case 还是 camelCase。定 snake_case，理由是权威在 sidecar（两处前端都在吃它），C# 跟着走是顺流；反过来要改两处前端 + 撕掉那条注释。

**把解析和重建抽成 internal static** —— 内联在反向请求里就没法单测，等于继续赌。`tests/WishfulClaw.SshConnectionMetaRegressionTests` **45 条断言**：

- sidecar 真实形态（20 字段含明文）逐字段核对，port=2222 非默认
- 三条不同 `auth_type` 一起验（防「把默认值写死」），`agent` 不被兜成 `password`
- 输出里没有 `password` / `passphrase` 键（秘密不进工具输出）
- 13 条空 `name`/`host` 历史记录照样返回（老大的数据，不吞）
- **反向断言**：喂 camelCase 响应时 `auth_type` 必须是空串 —— 钉住「错位必须显式发生」，谁加「兼容双读」这条会红

**没做**：明文通道（`SshPanel.tsx:70` 靠它回填编辑框，删了 SSH 照常能用但用户以为密码丢了）、通用命名转换层（只有这一处错位，造框架成本大于收益）。

**真机未验**：判据 6「与设置面板显示一致」要真实连接，我签不了字。

## 18:5x T-312 协议标签泄漏：正文里的调用救回成真调用 + 两侧拦截

**这条不是「显示难看」，是工具根本没执行。** 库里捞出来的原文（`~/.wishful-work/index.db`，`content like '%<invoke name=%'` 命中 1 条，len=2245）末尾就是：

```
<行动名称=read_terminal>
<invoke name="Terminal"><parameter name="action">read</parameter>…</invoke>
```

`AgentLoop` 只看 `turn.ToolCalls`，正文里的调用它不认 ⇒ 整轮按纯文本结束 ⇒ 工具没跑。所以那段「agent 一直说继续等」不是它懒，是它每轮都想读终端、每轮都被吞。

**三处落点，缺一不可**：

| 层 | 文件 | 做的事 |
|---|---|---|
| 解析 | `ProtocolLeakParser.cs`（新） | 认出 `<invoke>` + `<parameter>` 块，转成 `AgentRuntimeNativeToolCall` 合进本轮 `toolCalls`；参数值做 JSON 字面量判定（`5000`→数字、`007`/`0x1f` 留字符串） |
| 流式 | `ProtocolLeakStreamFilter.cs`（新） | 发 UI 前拦：`<` 之后挂起判前缀，命中就吞到块结束，不是标签就原样吐 |
| 兜底 | `protocol-leak-render.ts`（新） | 已落库的脏消息换一种展示：说明 + 原文折叠进代码块，不摊在正文里 |

`OpenAIChatProvider` 里救回的调用**必须自己补 `tool_use` 事件** —— `AgentLoop` 不发这两个事件，全仓只有 provider 层发，不补就是「工具跑了但界面没卡片」。`finish_reason` 也要跟着改成 `tool_calls`，否则下游当「说完就完」。

**过滤器的状态机重写了两轮，原因值得记**：第一版只有「普通 / 标签内」两态，结果 `<parameter name="action">read</parameter>` 里的值 `read` 被当块外正文吐出去了 —— 用户看到半截调用。加了 `InParameterValue` 态（吞到 `</parameter>`）和 `AfterTag` 态（吃标签之间的空白，否则正文里留空行）才对。

**标签前缀表抽成 `ProtocolLeakTags` 单一来源**：剥离器和拦截器各存一份，早晚会不同步，同步一漏就是「拦住了但没剥」或者反过来。

**补了一个漏点**：上游截断时标签只剩半截（`<invoke name="Term`），完整块正则匹配不到，会留在正文里。`TrimUnclosedTrailingTag` 只砍已知前缀的未闭合尾巴 —— 正文里 `a < b` 这种裸尖括号不动。

**验证**：
- `tests/WishfulClaw.ProtocolLeakRegressionTests` **78 条断言**（跨分片、逐字符喂、参数值含尖括号、伪数字、半截标签、孤立标记）
- `tests/protocol-leak-render` **29 条断言**（含「十个块只折叠三段 + 报数」的上限）
- `npm test` **123/123 通过**；`npm run typecheck` node/web/test 三侧 exit 0
- **真机未验**：得等下一次模型真把调用写成文本才知道救回是否生效 —— 这属于偶发缺陷，我签不了字

**没做**：`｜｜DSML｜｜` 全角分隔符不在流式拦截范围内（只由 Parser 在回合末剥）。它不是 `<tag>` 形态、变体多，在流里猜着吞容易把正文一起吃进去。这是有意的不对称，测试里写了注释钉住。

## 19:3x T-305 文件工具 revision CAS + `edits[]` —— 补测试时抓出「批量改一直是假功能」

**两刀代码早就写了，可是一条断言都没有。** 补测试第一轮就红，回执是 `old_string must be non-empty`：

`FileEditTool.ExecuteAsync` 的前置校验按老路径写死了 `if (oldString.Length == 0) return 错误`，而 `edits[]` 的调用**根本不带** `old_string`。所以从落笔那天起，每一条批量调用都在进门处被拒，后面 `ReadEdits` / `ApplyEdits` 那一百多行一次都没执行过。第二处同源问题在 schema：`required` 还是 `["file_path","old_string","new_string"]`，会读 schema 的模型压根不会去用 `edits[]`。

**改法**：先算 `ReadEdits(input)` 决定走哪条路，`old_string` 的两条校验挪进 `batch is null` 分支；`required` 收到只有 `file_path`，`edits` 声明 `items` + `maxItems: 100`，老三参数标注 `Legacy ... Ignored when edits is given`。

**`tests/WishfulClaw.FileRevisionRegressionTests` 58 条断言**，按单据 §七 分组：

- §7.1 CAS 挡住丢更新 —— 关键在**第 2 步必须用外部写入**（这里 `File.WriteAllText`）改文件。走自己的 `Write` 会撞同一把路径锁，测出来永远是绿的，那正是这条 bug 一直没被发现的原因
- §7.2 一次多处原子 —— 3 条全落地 `changed:3`；有歧义/找不到/重叠 ⇒ 整单拒绝，**第 1、3 条也不许落盘**
- §7.3 行尾不被误伤 —— 混合行尾只动选中段、其余字节逐字节比对；`newText` 自带 `\r\n` 不产生 `\r\r\n`（§2.5 的坑）；无 BOM 仍无 BOM
- §7.4 兼容不破 —— 老调用可用 + `WARNING_NO_REVISION`；`replace_all` 不变；歧义仍拒绝
- §4.4 `Write` 选填 revision —— 陈旧拒绝、正确通过、不传即覆盖、文件已消失按冲突不静默新建

**没做**：`dryRun`（§4.5 六项裁定没提，加一个没人验证过的开关更危险）、`replace_all` 与 `edits[]` 同时给时的警告（裁定已明确优先级，真撞到再加）。

**真机未验**：判据 7.5 的 16/17 条（抓真实请求体核 description 来源）、以及 agent 是否真的开始用 `edits[]`。

## 19:4x T-301 安装器模板收仓 + `!include` 落位 + 一致性门禁

**背景**：`src/tauri/nsis/installer.nsi` 里 `!include "utils.nsh"`，但 makensis 只认 `%LOCALAPPDATA%\tauri\NSIS\Include\`，那里没有 `utils.nsh` —— 于是 bundler 在生成 installer.nsi 阶段抛 `os error 3`，报错位置极具误导性（看起来像 tauri 内部坏了）。

**改法**：模板收进 `src/tauri/nsis/`（`installer.nsi` + `utils.nsh`），`build-tauri.mjs` 在 `--bundle` 前把 `*.nsh` 拷进那个 Include 目录。放在脚本里而不是让人手拷：换机器 / 重装 NSIS 都会丢，一丢又是同一个谜语报错。

**新增 `scripts/check-nsis-template.mjs`** 接进 `ci-checks.mjs`：比对官方模板里有哪些 `!define` 是我们副本缺的（tauri-cli 升级后官方模板增删变量，我们的副本照样编译得过但缺新逻辑）。

**顺手补一个陈年坑**：这个门禁脚本本身被 `.gitignore` 的 `scripts/*` 白名单挡住了 —— **同一个坑第三次**（`check-mojibake.mjs`、`check-script-tracking.mjs` 各一次）。已加白名单，并在 `.gitignore` 里写清「接进 ci-checks 的脚本必须同时进白名单」。

## 17:0x T-311 免费对话页 UA 洗成普通 Chrome（代码已落，待真机）

**现象**：点开免费对话，未登录时站点弹「使用环境异常 / 当前页面的使用环境可能存在数据和隐私泄露风险」。

**根因不是 UA 没洗，是洗的函数按另一个场景的规矩写的。** `src/shared/browser-plugin.ts` 的 `stripElectronFromUserAgent` 有一条前置判据：不带 `Electron/` 就**原样返回**。这条判据是 T-265 为浏览器面板加的 —— 面板关掉设备模拟时，用户要回到宿主真实身份，硬改就成「UA 说 Chrome、client hints 说 Edge」的缝合身份。

但免费对话页不是这个场景。它开的 webview 在 WebView2 宿主里 UA 形如 `... Chrome/145.0.0.0 Edg/145.0.0.0 Safari/537.36`，**没有 Electron token，于是原函数直接放行**，`Edg/` 原样递给站点，站点据此判非标准客户端。

**改法**：不碰原函数（会误伤浏览器面板那条真实身份的路径），新增 `toPlainChromeUserAgent` 专供嵌入式站点用，**只做减法** —— 削掉 `Edg/<版本>`、`Electron/<版本>`、`wishful-(claw|work)/<版本>` 三类 token，平台段与 Chrome/Safari 段原样保留。

**为什么只减不重建**：重建会连带让 `navigator.userAgentData.brands` 与 UA 对不上，正是 T-265 踩过的坑。这里刻意不重写整串。

`FreeChatPage.tsx:46-48` 换成新函数，注释写明「这个页面为什么不能用另一个」。

**验证**：`npm run typecheck` exit 0。**弹窗是否消失待真机** —— 这条我自己签不了字。

## 17:0x T-309 面板拖拽命中区 12px 骑线（代码已落，待真机）

**现象**：左侧栏、右侧面板、预览面板的分界条太细，鼠标不容易找到可拖的选区。

**实测根因**：四处实现各写各的，命中区宽度分别是 `w-1`（4px，`workspace-sidebar-nav.tsx:42`、`PreviewPanel.tsx:279`）、`w-1.5`（6px，`RightPanel.tsx:319`），底部终端 `h-2`（8px，`BottomTerminalDock.tsx:232`）。而且全是**单边长**，不是骑在线上。

**改法**：新增 `components/layout/PaneResizeHandle.tsx`，三处统一接进来（底部终端一并统一，按裁定）。

1. 命中区 **12px**，`-translate-x-1/2` 居中骑在分界线上，两侧各 6px，谁都不用猜线在哪边。
2. 视觉线**常显 1px**，不再 hover 才出现 —— 有参照物才好瞄准。
3. hover / active 只染色不加宽，避免命中区随状态跳动。

**一个类型坑**：`BottomTerminalDock` 的 `startResize` 签名是 `React.MouseEvent<HTMLDivElement>`，比组件的 `HTMLElement` 窄，直接传过不去（TS2322）。在调用处包一层窄化，没有为了迁就它把组件签名放宽成 `any`。

**验证**：`npm run typecheck`（node/web/test）exit 0 —— 期间自己踩了两个错（漏 import、事件类型），都已修。**实际手感待真机**。

## 17:0x T-306 29 个空壳工具清仓（9 个文件，代码已落）

**做了什么**：`fs-tool` / `search-tool` / `memory-tool` / `cron-tool` / `todo-tool` / `goal-tool` / `bash-tool` / `notify-tool` / `code-compatible-tool` 九个文件里的空壳 handler（`definition` + 返回 "migrated to .NET Native Worker." 的 `execute` + `requiresApproval`）全删，只留 `registerXxxTools()` 空实现与说明注释。

**为什么留空函数而不是连函数带调用点一起删**：`lib/tools/index.ts:30-55` 仍在调用它们。删调用点是改 `registerAllTools` 的行为边界，属于重构，与本单「只清理没使用的」不同源，按裁定不合刀。

**没碰的**：`ask-user-tool.ts` / `plan-tool.ts` / `widget-tool.ts` / `browser-tool.ts` 本体（桥接逻辑是活的）、`bash-output.ts`（`tool-call-utils.ts:3` 在读 `compactBashToolResultContent`）、`skill-management-tool.ts`（唯一真 execute）、`ToolRegistry` 那 6 个零调用方法（裁定留到下次）。

**验证**：`npm run typecheck` exit 0。编译器没报任何「活消费者」错误 —— 即 §2.1 的零读者统计成立，没漏读者。**真功能回归待真机**（skill 面板、子代理、浏览器工具、ask_user 四路）。

---


**新文件 `src/tauri/src/overlay_window.rs`**，只做一件事：`square_off(&window)`。

为什么抽出来而不是在两处各写一遍：以后再有浮层窗口（现在已经有四个了），少一个地方漏设就少一圈灰线。这是**同一个视觉契约**，不该有两份实现。

三条实装要点：

1. **两条属性必须一起设**。`DWMWCP_DONOTROUND` 治小半径弧，`DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE` 治那条 1px 灰线。**只设前一条会留灰线** —— 圆角没了边还在，看起来更怪。
2. **返回值一律忽略**。`DwmSetWindowAttribute` 在 Win10 上返回 `E_INVALIDARG`，硬解会让 Win10 用户直接打不开浮层。两个都失败才记一条日志（多半是 Win10），不重复刷屏。
3. **调用位置在 `build()` 之后、`show()` 之前**（`clipboard_window.rs:152` 后 / `launcher/window.rs:150` 后）。亮出来再改会闪一帧系统圆角 —— 而浮层是「按快捷键立刻出现」的东西，那一帧逃不掉。

前端：`--overlay-radius: 1rem` 进 `main.css` 变量区，4 处 `rounded-2xl` 改 `rounded-[var(--overlay-radius)]`。**值不变，仍是 16px** —— 本单不改视觉尺寸，只把硬编码收成一处。

一个小坑记下来：`replace_all` 只命中了 3 处，不是 4 处 —— 剪贴板那两套版式的缩进不同（`:196` 多 4 个空格），文本不完全一致就不匹配。**批量替换之后必须回头数一遍总数**，不能看「成功」就当全改了。

**验证**：`cargo check` exit 0 无告警（走 `scripts/cargo-sandbox.mjs`，独立 target 目录，不碰正在跑的 exe）；`typecheck:web` exit 0；`check:file-size` 无无标记超行；`check:mojibake` 2832 文件干净。**四角实际效果待真机确认 —— 这一条我自己签不了字。**

## 16:05 补漏：T-302 / T-303 / T-304 也还有 7 项待裁定

扫残留时发现的 —— 这三张单**不在**刚才那批里，各自还挂着「待裁定（2/2/3 项）」。已一并拍板，**迭代现在真的零悬念了**。

| 单 | 项 | 裁定 |
|---|---|---|
| **T-302** | SSH 下显式 `cwd` 算本地还是远端 | **远端** —— `sshConnectionId` 已标明了目的地，`cwd` 必须跟着走同一个世界 |
| **T-302** | `defaultDirectory` 为空时落 home 还是报错 | **落 home**，但**必须打日志** —— 静默回落等于把配置错误藏起来 |
| **T-303** | chunk 要不要合并/节流 | **先不加**，但**必须实测记录一次 postMessage 次数**写进单子。将来加节流得有依据，不能凭感觉 |
| **T-303** | 流式推送是否也受 1MB 上限 | **受**，且**与最终结果共用同一个预算** —— 一边截一边继续推更误导 |
| **T-304** | 一个常驻 shell 还是每条命令一个 tab | **一个常驻 shell** |
| **T-304** | 哨兵 token 是否对用户可见 | **不可见，两边都过滤**（渲染层 + agent）。只做一边等于没做 |
| **T-304** | 退出码要不要随哨兵带回 | **要**，`(<command>) ; echo "__WC_DONE__:$?"` |

**这笔账值得记下来**：我刚才给老大列"还剩四张单待裁定"时，只看了 T-301/306/307/308/309 —— **T-302/303/304 一直是"已登记"状态，我把它们当成"没有裁定格"混过去了**。是扫 `待裁定` 关键字才炸出来的，不是我主动想起的。

**规则记下**：以后报"还剩几项"之前，先 `Select-String '待裁定'` 扫一遍，**不许凭印象报数**。

## 16:00 裁定清零：T-301 / T-306 / T-307 / T-308 / T-309 一次性拍板

老大 16:00「可以」—— 按推荐全部定案。**本迭代当前没有任何悬而未决的裁定点。**

| 单 | 裁定 |
|---|---|
| **T-301** | 删掉「先卸载再装」；首装**问**路径、更新**不问**（复用历史目录）；**不要欢迎页、不要开始菜单文件夹**；更新点 1 次、首装点 2 次；降级 `MessageBox + Abort`。**视觉另立 T-310，不许和流程合成一刀** |
| **T-306** | 那 6 个零调用方法**留到下次**。理由是「改公共接口」与「删死引用」风险不同源，且它们不害人 —— 真正骗人的 40 处 `register` 和 29 份 `definition` 本单已经全清 |
| **T-307** | 走方案 A；**加 `Win32_Graphics_Dwm`**；抽 `--overlay-radius`（值仍是 16px，不改视觉）。两条 DWM 属性**必须一起设**，只设 `DONOTROUND` 会留一圈灰线 |
| **T-308** | 三组键位**全接管**；`tauri-plugin-global-shortcut` **保留一拍做 fallback**；`caretRect`/`mousePoint` 不动 |
| **T-309** | 抽共用组件（倾向独立文件，那个 `workspace-sidebar-nav.tsx` 装握手柄名不副实）；命中区 **12px 骑在分界线上**；视觉线**常显 1px**；底部终端 8px **一并统一到 12px** |

**T-301 补了一笔历史欠账**：14:01 / 14:06 / 14:10 / 14:13 四条口径之前只散在正文里，裁定表只有 14:13 那两条。**散在正文里的决定等于没决定** —— 实施时会被当成"待议"重新讨论一遍。这次全部归表了。

**T-309 顺手记一个判断**：`InputArea/index.tsx:356` 的 `composer-drag-handle` 是聊天气泡的拖拽条，**语义和分割线不同**。裁定只统一尺寸，不强行合并逻辑 —— 长得像不等于是一回事。

## 15:54 T-305 六项裁定全部拍板 —— 按推荐，分两刀

老大 15:54：「这里的我不太明白，所以我倾向于根据你的推荐来裁定」⇒ 全部按单里既有倾向定案，**不再留「倾向」二字**。

| # | 裁定 |
|---|---|
| 1 | revision 用**全文 SHA-256**（不是 `size+mtime`） |
| 2 | `replace_all` **只留兼容层**，不进 `edits[]` |
| 3 | `edits[]` 上限 **100** |
| 4 | 批量读 **不做**，另立单 |
| 5 | `Write` 收 `expectedRevision` 但**选填**（§4.4 的 ②）+ 描述改诚实版 |
| 6 | **分两刀**：先 CAS（`Read` 出 revision + `Edit`/`Write` 校验），再 `edits[]` |

**分两刀的理由写进 §4.5.1 了**：CAS 是「防止改错」，`edits[]` 是「省 token」—— 性质不同、失败后果不同、回滚粒度也不同。合起来的话，`edits[]` 里任何一个原子性 bug 都会把已经验证通过的 CAS 一起拖回炉。代价是 schema 改两次，但两次都向后兼容（A-3 兼容层），不打断存量会话。

**`Write` 选填的附件条件不许省**：能力可以弱，描述必须真。现在 `FileWriteTool.cs:22` 那句是空话，必须改成「不传 revision 的覆盖无法检测并发冲突」。选填不等于可以不说话。

顺带确认三件不再讨论的：`expectedRevision` 缺省降级 + `WARNING_NO_REVISION` 不硬失败；老三参数保留为语法糖；`VisibilitySnapshotDump.cs` 提示词快照**必然失败**属预期，不是 bug。

## 15:50 T-309 登记：分割线命中区 4–6px，且不悬停看不见

老大：「拖动的选中区域太小了，鼠标移动上去找到可以拖动的条不容易」。**一句话里两个问题**，单里分开治：尺寸 / 发现性。

实测三处太窄：

| 位置 | 文件:行 | 宽度 |
|---|---|---:|
| 左栏 | `workspace-sidebar-nav.tsx:42` | `w-1` = **4px** |
| 右栏 | `RightPanel.tsx:319` | `w-1.5` = **6px** |
| 预览 | `PreviewPanel.tsx:279` | `w-1` = **4px** |

**关键发现不是它们窄，是它们不该窄**：同一个交互在别处已经做对了 —— `BottomTerminalDock.tsx:232` 是 `h-2`（8px）且 `-top-1` **骑在分界线上各占一半**，`InputArea/index.tsx:356` 是 `h-3`（12px）。⇒ **5 处分割线两套标准，根因是没统一，不是不会做。**

`BottomTerminalDock.tsx:232` 的 `-top-1` 就是解法本身，左右栏没跟上而已。

另记两个坑：①三处都是 `absolute right-0` / `left-0`，**命中的几像素全压在面板自己的内容上**，加宽会吃点击，所以方案 A 要求「外侧扩、内侧收」并专门验证误触；②拖拽中光标有两种实现（左栏 `:35` 设 `document.body.style.cursor`，右栏靠 `:384` 覆盖层），统一时得取一种。

Fitts：W=4px 已接近人手抖动精度（2–4px），不是「手笨」，是目标比人手还窄。

## 15:46 T-307 根因实测确认：DWM 的小半径圆角，不是 body 底色

老大贴了现场截图。把右上、右下两个角各裁出来放大 4 倍 —— **两条弧并排站在一起**：浅灰细线走 4–6px，白色面板走 16px（`rounded-2xl`）。起点同、半径不同，四个角互相岔开。就是它。

**判定 DWM 的两条理由**：①`transparent(true)` 让的是客户区像素，不是窗口轮廓，DWM 仍按 `DWMWCP_ROUND` 裁系统圆角 + 画 1px `DWMWA_BORDER_COLOR`（截图里那条灰线）；②系统半径随 DPI 变、16px 是死的，CSS 再怎么调都追不平。

**两个假线索记进单里，免得以后重查**：

- `main.css:275` `body { background: var(--app-background) }` 看着像罪魁，但 `clipboard.html:8` / `launcher.html:14` 都压了 `background: transparent !important`，优先级压得过 `@layer base`。**透明链是通的。**
- 原候选 B「1px 描边抗锯齿」排除 —— 解释不了半径差。

**方案收口到 A**：`DwmSetWindowAttribute` 两条一起上，`DWMWCP_DONOTROUND` 治小半径弧、`DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE` 治灰线，缺一不可（关了圆角灰线还在）。代价是 `Cargo.toml` 加 `Win32_Graphics_Dwm`；Win10 上返回 `E_INVALIDARG`，**必须忽略返回值**。

§4.4「16px 抽成 `--overlay-radius`」据此降级为顺手整洁，不阻塞收口。

## 15:39 T-308 登记：`Alt+Space` 被系统菜单抢走，是层级问题不是键位冲突

老大：「这个快捷键被窗体本身的关闭还原触发了」「主仓是搞定了的」。查主仓 `src/main/priority-hotkey-bridge-script.ts`，机制是 **`WH_KEYBOARD_LL` 低级键盘钩子**（`:340` 装、`:386-458` 回调），命中后 `return new IntPtr(1)`（`:454`）在按键进入系统消息队列**之前**吞掉 —— 所以 `DefWindowProc` 没机会把它解释成 `SC_KEYMENU`。

本仓 `shortcuts.rs` 走 `tauri-plugin-global-shortcut`（底层 `RegisterHotKey`），判定在消息投递之后，**赢不了**这条路径。而且它返回 `true`，设置面板会显示「已注册」—— **状态位是骗人的**，这条写进单里了。

**本仓比主仓好解**：主仓是 Electron，只能再拉一个 PowerShell 进程编 C# 进程外桥接；本仓是 Rust 常驻壳，进程内挂钩子即可，且 `SetWindowsHookExW` 需要的 `Win32_UI_WindowsAndMessaging` 已在 `Cargo.toml:57`，**不用加 feature**。

照抄主仓的三个坑都写进单了：过滤 `LLKHF_INJECTED`（否则 `SendInput` 回环递归）、合成修饰键 KEYUP 并吞掉真实 UP（否则 Chrome 停在菜单模式）、钩子线程必须有消息循环。

## 15:39 T-307 登记：浮层圆角两层叠在一起

老大：「剪贴板增强以及快捷唤起窗体边框跟内部绘制的圆角对应不上」。

壳这边写得很清楚是**故意不画**圆角（`clipboard_window.rs:131-133` / `launcher/window.rs:137-139`，两处注释都写着「圆角与阴影由前端 CSS 画」），前端 4 处根节点用 `rounded-2xl`（16px）+ `border border-border`。

两个候选根因：**A** DWM 在 Win11 上仍按自己的半径（4–8px）裁窗口轮廓，与 CSS 的 16px 错开；**B** 1px 描边抗锯齿露白。B 解释不了「半径明显不同」，倾向 A，但**单里明确要求先实测再动手，不许猜**。

顺带查了主仓 —— 全仓 0 命中 `DwmSetWindowAttribute|CORNER_PREFERENCE|roundedCorners`，说明主仓没显式处理，是 Electron 的 `frame:false` 宿主替它接管了轮廓。**这是换壳带过来的问题，不是老 bug。**

## 15:28 T-306 裁定：只清理，不重构（撤回方案 A）

老大 15:23：「**只是清理没有使用的**」。⇒ 我原本倾向的「`ToolHandler` 只留 `execute`、`ToolRegistry` 整个删、`list_installed_skills` 改直接 import」**当场撤回**，降级为「将来若要彻底去机制化，另立单」。

**本单只剩删除：**

删 —— 29 个空壳 handler 的注册与对象体、`nativeOnlyResult` 系列兜底函数（4 份重复）、因此变空的 `registerXxx()` 与 `index.ts` 里的调用。

留 —— `ToolRegistry` 类、`ToolHandler` 接口（`definition`/`requiresApproval` 字段照留，`skill-management-tool.ts:17-30` 还要填）、`list_installed_skills` 的 `get()` 路径、`Task` 的 `has('Task')`、四个桥接文件本体。

**顺带记一个边界决定**：`ToolRegistry` 里 6 个零调用方法（`getDefinitions` / `getStableDefinitions` / `getNames` / `getStableNames` / `execute` / `checkRequiresApproval`）**本单也不动**。它们严格讲也算「没使用的」，但删它们是改公共接口，不是删死引用，**风险不同源**，按规矩不许合成一刀。而且它们不害人 —— 真正骗人去改错地方的是那 40 处 `register` 和 29 份 `definition`。

**待裁定从 3 项降到 1 项**（那 6 个死方法跟不跟这刀）。

## 15:25 T-306 登记：29 个空壳工具、9 个文件，全是换壳遗留

老大 15:18「专门建立一个需求去清理，应该不止这些」。**确实不止** —— 按同一判据（`execute` 直接返回一句写死的 "has migrated to .NET Native Worker."）实测扫出 **29 个工具、9 个文件**：

`fs-tool`(5) / `cron-tool`(6) / `memory-tool`(5) / `todo-tool`(4) / `goal-tool`(3) / `search-tool`(2) / `code-compatible-tool`(2) / `bash-tool`(1) / `notify-tool`(1)。另有 4 处同性质待核（`ask-user-tool` / `mcp-tools` / `image-tool` / `create-tool` 的 Task）。

**判据是读端，不是 import 图。** 先排除了一个错误方向：`lib/tools/*.ts` 每个模块都至少被 `index.ts` import 一次，所以「零 import」根本不成立。真正死的是下游 —— `ToolRegistry` 七个出口里五个零调用：

| 死 | 活 |
|---|---|
| `getDefinitions` / `getStableDefinitions` / `getNames` / `getStableNames` / `execute` / `checkRequiresApproval` 全 0 | `get` 1 次（只服务 `list_installed_skills`）、`has` 2 次（只判 `Task` 要不要重注册）、`register` 40 次 |

⇒ `ToolHandler` 三个字段里，`definition` 和 `requiresApproval` **彻底没人读**，`execute` 只有 `skill-management-tool.ts:31-57` 一处是真实现（真调 `ipc.invoke('skills:list')`）。**Task 的 `execute` 也从不调用，`has('Task')` 只是个注册标记。**

**为什么值得清，不是因为占地方，是因为会骗人**：T-305 第一版我就是被它骗的（把死文件里的 description 当成模型看得到的）。而且 `ToolHandler` 长得很像「加工具的地方」，四十处 `register` 摆在那儿，后来者一定会往坑里跳。

**倾向方案 A**：`ToolHandler` 只留 `execute`，`ToolRegistry` 整个删，`list_installed_skills` 改成直接 import，`Task` 的标记换成模块内布尔。**清死代码不清死模式，等于没清。**

**一条红线写进单里**：不能按目录删文件。`browser-tool.ts` / `plan-tool.ts` / `widget-tool.ts` / `ask-user-tool.ts` 里除 `definition`+`execute` 之外**全是活的** —— 它们走 `renderer-tool-bridge.ts` 的 method 字符串路由，不经过 registry。按文件名删必误伤。

## 15:20 T-305 修正：`fs-tool.ts` 是死壳，我上一版单据写错了三处

老大 15:13 追问「`fs-tool.ts`（手抄 schema）是什么？为什么这么多依赖」。追下去发现是**我把死代码当活代码**，三处要改。

**实测统计**（全渲染层对 `toolRegistry` 的访问）：`register` 40 次、`unregister` 4 次、`has` 2 次、`get` 1 次。**`getDefinitions()` / `getStableDefinitions()` / `getNames()` / `execute()` 全是 0 次。**

⇒ 渲染层 `fs-tool.ts` / `search-tool.ts` 的 `description` + `inputSchema` + `execute` **从头到尾没有任何消费者**。是 Electron 时代「工具在渲染层执行」的遗留壳，换 C# Native Worker 之后没删干净。

**工具定义的唯一出口是 C#**，且三路直读 `executor.Description` / `executor.InputSchema`：`AnthropicMessagesInputWriter.cs:451-456`、`OpenAIChatRequestBuilder.Messages.cs:373-379`、`OpenAIResponsesInputWriter.cs:421-427`；`ToolModule.cs:83-108` 的 `tool/list` 只供 UI 展示。

**三处修正：**

1. **影响面 6 处 → 5 处**。`fs-tool.ts` 从名单里删掉，剩下四处要改的理由也不是「schema 有两份」，是 `tool-input-sanitizer.ts` / `live-tool-input-summary.ts` / `FileChangeCard/utils.ts` **硬编码了 `old_string` 等字段名**。
2. **「Write 空头承诺」指控撤回**。那句「This tool will fail if you did not read first」写在死文件 `fs-tool.ts:43` 里，模型从没看到过。真实的 `FileWriteTool.cs:22` 描述只有三个事实，**连一句提醒都没有** —— 问题比原来写的更朴素。
3. **新增一条更值钱的发现（§2.2）**：`fs-tool.ts:43,64` 里那两段长说明——「行号前缀别抄进 old_string」「old_string 必须唯一否则失败」——**模型一个字都没见过**。现在 C# 里 Edit 的描述只有一句「exact string replacement」。**Edit 反复踩「不唯一」「带行号」这两个坑，很可能不是模型不听话，是没告诉它。**

**教训记一笔**：`execute` 是空壳这件事我一看到就下了「实现搬走了、schema 还在用」的结论，没去数调用次数。**空壳本身不能证明「只剩声明有用」——得看声明有没有人读。** 以后遇到"迁移到别处"的注释，先 grep 消费者，再下笔。

## 15:08 T-305 登记：核心文件工具缺「版本」概念（参照 dsh-ops，改内置不走插件）

老大 15:05 定死形式：「直接更改我们的工具，因为这些都是常见的核心工具，所以不希望走插件形式」。⇒ 本单只改 `Read`/`Write`/`Edit` 的内置实现，**不碰 T-297 的插件运行时**，两条线互不覆盖。

参照 `dsh-ops@0.5.4`（MIT，15:04 从 npm 华为云镜像拉到，取证路径 `.wishful-work/notes/dsh-ops/package/`，不提交）。

**我们的缺口，三条都是静态核到行的：**

- `FileEditTool.cs:57-59` 读全文 → `:79-81` 匹配替换 → `:89` 落盘，**全程没有 `expectedRevision`**。唯一守卫是 `ToolHelpers.cs:185-197` 的进程内 `SemaphoreSlim` —— 挡本进程并发，挡不住外部编辑器 / 另一个 worker / `git checkout`。
- `FileReadTool.cs:130-157` 用 `StreamReader.ReadLine()` 输出「行号 + Tab + 原文」，**行尾天然被丢掉**，也不给 revision / 字节 / 行尾类型 ⇒ 模型手里没有任何版本锚点。
- `fs-tool.ts:43` 的 `Write` 描述写着「This tool will fail if you did not read the file first」，而 `FileWriteTool.cs:30-81` **一行校验都没有** —— 全面空头承诺。

**值得记的一条**：`ToolHelpers.cs:176-183` 的注释已经写明了缺 CAS 的后果（「两个 Edit 各自读到旧内容，后写胜出、先写静默消失」），当时的解法是**把锁的粒度放大到「读→改→写」整段**，而不是引入版本。粒度放大治同进程，治不了外部写入 —— 这就是为什么现在测不出问题。

倾向方案 A：`Read` 出 SHA-256 revision（含 BOM 与行尾），`Edit` 收 `edits[]`（1–100 条、单文件原子）+ `expectedRevision`，兼容层保留 `old_string` 三参数并回 `WARNING_NO_REVISION` 软降级。B（只加 revision）作为第一刀单独可回滚。

**取证时修正的一个误判**：我一开始以为编辑会丢 UTF-8 BOM，查 `ToolHelpers.cs:160-167` 后发现是 iter-32 S-80 的刻意决策（默认不写 BOM，仅 `BomSensitiveExtensions` 例外），**不是 bug**，已从单据里撤掉这条指控。

**另记一笔静态推导（未实测）**：`FileEditTool.cs:63-64` 只归一化 `content` 与 `old_string`，**没归一化 `new_string`**；`:84-87` 又把整份 `\n` → `\r\n` ⇒ `new_string` 自身含 CRLF 时会产出 `\r\r\n`。混合行尾文件也会被整体拉平。方案 A 重写这段时一并覆盖，不单独立单。

## 14:56 T-304 登记：常驻终端里同一条命令第二次永远跑不起来（实测复现）

老大 14:48：「我们常驻终端，正常执行完命令后 好像就不能二次使用了」。这次不读代码，直接用 `Terminal` 工具真跑。

**复现三分钟，铁证：**

```
start  echo first-run-ok   → term-aabb37ae-…，tail 有回显
read   同一个              → first-run-ok + 新提示符，status: running
start  echo first-run-ok   → 复用同一 term，tail = ""
                             note: "Attached to the terminal already running this command"
read   同一个              → text = ""
start  echo second-…       → 新建 term-5eb85991-…，正常
```

第二条命令的提示符都回来了，第三次还被判定"还在运行"——**同一条命令在一个 session 内只会真正执行一次**。

**根因，而且是代码自己招的**：

- `terminal-reverse-handler.ts:103-108` 用 `record.exitCode === undefined` 判"命令还在跑"；
- 但 `exitCode` 的唯一写入点是 `terminal-handlers.ts:456 pty.onExit` —— 那是**shell 进程**的退出码。交互 shell 跑完 `echo` 不退出 ⇒ 恒 `undefined` ⇒ 永远命中 `running`；
- 另一条判据 `interrupted` 只在按 Ctrl+C 时置真（`:613`）。

⇒ **"命令已结束、shell 仍活着"——最常见的那一种状态，系统里根本不存在。**

而 `terminal-handlers.ts:96-101` 的注释早就写了：「There is deliberately no "is a command running" field… a second source of truth could only ever be a guess (node-pty does not expose the foreground process on Windows)」。**问题承认了，但解法只覆盖了 Ctrl+C 一条路径。**

返回空而不是旧输出，是因为 `read` 的游标已经消费完了 —— 空让"没执行"看起来像"没输出"，更难查。

倾向方案 A：给命令包一层哨兵 `cmd ; echo "__WC_DONE_:$?"`，`appendSessionOutput` 见到 token 就把 `commandRunning` 置假。跨平台、不依赖 node-pty 前台进程，且长驻命令（`npm run dev`）永远不出 token，正好能正确判定"还在跑"。B（删 attach 分支）只当止血，因为它会往运行中的服务 stdin 塞东西；C（猜提示符）否决——用户自定义提示符就废。

## 14:48 T-303 登记：SSH 执行的输出从来没发给过前端，终端当然是空的

老大 14:41：「正常使用ssh 理论上会启动常驻终端 并且我能看到你的执行和结果才对，刚刚你的测试我都没有看到」。

**老大判断是对的，UI 侧完全无辜。** 逐层查下来，四层里三层齐备、只断在中间：

| 层 | 状态 |
|---|---|
| C# | ✅ `AgentRuntimeSshToolExecutor.cs:150` 送了 `execId`，`:148-149` 注释明写"给前端关联流式 chunk 用" |
| sidecar 能力 | ✅ `ssh-exec.ts:38` 有 `onOutput` 回调，`:61-68` 每个 chunk 都会调 |
| sidecar 调用点 | ❌ **`ssh-handlers.ts:121-127` 解构漏了 `execId`，`:137` 不传 `onOutput`** |
| 前端 | ✅ `terminal-store.ts:91-109` 收事件建 tab、`AgentSshTerminal.tsx:85-98` 渲染、`BottomTerminalDock.tsx:99-104` 注释“SSH 靠事件建 tab，不自动建” |

全仓 grep `ssh:exec-output`：**四处引用全是消费端**（channels 定义 / msgpack 白名单 / store 监听 / 组件渲染），**发送端为零**。而正规出口就摆在那儿——`terminal-handlers.ts:202-205 createWindowEvent` → `safeSendMessagePackToAllWindows`，本地终端一直在用。

**这个 bug 的骗术在于**：前端有监听、有专用组件、有 dock 注释替它背书，看起来"生态完整"。而缺口在没人会去 grep 的方向——大家查"谁在听"，不会查"谁在发"。

修法只有一条：方案 A，`ssh:exec` 补三行（解构 `execId`、传 `onOutput`、调 `safeSendMessagePackToAllWindows`）。B（C# 发）否决——反向请求拿不到流式 chunk；C（前端轮询）否决——`ssh:output:buffer` 是返回空串的桩，要环形队列，复杂十倍。

与 T-302 的关系：同一次实测撞出来的两个独立 bug，**可并行、不阻塞**。T-302 让命令跑得起来，T-303 让过程看得见。T-302 §7.3 第 8 条已标注"T-303 不落地则必失败"。

## 14:35 T-302 登记：SSH 执行把本地 `workingFolder` 当远端目录

老大 14:29 只说了一句「我只是想确认我们这里 ssh 是否是好的」，14:31 补了一句「我希望 ssh 的和本地命令的两条路都是可以跑通的，我不希望刚刚是你自己误调用导致的哈」。

**先回答那个问题：SSH 链路是好的。** `executionEngine: "ssh"`，`uptime` / `df -h` 都是远端真实输出，常驻终端回显正常。我 14:23 用 node 直连那一步只是探路，不算证据；真正走软件自己链路的验证是 14:29 这次。

**但顺手撞出一个真 bug，用三组对照钉死：**

| 调用 | 结果 |
|---|---|
| 本地 `Get-Location; whoami` | ✅ `D:\claw\wishful-work` / `gy-pc\龚翼` |
| 远端 `whoami`，不传 cwd | ❌ exit 1，stdout 空，`cd: D:\claw\wishful-work: No such file or directory` |
| 远端 `pwd; whoami`，`cwd=/home/ubuntu` | ✅ 三行全出 |

唯一变量就是有没有 `sshConnectionId` ⇒ **不是我误调用**，是缺省值选错了源。

根因三处叠加（`AgentRuntimeSshToolExecutor.cs:120-129`）：`input.cwd` 空 → 退回 `runParameters.workingFolder`（**本地**项目目录）→ 拼成 `cd <本地路径> && <命令>` → `&&` 短路导致**整条命令不跑、且吃掉第一段**。而连接自己的 `default_directory` 明明在库里（`repository.ts:29`），却被 T-299 那处六元组压缩（`:229` / `:262-268`）丢掉了，C# 想用也用不上。

**两单是同一处缺口的上下游，但不互相阻塞**：本单方案 A 让 sidecar 直接读库，绕开 list 压缩。

倾向方案 A（`ssh:exec` 收口，C# 不再拼 `cd`），B 是它的第一步，C 记为刻意不做。两处待拍板写在 §4.5：SSH 场景下 `cwd` 算远端（判）、`defaultDirectory` 空则落 home（判）。

**实测细节**：库里那条 `云服务器` 连接 `default_directory` 就是 `null`，所以修好之后它**也应该**落 home，`pwd` 出 `/home/ubuntu` 才对。

## 14:22 T-299 复查订正：明文 `password` 不能顺手删，我 11:46 的结论是错的

老大 14:20：「我们主仓是可以直接用 ssh 的，我不确定明文这些删了 我们当前仓库还能用么」。

**这一问问出了我的一条错账。** 11:46 我写附带裁定点时只核了「C# 不读」，就推成「没人用」，倾向摘掉。**只查了一层就下结论，是错的。**

重查全链路，结论分成两半：

**① SSH 能不能用 —— 不受影响。** 建连有独立路径，压根不经过 `ssh:connection:list`：
```
ssh:exec（ssh-handlers.ts:121）→ connection-pool.ts:108  getConnectionWithSecrets(handle.connectionId)
ssh:connection:test（:112）   → ssh-test.ts:20           getConnectionWithSecrets(connectionId)
凭据注入：auth.ts:28-32 / :46 / :50-51
```
两条都是**直接读 DB**。所以 agent 远程执行、设置面板测试连接，全都不受影响。

**② 但渲染层在读** —— 这是 11:46 漏掉的：
- `stores/ssh/types.ts:254-255` `rowToConnection` 搬 `row.password` / `row.passphrase`
- `components/settings/SshPanel.tsx:70` **`openEdit` 用它回填编辑对话框的密码框**
- `SshConnectionDialog.tsx:197` `value={form.password}`
- `connections-slice.ts:207-210` 创建/更新响应同样读

删了不会丢密码（`SshPanel.tsx:105` 是 `form.password || undefined`，空串转 `undefined`、不覆盖库），但**编辑时密码框会变成空的，用户会以为密码没了**。

**③ 改动面也比我估的大**：`create`（`:88-96`）和 `update`（`:97-104`）也走 `toMeta(withSecrets,…)`，要删得三处一起删。

**建议：本单不动，另开单。** 三条理由写进 T-299 了——本单是修字段错位，塞"收紧明文通道"属于扩大范围；收益是未来的（T-297 插件执行面还没落地）；成本要重打包 + 前端回填回归，而现在这条链路是好的。

**T-299 现在只剩一处待拍板**（摘要键名 snake_case 还是 camelCase，我倾向 snake_case）。文档已改：§附带裁定点整段重写为查证记录，§六 / §七 相应订正。

## 14:18 T-301 定稿：欢迎页、开始菜单页一起删；发现「只点一次」还差一个 define

老大 14:13 两处裁定：「不需要开始菜单，越简单越好，欢迎页不要」。两处待拍板全部收口，**本单不再有悬空裁定**。

终态：

| 场景 | 页面 | 点击 |
|---|---|---|
| 首装 | 目录 → 进度 → 完成 | 2 次 |
| 更新 | 进度 → 完成 | **1 次** |

**本轮查出一个真问题，前一版漏了**：砍到只剩「进度 + 完成」也达不到"只点一次"，因为——

```
:426-428  ; Don't auto jump to finish page after installation page,
          ; because the installation page has useful info that can be used debug any issues.
          !define MUI_FINISHPAGE_NOAUTOCLOSE
```

这条 define 让装完**停在进度页**，用户还得点一次「下一步」。必须一并删掉（§4.2-③），否则老大 14:06 那句「只需要点击完成确认」兑现不了。该注释的理由（进度页信息可调试）在本仓不成立——自用装机出问题直接看 `%TEMP%` 日志。

**另有一处因"两个场景都跳过"而变简单**：`$AppStartMenuFolder` 只有 `:419` 一个赋值点，删页后恒为空串 ⇒ `:1065` 会在 `$SMPROGRAMS` 根下建快捷方式，与现有的 `Wishful Work\` 子文件夹并存（更新后多一个入口）。既然两场景都跳过页面，就不必再从注册表读回，`.onInit` 里无条件 `StrCpy $AppStartMenuFolder "${STARTMENUFOLDER}"` 即可（§4.1-③）。

**改动收敛为 9 处**：加 3（`$IsUpgrade` / `SkipIfPassiveOrUpgrade` / 文件夹名赋值）、改 3（目录页钩子 / 降级守卫去条件 / 删 `NOAUTOCLOSE`）、删 3（欢迎页 / 开始菜单页 / 重装页及四个函数）。

**明确按「去掉页面、保留快捷方式」执行**（§1.3 写明歧义与理由）——老大那句「不需要开始菜单」若指的是连快捷方式也不要，需当场打断。

**仍未动代码**，老大 14:10 已明确「当前是登记需求阶段」。

## 14:16 T-301 第三次定稿：首装要选，更新不选

老大 14:10 纠正：「新安装肯定是有的，只是更新就不需要去选了」。**我 14:12 那版删过头了**——把"首装也让用户选"一起删了，而他 14:06 那段话描述的其实只是更新场景。

方案从「全砍到进度+完成」改为**按安装类型分流**：

| 场景 | 页面 | 点击 |
|---|---|---|
| 首装 | 目录 → 开始菜单 → 进度 → 完成 | 3 次 |
| 更新 | 进度 → 完成 | **1 次** |

**核心技术事实**：模板里**根本没有"已安装 = 更新"的分叉**。`$UpdateMode` 只从命令行 `/UPDATE` 来（`:511-513`），双击安装包永远是 `0`，所以首装和更新走同一条 6 页路径。这个分叉要我们自己加。

**做法**（§4）：`.onInit` 里按 `:222-224` 同一判据算出 `$IsUpgrade` → 新增 `SkipIfPassiveOrUpgrade` 钩子挂到欢迎/目录/开始菜单三页 → **删掉重装页**（它只在已安装时出现，"已安装"在本单定义里就等于"更新"，留着是死代码）。

**三处连带风险，都写进 §4**：
1. 删重装页后降级无人拦截 ⇒ `:548-578` 的守卫必须去掉 silent/passive/update 条件，改无条件；
2. 跳过开始菜单页会让 `$AppStartMenuFolder` 变空串 ⇒ 更新时须用 `:944` 那招 `MUI_STARTMENU_GETFOLDER` 从注册表读回，否则 `:1065` 会在 `$SMPROGRAMS` 根下多建一个入口；
3. `:540 Call RestorePreviousInstallLocation` 保持不动 —— 跳过目录页后它是唯一路径来源（本机实测注册表里已经是 `D:\tools\WishfulWork`，零开发量）。

**待拍板两处**：欢迎页首装是否保留（倾向去掉）；首装是否也跳过开始菜单页（倾向保留，那是唯一能改它的时机）。

**本轮只登记，不动代码**——老大明确「当前是登记需求阶段」。

## 14:12 T-301 方案改写：不是修默认项，是把流程砍到只剩「进度 + 完成」

老大 14:06 推翻 14:05 那版：「这些流程我都不想要。我希望安装就是双击安装，检测是否历史安装过，安装到历史目录，用户只需要点击完成确认就行」。

**不是"改默认勾选项"，是"根本不该问"。** 方案从 A/B 二选一改成单一方案：收一份 `installer.nsi` 进仓库（`tauri.conf.json` 目前无 `template` 字段，schema `:3144` 确认支持），删 4 页、补 3 处。

**查页面时发现一条好消息**——老大第 2 条诉求「检测历史安装 + 装到历史目录」**已经实现了，不用开发**：
- `:82 InstallDir "${PLACEHOLDER_INSTALL_DIR}"` → `:522-541` `.onInit` 里调 `:1014 RestorePreviousInstallLocation`
- 它读 `HKCU\Software\wishfulwork\WishfulWork` 默认值，`:757` 每次安装写回
- **本机实测**：该值 = `D:\tools\WishfulWork`（当前安装路径）⇒ 目录页上显示的本来就是历史路径，那页只给了改错的机会

**当前是 6 页、点 5 次下一步**：欢迎(`:165`) → 重装(`:182`) → 目录(`:409`) → 开始菜单(`:419`) → 进度(`:422`) → 完成(`:437`)。目标是只留后两页。

**三处补丁漏了会出事**（已写进 §4.2）：
1. 删开始菜单页后 `$AppStartMenuFolder` 变空串，会污染卸载器 `:950 RMDir "$SMPROGRAMS\$AppStartMenuFolder"`——空串等于试图删 `$SMPROGRAMS` 本身，必须显式赋值 `${STARTMENUFOLDER}`；
2. 降级守卫 `:548-578` 原条件只覆盖 silent/passive/update，删页后**所有模式都跳过页面**，必须去掉条件改无条件，否则降级被静默放行；
3. `:540 Call RestorePreviousInstallLocation` 保持不动——删目录页后它是唯一路径来源。

**待拍板一处**：删目录页后换安装盘只能靠命令行 `/D=E:\xxx`，接受还是不接受（不接受则留目录页、点两次）。

代价写清进 §五：47KB 模板副本要长期维护，tauri-cli 升级后必须 diff 官方模板，并拟在 `ci:checks` 加 `!define` 集合一致性守卫。

## 14:05 T-301 登记：升级安装时默认选中「安装前卸载」

老大装 `WishfulWork-2.0.0-x64-setup.exe` 时撞见：「让停止之前版本运行我是理解的，但是让卸载是特么什么逆天玩法」。

**拆成两件事，只有第二件是问题**：
- 「请先关闭 WishfulWork」= `installer.nsi:680` `CheckIfAppIsRunning` → **该有，不动**（文件占用时覆盖必失败）；
- 「已安装 —— ◉ 安装前卸载 / ○ 请勿卸载」= 升级时出现且**默认勾卸载** → 本单要修。

**核到行（全部进 T-301 §二）**：
- `installer.nsi:252-257` 升级分支（`$R0 = 1`）：`$R2`="安装前卸载"、`$R3`="请勿卸载"；
- `:303-304` **默认 `BM_SETCHECK` 打在 `$R2` 上** —— 写死勾第一个；
- `:344-346` 升级 + 选第一个 → `Goto reinst_uninstall` → `:358-370` **真跑旧版卸载器**；
- `:511-513` `UpdateMode` 只有命令行带 `/UPDATE` 才置 1 ⇒ 双击安装包永远逃不掉这一页。

**根因不是写错代码**，是接受了上游一个不适合本仓的默认值：模板为「改安装模式 / 清残留」留的选项，而本仓自用、单用户、`currentUser`、升级即覆盖，这个选项没有对应需求。

**顺带核清老大担心的数据问题**：卸载器的「删除应用程序数据」勾选框（`:449-477`）创建后**没有任何 `BM_SETCHECK`，默认未勾**；且只删 `$APPDATA\${BUNDLEID}` / `$LOCALAPPDATA\${BUNDLEID}`（`:999-1000`），本仓真数据在 `~/.wishful-work`（`data_dir.rs:33`），**不在删除范围内**。本次实测基线：`~/.wishful-work` **751 文件 / 260.6MB**。

**方案**：A 只改默认勾选（2 行）／**B 升级时整页跳过（倾向）**／C 不改只写文档（否决）。实现前提：`tauri.conf.json` 目前无 `bundle.windows.nsis.template`（schema `:3144` 确认支持），需收一份 `installer.nsi` 进仓库再指过去；维护成本与 tauri-cli 升级对齐流程已写进 §五。

**没改任何代码**，只登记 `requirements/T-301.md`，7 段齐全，一处待拍板（A 还是 B）。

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
