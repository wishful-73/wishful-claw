namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// 起 shell 时的命令行参数（T-607）。**与 TS 侧 `getLaunchArgs` 同一条规则，两处必须逐字一致。**
/// </summary>
/// <remarks>
/// <para>
/// ## 为什么要给 agent 起的 PowerShell 多带一句
/// </para>
/// <para>
/// 现象（T-607）：新 tab 的 `read` 会带上**上一个 tab 敲的那条命令**（只有命令行，没有它的输出）。
/// 根因不是我们的读游标，是 PSReadLine 的**行内预测**（`PredictionSource = HistoryAndPlugin`，
/// pwsh 7.7 / PSReadLine 2.4.5 的默认）：它是画在屏幕上的灰色提示，被 ConPTY 一起重绘进了读缓冲。
/// 预测的来源是全局唯一的 `ConsoleHost_history.txt`，所以 A tab 敲的会出现在 B tab。
/// </para>
/// <para>
/// 老大 2026-12-08 15:05 拍定走「源头关掉」这条路：**不碰出口**（T-573 定的「原样交给模型」），
/// 让那条预测压根不产生。实测（`.wishful-work/notes/t607-prediction-probe.mjs`）：
/// 现状夹带 canary 1 次 → 带这句之后 0 次，且上箭头翻历史仍然可用、提示符与命令回显照常。
/// </para>
/// <para>
/// ## 为什么这里可以加参数，而 `-NoLogo` 不行
/// </para>
/// <para>
/// `-NoLogo` 会改**首屏输出**，让两条轨道的 `tail` 不一致（这就是它被写死不许加的原因）。
/// 这句 `-Command` 只改「预测开不开」，首屏仍然只有提示符 —— 预测本身不产生任何输出，
/// 关掉它等于少画一层 UI 装饰。而且它**只加在 agent 起的 tab 上**：用户自己开的 tab
/// 走 `pty/create`，不经过 <see cref="ForAgentStarted"/>，一个字不动。
/// </para>
/// </remarks>
public static class PtyLaunchArgs
{
    /// <summary>
    /// 关掉行内预测的那一句。
    /// </summary>
    /// <remarks>
    /// <para>
    /// `try/catch` 不是防御性编程的装饰：`-Command` 执行的那一刻 PSReadLine **可能还没加载**
    /// （它随首个提示符加载），那时 `Set-PSReadLineOption` 会抛。一个裸调用会让 agent 的 tab
    /// 在首屏就吐一条红色异常 —— 而那条异常本身又会进读缓冲，等于用新脏换旧脏。
    /// </para>
    /// <para>
    /// 实测（探针 B 段）：带这句时预测确实关掉了，说明 PSReadLine 在 `-Command` 阶段已就绪；
    /// `catch` 只是给「没装 PSReadLine / 老版本」留的兜底，那时什么也不会发生。
    /// </para>
    /// </remarks>
    public const string DisablePredictionCommand =
        "try { Set-PSReadLineOption -PredictionSource None } catch { }";

    /// <summary>
    /// 这条 shell 是不是 PowerShell 家族（`pwsh` / `powershell`，带不带 `.exe` 都算）。
    /// </summary>
    /// <remarks>
    /// 与 TS 侧 `isPowerShell` 同口径：只看文件名，不看目录 —— 用户把 pwsh 装到任何地方都认得。
    /// `cmd.exe` 没有 PSReadLine，不能给它加 PowerShell 的参数（会直接起不来）。
    /// </remarks>
    public static bool IsPowerShell(string? shell)
    {
        if (string.IsNullOrWhiteSpace(shell)) return false;
        var trimmed = shell.Trim();
        var cut = trimmed.LastIndexOfAny(['\\', '/']);
        var name = (cut >= 0 ? trimmed[(cut + 1)..] : trimmed).ToLowerInvariant();
        return name is "powershell.exe" or "powershell" or "pwsh.exe" or "pwsh";
    }

    /// <summary>
    /// 用户自己开的 tab（`terminal/create`）：**空参数**，逐字对着 TS 侧现状。
    /// </summary>
    /// <remarks>
    /// 这条轨道不加任何东西 —— 「agent 的 tab 与用户的 tab 是同一个对象」这句口径里，
    /// 用户那一半本来就该是最朴素的。T-607 只动 agent 那一半。
    /// </remarks>
    public static IReadOnlyList<string> ForUserStarted() => [];

    /// <summary>
    /// agent 起的 tab（`terminal/start`）：PowerShell 家族多带「关掉行内预测」这一句。
    /// </summary>
    /// <remarks>
    /// <para>
    /// **`-NoExit` 必须带**：否则 `-Command` 跑完 PowerShell 直接退出，pty 立刻结束，
    /// agent 拿到的是一个已经死掉的 tab。带上之后行为是「执行这一句，然后照常进交互」。
    /// </para>
    /// <para>
    /// **不带 `-NoProfile`**：那会让 agent 的 tab 与用户自己的 tab 环境不一致
    /// （`terminal-handlers.ts:324-333` 把这条理由写死过）。profile 照常加载，
    /// 所以 profile 里如果又开了预测，这里就压不住了 —— 探针验的是「照常加载 profile」的路径，
    /// 通过说明 profile 没有反向覆盖它。真被覆盖的话，那是用户在 profile 里明确要的，不该我们抢。
    /// </para>
    /// </remarks>
    public static IReadOnlyList<string> ForAgentStarted(string? shell)
    {
        if (!IsPowerShell(shell)) return [];
        return ["-NoExit", "-Command", DisablePredictionCommand];
    }
}
