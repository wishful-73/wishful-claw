namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// 「上一次交给 shell 的那条命令，现在还在跑吗」——C# 侧的判据（T-568）。
/// </summary>
/// <remarks>
/// <para>
/// **T-573 刀 5（老大 2026-12-03 16:12）之后，本类只剩壳名判定。**
/// 原来这里承担「往命令尾巴上拼 <c>__WC_DONE_&lt;token&gt;__</c> 锚点」和「在输出里认出它」两件事。
/// 锚点确实能精确回答「跑完没」，但它是**我们程序的参数**，却写进了 shell，
/// 于是必然出现在回显与输出里；shell 一旦折行重绘，任何事后剔除都不可靠
/// （2026-12-03 实测：同一条断言连续 4 次失败）。
/// </para>
/// <para>
/// 老大的口径是「命令与反馈都原样，我们自己的参数是结构化数据，不参与文本」。
/// 那就别写进去 —— **不往 stdout 塞东西，就不需要事后拿掉任何东西**。
/// </para>
/// <para>
/// **T-573 刀 6（2026-12-03 17:48）之后，连「沉默窗口」也不再做决策**：
/// 是否复用同一个 tab 由调用方显式给 <c>terminalId</c> 决定，不由我们猜。
/// 那个启发式只剩一个用途 —— 回执里的 <c>commandRunning</c>，见 <see cref="TerminalManager.CommandRunningOf"/>。
/// </para>
/// <para>
/// 代价照实记：完成判定从「确定性信号」降级为**启发式**，长静默命令（<c>Start-Sleep 120</c>）
/// 会被误判成已结束。它已经不再驱动任何决策，只影响回执里那一个提示字段。
/// </para>
/// </remarks>
internal static class TerminalCommandLifecycle
{
    /// <summary>
    /// 这个 shell 是不是 PowerShell（`powershell.exe` / `pwsh.exe`，含带路径的形式）。
    /// 口径与 TS 侧 `isPowerShell` 一致：只看文件名，不看参数。
    /// </summary>
    internal static bool IsPowerShell(string shell)
    {
        if (string.IsNullOrWhiteSpace(shell)) return false;

        var trimmed = shell.Trim();
        var cut = trimmed.LastIndexOfAny(['\\', '/']);
        var name = cut >= 0 && cut + 1 < trimmed.Length ? trimmed[(cut + 1)..] : trimmed;

        return name.Equals("powershell.exe", StringComparison.OrdinalIgnoreCase)
            || name.Equals("powershell", StringComparison.OrdinalIgnoreCase)
            || name.Equals("pwsh.exe", StringComparison.OrdinalIgnoreCase)
            || name.Equals("pwsh", StringComparison.OrdinalIgnoreCase);
    }
}
