# T-539 刀 0 · 双轨探针实测（2026-12-02）

> 结论先说：**三项判据全过，否决项一个没触发** —— 可以按 plan §三 往下走刀 1。
> 但有一条必须写清：**在 in-box ConPTY 上，换库不会让敲键变快**（P50 差异在噪声内）。
> 迁移的收益只能来自「脱离 sidecar 生死」和「shell 选择收成一份」，不能拿延迟当理由。

## 一、测法与为什么非要对照组

两套探针跑**完全相同的判据**，输出对齐：

| 探针 | 后端 | 位置 |
|---|---|---|
| C# | MiniPty 1.7.1（in-box ConPTY，不加载 `conpty.dll`） | `scripts/probes/minpty-probe/Program.cs` |
| Node | node-pty 1.1.0（现有生产后端） | `scripts/probes/minpty-probe/node-baseline.mjs` |

对照组不是可选项。这轮第一遍跑，两边都报「历史回溯 FAIL / Ctrl+C FAIL」——
**如果只看新实现，会得出「MiniPty 不行」的错误结论**；两边同判据才看出来是判据写歪了：
- 「历史回溯」原来检「回显里含上一条命令」，受 PSReadLine 的 ANSI 重绘影响，测的是画法；
  改成「↑ + 回车重跑，输出里第二次出现结果」才测语义；
- 「Ctrl+C」原来检输出里有没有 `^C` / `Cancel` 文本，ConPTY 下 PSReadLine 常常不写回；
  改成「中断后 3 秒内新命令能否跑通」——中断没生效的话必须等 `Start-Sleep` 的 30 秒，必 FAIL。

## 二、结果（同一台机器、同一个 shell、同一套判据）

| 项 | node-pty 1.1.0（旧） | MiniPty 1.7.1 in-box（新） | 判据 |
|---|---|---|---|
| 敲键往返 P50 | **17.5 ms** | **16.1 ms** | 一致即过 |
| P90 / P95 | 47.9 / 54.6 ms | 32.1 / 34.9 ms | — |
| 中文输出 | ok | ok | 不乱码 |
| Tab 补全（PSReadLine） | ok | ok | `Get-Chi`+Tab → `Get-ChildItem` |
| 历史 ↑ 重跑 | ok | ok | 重跑出原结果 |
| Ctrl+C 后恢复 | 227 ms | 221 ms | 3 秒内可跑新命令 |
| AOT 体积增量 | — | **≈ 0**（−35 KB，裁剪噪声内） | 不显著增大 |
| 额外原生文件 | — | **无**（Windows in-box） | 打包不多文件 |

体积的三个产物（同 TFM `net11.0`、同裁剪参数、`-r win-x64 -p:PublishAot=true`）：

| 产物 | 大小 |
|---|---|
| 空基线（只有 `Console.WriteLine`） | 1,102,848 B（1.05 MiB） |
| 同形状基线（async + `Process` + `Stopwatch`，不引 MiniPty） | 1,960,448 B（1.87 MiB） |
| 探针（同形状 + MiniPty） | 1,925,120 B（1.84 MiB） |

**递减这一现象要读懂**：同形状基线比含 MiniPty 的探针还大 35 KB，说明「体积差」主要由
程序形状（`Process` vs `Pty` 拉进来的运行时面）决定，MiniPty 本身在 AOT 下几乎不增重，
且 in-box 运行不需要任何旁挂文件（publish 目录里只有一个 `.exe`，没有 `.dll`）。

## 三、局限（不许拿这份当「全部通过」）

1. **本机 shell 是 Windows PowerShell 5.1**，不是老大装的 pwsh 7。
   `pwsh.exe` 在 PATH、`%ProgramFiles%\PowerShell\7`、`%LOCALAPPDATA%\Microsoft\WindowsApps`
   三处都找不到 —— 这条与 T-544 的验收相关，另记，不在本探针里吞掉。
   PSReadLine 版本不同行为会变，**pwsh 7 的对照要在装得上的机器补一次**。
2. 只测 Windows x64。Linux / macOS 的 `libminipty_unix.*` 是另一套原生文件，未测。
3. 样本 30 次，P95 抖动大；P50 才是稳定量。
4. **in-box 的往返由 ConPTY 自己的重绘帧调度决定**，换哪个库都一样（README 的 benchmark 里
   `PortaPty` in-box 也是 14.3 ms 量级）。out-of-band 能到 0.2 ms，但要 `conpty.dll` +
   `OpenConsole.exe`，本轮老大定「先两个都在」，不引。

## 四、复现

```powershell
# C# 侧（MiniPty in-box）
cd scripts/probes/minpty-probe
dotnet run -c Debug -- all

# 旧后端对照组（node-pty，同一套判据）
node scripts/probes/minpty-probe/node-baseline.mjs 30

# 打包增量
dotnet publish scripts/probes/minpty-probe            -c Release -r win-x64 -p:PublishAot=true
dotnet publish scripts/probes/minpty-aot-baseline     -c Release -r win-x64 -p:PublishAot=true
dotnet publish scripts/probes/minpty-shape-baseline   -c Release -r win-x64 -p:PublishAot=true
```

## 五、对刀 1–4 的意义

- 刀 1（后端契约抽层）可以开工：行为判据全部一致，抽层不会改变用户看到的东西；
- 刀 2 的 MiniPty 实现不用考虑 out-of-band，也不用随包带原生文件 —— 体积与部署都干净；
- **不要把「延迟」写进迁移收益**。真正的收益是：终端不随 sidecar 生死、shell 选择收成一份。
  谁要拿延迟当理由，先看第二节的 P50。

## 六、备注：本机 pwsh 找不到（待查，不并进本探针结论）

`Get-Command pwsh` 无结果；`C:\Program Files\PowerShell\7`、`%LOCALAPPDATA%\Programs\PowerShell`、
`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` 均不存在。老大 2026-12-02 说「powershell7 已经安装
也选择了，agent 用 bash 也是 7」。两种可能：装在非标准路径（设置里记了绝对路径），或已卸载。
**这直接影响 T-544 的真机验收能否复现**，需要单独取证（读 `~/.wishful-work*/` 里的 `defaultShell` /
`pwshRuntime` 落盘值）。
