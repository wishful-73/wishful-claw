namespace WishfulClaw.Agent;

using System.Text;

/// <summary>
/// <see cref="ProtocolLeakStreamFilter"/> 的纯函数部分：判断「`&lt;` 后面这串到底像不像协议标签」。
///
/// 拆出来的理由只有一个：这些函数**不碰状态、不碰缓冲区**，只吃一个已小写化的字符串吐结论。
/// 留在状态机里会让人误以为它们依赖 <c>_pending</c>，读代码时得多花力气才能确认没有副作用。
///
/// DSML 形态是这里的全部复杂度来源 —— 模型有时候不吐 <c>&lt;invoke&gt;</c>，而是
/// <c>&lt;｜｜DSML｜｜ invoke&gt;</c>，标签名前面多一层分隔符。所有剥前缀的逻辑都是为了
/// 让这两种形态在判定时归一。
/// </summary>
internal static class ProtocolLeakPrefixes
{
    /// <summary>全角 / 半角两种分隔符写法（已小写）。</summary>
    private static readonly string[] DsmlMarkers = ["｜｜dsml｜｜", "||dsml||"];

    /// <summary>
    /// 给一段 `<` 之后的探测串下结论。
    /// </summary>
    internal static PrefixVerdict Classify(string probe)
    {
        // 分隔符本身还没收全（`｜｜dsml` 这种）、或者分隔符收全了但后面**还没出现标签名**
        // （`｜｜dsml｜｜ `）时，**都必须先等**：这时判 Match 就进了 InTag，
        // `_tagOpensParameter` 只能拿到空串、判成 false ⇒ 紧接着的参数值被当正文吐到界面上。
        var body = probe.StartsWith('/') ? probe[1..] : probe;
        if (IsDsmlPartial(body) || (body.Length > 0 && StripDsmlPrefix(body).Length == 0))
        {
            return PrefixVerdict.Inconclusive;
        }

        var inconclusive = false;
        foreach (var candidate in PrefixCandidates(probe))
        {
            foreach (var prefix in ProtocolLeakTags.Prefixes)
            {
                if (candidate.StartsWith(prefix, StringComparison.Ordinal))
                {
                    return PrefixVerdict.Match;
                }

                if (prefix.StartsWith(candidate, StringComparison.Ordinal))
                {
                    inconclusive = true;
                }
            }
        }

        return inconclusive ? PrefixVerdict.Inconclusive : PrefixVerdict.NotMatch;
    }

    /// <summary>
    /// 剥掉 `<` 之后的**可选**全角分隔符，返回剩下的部分（入参必须已是小写）。
    ///
    /// 只剥 `｜｜DSML｜｜` / `|DSML|` 这一类；不是这个形态原样返回 —— 正文里真出现
    /// 竖线（表格、Markdown）时不能动。
    /// </summary>
    internal static string StripDsmlPrefix(string value)
    {
        var i = SkipBars(value, 0);
        if (i == 0)
        {
            return value;
        }

        while (i < value.Length && char.IsWhiteSpace(value[i]))
        {
            i++;
        }

        if (!MatchesLower(value, i, "dsml"))
        {
            return value;
        }

        i += 4;
        var afterBars = SkipBars(value, i);
        if (afterBars == i)
        {
            return value;
        }

        i = afterBars;
        while (i < value.Length && char.IsWhiteSpace(value[i]))
        {
            i++;
        }

        return value[i..];
    }

    /// <summary>
    /// <paramref name="probe"/> 是不是 `｜｜DSML｜｜` 的**未收全**前缀（含半角竖线写法）。
    /// 是 ⇒ 现在还不能判，等标签名进来再说。
    /// </summary>
    private static bool IsDsmlPartial(string probe)
    {
        if (probe.Length == 0)
        {
            return false;
        }

        foreach (var marker in DsmlMarkers)
        {
            if (marker.StartsWith(probe, StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>
    /// `<` 之后可能出现的几种「标签开头」写法。
    ///
    /// 闭合标签 `&lt;/…` 和 DSML 形态都要在这里归一，否则会漏判：
    /// `&lt;/｜｜DSML｜｜ invoke&gt;` 裸着比，既不以 `/invoke` 开头，也不以 `｜｜dsml` 开头
    /// —— 一个前缀都不命中，整块收尾标签就被吐到正文里了。
    /// </summary>
    private static string[] PrefixCandidates(string probe)
    {
        if (probe.Length == 0)
        {
            return [probe];
        }

        var body = probe[0] == '/' ? probe[1..] : probe;
        if (body.Length == 0)
        {
            return [probe];
        }

        var stripped = StripDsmlPrefix(body);

        // 剥得动 ⇒ 后面确实是一层分隔符，此时**只认剥出来的标签名**。
        // 拿原文去比会命中前缀表里的 `｜｜dsml`（那条是给文末半截标签用的），
        // 于是 `｜｜dsml｜｜ i` 被当成完整标签提前 Match —— 标签名还没到就进了 InTag。
        if (!string.Equals(stripped, body, StringComparison.Ordinal))
        {
            return [stripped];
        }

        return string.Equals(body, probe, StringComparison.Ordinal)
            ? [probe]
            : [probe, body];
    }

    /// <summary>字符串里从 <paramref name="start"/> 起跳过可选竖线分隔符，返回跳过后的位置。</summary>
    private static int SkipBars(string value, int start)
    {
        var i = start;
        var bars = 0;
        while (i < value.Length && (value[i] == '｜' || value[i] == '|') && bars < 2)
        {
            i++;
            bars++;
        }

        return bars > 0 ? i : start;
    }

    /// <summary>从 <paramref name="index"/> 起是否匹配 <paramref name="value"/>（小写，忽略大小写）。</summary>
    private static bool MatchesLower(string source, int index, string value)
    {
        if (index < 0 || index + value.Length > source.Length)
        {
            return false;
        }

        for (var j = 0; j < value.Length; j++)
        {
            if (char.ToLowerInvariant(source[index + j]) != value[j])
            {
                return false;
            }
        }

        return true;
    }
}

/// <summary>探测串的判定结论。</summary>
internal enum PrefixVerdict
{
    /// <summary>确定是协议标签开头。</summary>
    Match,

    /// <summary>确定不是协议标签，可以原样吐给用户。</summary>
    NotMatch,

    /// <summary>还判不准，等下一片增量。</summary>
    Inconclusive
}
