# 10 崩溃取证与启动追踪

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust |
| 状态 | `需重写` |
| Windows 实现 | `crash_guard.rs`（panic hook + `SetUnhandledExceptionFilter`）、`startup_trace.rs` |
| 依赖的 Windows 原语 | `SetUnhandledExceptionFilter`、`EXCEPTION_POINTERS`、`RaiseFailFastException`（栈溢出 `0xC0000374` 一类） |
| 其它平台等价物 | mac：信号 handler + `EXC_CRASH`、崩溃报告 `.ips`；linux：信号 handler + core dump / `backtrace` |
| 判据 | 三类崩溃（Rust panic / SEH 未处理异常 / 栈溢出）各自落盘可读；**进程被外部强杀（无任何回调）时也能从启动追踪看出死在哪一步** |

## 现状

模块头把「哪种崩溃走哪条捕获路径」列成了表，是这一域最重要的知识：

- Rust panic → `panic::set_hook`；
- SEH 未处理异常 → `SetUnhandledExceptionFilter`；
- **栈溢出 / `RaiseFailFastException`（`0xC0000374`）→ 两条路都不走**，不生成 WER 转储。

正因为存在「什么都抓不到」的第三类，才有 `startup_trace.rs`：把启动阶段逐步落盘，进程被静默干掉时从最后一条判断死在哪。

## 缺口

- 非 Windows 没有 SEH，等价物是信号 + 平台崩溃报告，**判据的第三类（无回调强杀）必须保留** —— 这是唯一能解释「应用无声消失」的手段。
- 崩溃转储的解析产物格式在三个平台各不相同，诊断面板若展示堆栈需要做一层归一。

## 备注

- 需求：T-262（崩溃取证）、壳进程静默消失的取证链设计（见 `docs/project-analysis-2026-11-11.md`，一次性快照）。
