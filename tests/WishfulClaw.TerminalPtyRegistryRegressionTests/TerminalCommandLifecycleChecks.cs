using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-568 / T-569 / T-573 · **纯函数层**：壳名判定。
/// </summary>
/// <remarks>
/// <para>
/// 本文件与 <c>TerminalReuseChecks.cs</c> 是同一个类的两半（<c>partial</c>），
/// 按「能不能在没有 pty 的机器上跑」切开（2026-12-03，拆之前 626 行，撞了 500 行门禁）：
/// </para>
/// <list type="bullet">
/// <item><b>这里</b> —— 不 spawn 进程，纯字符串进出，任何机器都能跑，失败信息也最短；</item>
/// <item><b>那里</b> —— 要真 ConPTY，`PtyBackend.IsSupported` 为假时整段跳过。</item>
/// </list>
/// <para>
/// 拆的边界是「要不要真终端」，不是「功能相近」：混在一起时，一台没有 ConPTY 的机器
/// 会把纯函数那几十条也一起跳过，于是数字好看、覆盖是空的。
/// </para>
/// <para>
/// **T-573 刀 5 退役说明**（2026-12-03 16:12 老大定方向）：锚点包装已整个退役 ——
/// 写进 shell 的就是命令原文，不在 stdout 里塞任何我们的东西。原先在这里验的
/// <c>Wrap</c> / <c>ObserveFinished</c> / <c>NewToken</c> / <c>IsWellFormedToken</c> 四条
/// 连同被测函数一起删除，不是「暂时跳过」。它们守的行为（同一条慢命令不许执行两遍）
/// 改由 <c>TerminalReuseChecks.AssertSlowCommandDoesNotRunTwice</c> 在真 pty 上验，
/// 那一层才是缺陷真正出现的地方（记忆 #61：判据落在出问题的入口）。
/// </para>
/// </remarks>
internal static partial class TerminalReuseChecks
{
    private static void AssertIsPowerShellReadsTheFileName()
    {
        Assert("pwsh.exe 带路径也认", TerminalCommandLifecycle.IsPowerShell(@"C:\Users\a\.wishful-work\runtime\pwsh\7.7.0\pwsh.exe"));
        Assert("powershell.exe 认", TerminalCommandLifecycle.IsPowerShell(@"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"));
        Assert("裸名 pwsh 认", TerminalCommandLifecycle.IsPowerShell("pwsh"));
        Assert("cmd.exe 不认", !TerminalCommandLifecycle.IsPowerShell(@"C:\Windows\system32\cmd.exe"));
        Assert("空壳名不认", !TerminalCommandLifecycle.IsPowerShell(string.Empty));
    }
}
