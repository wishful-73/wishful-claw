namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// 决定「这次该试哪个 shell」——把 <c>spec.Shell</c> 与注入的 <c>WISHFUL_SHELL</c> 合成一个首选项。
/// </summary>
/// <remarks>
/// <para>
/// **为什么需要这一层（T-567）**：壳侧 <c>pwsh_shell.rs</c> 已经把「用户选了 pwsh」翻译成
/// 数据目录里那份解释器的绝对路径，并以 <c>WISHFUL_SHELL</c> 注入给 worker —— 那是 T-527 §8.4
/// 定下的**唯一注入点**。可 C# 终端的候选链只看 <c>spec.Shell</c>，而 agent 的
/// <c>terminal:start</c> 根本不带这个字段，于是首项为空、第二项 <c>powershell.exe</c> 直接命中
/// —— 设置里选了 7，agent 起的常驻终端却是 5.1。
/// </para>
/// <para>
/// **这里不做翻译**（数据目录 → 系统安装那套判断只有 <c>pwsh_shell.rs</c> 一份）。本类只回答
/// 「这两个值里用哪个」，路径仍然是壳侧算出来的那一个。所以在 C# 里多加一份口径是不可能发生的 ——
/// 它只搬运，不解释。
/// </para>
/// <para>
/// 纯函数、不读环境，<paramref name="envShell"/> 由调用方给：跑测的机器上真装着 pwsh 7 也不会
/// 让断言飘（与 <c>pwsh_shell.rs</c> 的 <c>resolve_shell_from_settings_with</c> 同一手法）。
/// </para>
/// </remarks>
internal static class TerminalShellPreference
{
    /// <summary>
    /// 换用 <paramref name="envShell"/> 的两个前提，缺一不可：
    ///
    /// 1. 调用方**没指定** shell（<c>terminal:start</c> 就是这种情况），或者指定的只是一个裸名
    ///    <c>pwsh</c> / <c>pwsh.exe</c> —— 裸名要靠 PATH 解析，而那正是「不能依赖操作系统 path」
    ///    要躲开的东西；
    /// 2. <paramref name="envShell"/> 本身也指向 pwsh。
    ///
    /// 带目录的显式路径一律原样放行：用户（或渲染层已经翻译过的那份）说了算，不改写它。
    /// 第二条是为了不把 <c>cmd</c> / <c>powershell</c> 的意图悄悄换成 pwsh。
    /// </summary>
    public static string Resolve(string? requested, string? envShell)
    {
        var requestedPath = requested?.Trim();
        if (string.IsNullOrEmpty(requestedPath)) return UseEnv(envShell);
        // 显式路径：不碰。
        if (requestedPath.Contains('\\') || requestedPath.Contains('/')) return requestedPath;
        // 裸名但不是 pwsh：那是用户/agent 明确要的另一个 shell，不换。
        if (!IsPwshName(requestedPath)) return requestedPath;
        // 裸名 pwsh：只在环境里那份确实也是 pwsh 时才换成绝对路径。
        return IsPwshName(envShell) ? UseEnv(envShell) : requestedPath;
    }

    private static string UseEnv(string? envShell) => envShell?.Trim() ?? string.Empty;

    /// <summary>
    /// 名字判定，口径与 <c>src/host/lib/pwsh-runtime.ts:isPwshCommand</c> 一致：
    /// 只认 <c>pwsh</c> / <c>pwsh.exe</c>，<c>mypwsh.exe</c> 不算。
    /// </summary>
    private static bool IsPwshName(string? shell)
    {
        var name = FileName(shell);
        return name is "pwsh" or "pwsh.exe";
    }

    private static string FileName(string? shell)
    {
        var trimmed = shell?.Trim();
        if (string.IsNullOrEmpty(trimmed)) return string.Empty;
        var cut = trimmed.LastIndexOfAny(['\\', '/']);
        var baseName = cut >= 0 ? trimmed[(cut + 1)..] : trimmed;
        return baseName.ToLowerInvariant();
    }
}
