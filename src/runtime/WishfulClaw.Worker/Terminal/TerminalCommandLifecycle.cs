namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// 「上一次交给 shell 的那条命令，现在还在跑吗」——C# 侧的判据（T-568）。
/// </summary>
/// <remarks>
/// <para>
/// **为什么需要它**：TS 侧的 <c>handleTerminalStart</c> 靠 <c>commandRunning</c> 决定复用哪条分支，
/// 而那个字段来自哨兵 <c>__WC_DONE_&lt;token&gt;__:&lt;code&gt;</c>。C# 侧从来没有这个判据，
/// 于是 <c>terminal/start</c> 一律新开、<c>reused:false</c> 是硬编码常量 ——
/// 同一条命令连发两次就多两个 tab。老大 2026-12-03 11:42 报的就是这个回归。
/// </para>
/// <para>
/// **与 TS 的差别只有一处**：只认 token 锚点，**不解析退出码**。
/// TS 那套 200+ 行正则里绝大部分是给「把退出码报给模型」服务的（PSReadLine 折行容错、
/// <c>$wcok</c> / <c>$wccode</c> / <c>$wcres</c> 的 wrapper 碎片）。本判据只需要回答
/// 二值问题 —— 命令结束了没有 —— 所以锚点必须是**确定字符串**，不做宽松匹配：
/// 宽松匹配会把「残影」也算成结束，而复用判断错一次的代价是把第二条命令打进还在跑第一条的 shell。
/// </para>
/// <para>
/// **为什么不解析 <c>$?</c>**：见 <c>docs/plans/t3-iter-15/requirements/T-568.md</c> §四否决 B。
/// 退出码要走 <c>TerminalSessionRecord</c>、要同步渲染层三处白名单，换不到本单要的行为。
/// </para>
/// </remarks>
internal static class TerminalCommandLifecycle
{
    /// <summary>哨兵前缀。与 TS 侧 `SENTINEL_PREFIX` 同字，但两侧各认各的（不共文件，不同语言）。</summary>
    internal const string SentinelPrefix = "__WC_DONE_";

    /// <summary>
    /// 本次命令的结束锚点。**只有这一个形态**：前缀 + 16 位十六进制 + 双下划线。
    /// </summary>
    /// <remarks>
    /// 刻意不吃「换行折行」的形态：折行是 PSReadLine 回显里**命令本身**的形态，
    /// 而锚点出现在**执行输出**里，那一行不会被折行拆开（长度 30 字符，80 列下放得下）。
    /// </remarks>
    internal const string SentinelSuffix = "__";

    /// <summary>
    /// 给命令套上结束锚点。返回原命令表示「这条命令没法安全地包」——
    /// 调用方据此把 <c>CommandRunning</c> 留在 null，退回「不知道就不复用」。
    /// </summary>
    /// <remarks>
    /// 不能包的两种情况与 TS 一致：
    /// <list type="bullet">
    /// <item>多行命令 —— <c>\r</c> 会把它切成几条，后半截哨兵会单独成一条命令；</item>
    /// <item>空命令。</item>
    /// </list>
    /// PowerShell 下不加 <c>(...)</c>：分组运算符会捕获 stdout 并按控制台编码转字符串，
    /// 把外部程序的中文输出弄乱（T-332 实测，本仓 2026-11-16 复现）。
    /// </remarks>
    internal static string Wrap(string command, string sentinelToken, bool isPowerShell)
    {
        var trimmed = command.Trim();
        if (trimmed.Length == 0 || trimmed.Contains('\r') || trimmed.Contains('\n'))
        {
            return command;
        }

        var marker = SentinelPrefix + sentinelToken + SentinelSuffix;

        // 分号是 PowerShell 与 cmd 都认的语句分隔符；锚点本身只用 `echo` / `Write-Output`
        // 这种两边都有的写法。PowerShell 用 Write-Output 是因为 cmd 的 `echo` 在 PS 里是别名，
        // 输出对象与输出字符串的回显形状不同，实测用 Write-Output 最稳。
        return isPowerShell
            ? $"{command.Trim()} ; Write-Output \"{marker}\""
            : $"{command.Trim()} & echo {marker}";
    }

    /// <summary>
    /// 从一段输出里判断「本次命令是否已结束」。命中就返回 true。
    /// </summary>
    /// <remarks>
    /// <para>
    /// **只认传进来的这个 token**：账本里可能残留上一条命令的锚点（同一 tab 复用后，
    /// 缓冲里还留着上一轮的输出）。若按前缀泛匹配，第二次复用会立刻被判成「已结束」，
    /// 于是同一条命令被反复重敲。这条是 T-568 最容易写错的地方，断言里单独钉了一条。
    /// </para>
    /// <para>
    /// **而且必须「成行出现」（T-570 缺陷 3，2026-12-03 真机拓出来的）**：
    /// PSReadLine 会把整条命令行回显一遍，而回显里就带着锚点字串 —— 只看 <c>Contains</c>
    /// 会把「刚写下去」当成「已跑完」，命令还在 <c>Start-Sleep</c> 里时同命令再来一发
    /// 就命中 idle 分支重敲，**同一条命令真的执行两遍**。
    /// </para>
    /// <para>
    /// 区分回显与执行输出的根据，是实测出来的形态（不是猜的，2026-12-03 从真实 pty 缓冲拓印）：
    /// <code>
    /// 回显行: ESC[93mWrite-Output ESC[36m"__WC_DONE_38bba99e0491c4bf__"&lt;CR&gt;&lt;LF&gt;
    /// 输出行: ESC[mECHO-1&lt;CR&gt;&lt;LF&gt;__WC_DONE_38bba99e0491c4bf__&lt;CR&gt;&lt;LF&gt;PS C:\...&gt;
    /// </code>
    /// 回显里锚点被**引号包着**（因为我们写的就是 <c>Write-Output "…"</c>），
    /// 执行输出的锚点是**裸的、独占一行**。所以要求前后都是行边界，回显自然落榜。
    /// </para>
    /// <para>
    /// **T-571 补充：能先问登记簿就先问。** 上面那套行边界判据是「靠形态分回显 / 输出」，
    /// 登记簿里已经存了「回显长什么样」（就是 <paramref name="echoedLine"/>），
    /// 直接等值比对更结实 —— 不依赖引号位置、不依赖 ANSI 前缀、不依赖行边界。
    /// 传了就先用它，没传则退回行边界判据（兼容旧调用点）。
    /// </para>
    /// </remarks>
    internal static bool ObserveFinished(string text, string sentinelToken, string? echoedLine = null)
    {
        if (text.Length == 0 || sentinelToken.Length == 0) return false;

        var marker = SentinelPrefix + sentinelToken + SentinelSuffix;

        // 快路径：连锚点字串都不在，肯定没结束。
        if (!text.Contains(marker, StringComparison.Ordinal)) return false;

        // T-571：先排掉回显行（等值比对，不猜形态）。
        var candidate = RemoveEchoLines(text, echoedLine);

        var at = 0;
        while (true)
        {
            var index = candidate.IndexOf(marker, at, StringComparison.Ordinal);
            if (index < 0) return false;
            if (IsMarkerOnItsOwnLine(candidate, index, marker.Length)) return true;
            at = index + marker.Length;
        }
    }

    /// <summary>
    /// 把「我们写下去的那一整行」的每一次回显出现都整行删掉（T-571）。
    /// </summary>
    /// <remarks>
    /// 回显行可能带 ANSI 颜色、可能前面还挂着提示符，所以按**行内包含**判：
    /// 一行里出现我们写下去的原文（去 ANSI 后）→ 这一行是回显，整行不算输出。
    /// 比「靠引号位置猜」结实，且不需要知道提示符长什么样。
    /// </remarks>
    private static string RemoveEchoLines(string text, string? echoedLine)
    {
        if (string.IsNullOrEmpty(echoedLine)) return text;

        var needle = echoedLine.Trim();
        if (needle.Length == 0) return text;

        var sb = new System.Text.StringBuilder(text.Length);
        var cursor = 0;
        while (cursor < text.Length)
        {
            var lineEnd = text.IndexOf('\n', cursor);
            var lineLength = (lineEnd < 0 ? text.Length : lineEnd + 1) - cursor;
            var line = text.Substring(cursor, lineLength);
            cursor += lineLength;

            if (!line.Contains(needle, StringComparison.Ordinal)) sb.Append(line);
        }

        return sb.ToString();
    }

    /// <summary>
    /// 锚点是不是「独占一行」：前一个字符是行首 / <c>\r</c> / <c>\n</c>，
    /// 后一个字符是 <c>\r</c> / <c>\n</c> / ESC / 末尾。
    /// </summary>
    /// <remarks>
    /// 两侧都要卡：只卡前侧会放过 cmd 的 <c>dir &amp; echo __WC_DONE_x__</c>（回显行里
    /// 锚点后面就是行尾，但前面是空格）；只卡后侧会放过 PowerShell 的引号回显（前面是空格）。
    /// </remarks>
    /// <remarks>
    /// <c>internal</c>（不是 private）：T-573 的 <see cref="TerminalTranscript"/> 用它闭区间。
    /// 区间判据与结否判定共用同一份 —— 各写一份迟早漂移，而漂移后两个结论会互相矛盾。
    /// </remarks>
    internal static bool IsMarkerOnItsOwnLine(string text, int index, int length)
    {
        var beforeOk = index == 0 || text[index - 1] is '\n' or '\r';
        if (!beforeOk) return false;

        var after = index + length;
        if (after >= text.Length) return true;

        // ANSI 序列可能紧跟在输出后面（实测 <CR><LF> 会先到，但不同 shell 不保证）。
        return text[after] is '\r' or '\n' or '\u001b';
    }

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

    /// <summary>
    /// 造一个新 token（16 位十六进制，与 TS 侧 `randomBytes(8).toString('hex')` 同长度）。
    /// </summary>
    internal static string NewToken()
    {
        Span<byte> bytes = stackalloc byte[8];
        Random.Shared.NextBytes(bytes);
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    /// <summary>token 是否是我们认得的那种形态（16 位十六进制小写）。</summary>
    internal static bool IsWellFormedToken(string token)
    {
        if (token.Length != 16) return false;
        foreach (var ch in token)
        {
            if (!char.IsAsciiDigit(ch) && !(ch >= 'a' && ch <= 'f')) return false;
        }

        return true;
    }
}
