namespace WishfulClaw.Agent;

using System.Text;

/// <summary>
/// 流式增量里的协议标签拦截器（T-312 第一刀的第二半）。
///
/// 光在回合结束时剥离不够：`assistantText` 是攒完才处理的，而 `text_delta` 早就一片片
/// 发到 UI 了 —— 用户会先眼睁睁看着标签打出来，再看着它消失。所以这里在**发送前**拦。
///
/// 难点是分片：模型吐 `<inv` 和 `oke name="Terminal">` 可能是两个 delta。做法是把
/// 「`<` 之后的未定部分」挂起来，够判断了再决定吞还是吐：
///
/// - 命中已知标签起始 ⇒ 进入吞状态；
/// - 明摆着不是标签（比如 `<` 后面是 `b>`）⇒ 原样吐出；
/// - 还在两者之间 ⇒ 继续等下一片。
///
/// 状态机有三态，少一个都不行：
///
/// 1. <see cref="FilterState.Plain"/>：普通正文。找 `<`，判前缀。
/// 2. <see cref="FilterState.InTag"/>：已吃掉 `<`，等 `>`。
/// 3. <see cref="FilterState.InParameterValue"/>：`&lt;parameter …&gt;` 之后**参数值本身**要吞到
///    `&lt;/parameter&gt;`。
///
/// 第 3 态是踩出来的：只有 1/2 两态时，`&lt;parameter name="action"&gt;read&lt;/parameter&gt;` 里的
/// `read` 会被当成块外正文吐出去 —— 用户看到半截调用、隐藏了另一半。
/// 参数值还可能自带尖括号（`echo "&lt;a&gt;"`），所以这一态只看 `&lt;/parameter`，不看 `<`。
///
/// <see cref="FilterState.AfterTag"/> 是第 4 态，专管「标签之间的空白」：
/// `&lt;invoke …&gt;\n&lt;parameter …&gt;` 那个换行属于块内分隔，吐出去会在正文里留空行。
///
/// 挂起是有上限的：正文里真出现一个永远等不到 `>` 的 `<`（数学比较、代码片段）时，
/// 攒够 <see cref="MaxPendingBeforeGiveUp"/> 字符就整体吐出，绝不无限期扣着用户的字。
/// </summary>
internal sealed class ProtocolLeakStreamFilter
{
    /// <summary>挂起上限。超过这个长度还没判明，就当普通正文放行。</summary>
    private const int MaxPendingBeforeGiveUp = 2048;

    /// <summary>`<` 之后用来判前缀的探测长度，够覆盖最长的一个前缀即可。</summary>
    private const int ProbeLength = 24;

    /// <summary>参数值状态的结束标记（小写，比较时两侧都小写化）。</summary>
    private const string TagParameter = "parameter";

    private readonly StringBuilder _pending = new();

    private FilterState _state = FilterState.Plain;

    /// <summary>刚吃掉的这个标签是不是 `<parameter …>`。是则 `>` 之后要进参数值态。</summary>
    private bool _tagOpensParameter;

    /// <summary>喂一片增量，返回这一片里**确定可以给用户看**的部分（可能为空串）。</summary>
    internal string Feed(string delta)
    {
        if (string.IsNullOrEmpty(delta))
        {
            return string.Empty;
        }

        _pending.Append(delta);
        var output = new StringBuilder();

        while (_pending.Length > 0)
        {
            switch (_state)
            {
                case FilterState.InParameterValue:
                {
                    var close = IndexOfCloseParameterTag();
                    if (close < 0)
                    {
                        // 参数值里允许一切字符，包括尖括号和换行 —— 只等闭标签。
                        if (_pending.Length > MaxPendingBeforeGiveUp)
                        {
                            // 迟迟等不到闭标签 ⇒ 这不是参数，是正文。整体放行。
                            output.Append(_pending);
                            _pending.Clear();
                            _state = FilterState.Plain;
                        }

                        goto stateBreak;
                    }

                    // 砍掉参数值，留下 `</parameter…>` 交给 InTag 收尾。
                    _pending.Remove(0, close + 1); // +1 是 `<` 本身
                    _state = FilterState.InTag;
                    _tagOpensParameter = false;
                    continue;
                }

                case FilterState.InTag:
                {
                    var close = IndexOf('>');
                    if (close < 0)
                    {
                        if (!GiveUpIfHopeless(output))
                        {
                            goto stateBreak;
                        }

                        continue;
                    }

                    _pending.Remove(0, close + 1);
                    if (_tagOpensParameter)
                    {
                        _tagOpensParameter = false;
                        _state = FilterState.InParameterValue;
                    }
                    else
                    {
                        _state = FilterState.AfterTag;
                    }

                    continue;
                }

                case FilterState.AfterTag:
                {
                    // 跳过标签之间的空白。全是空白就等下一片 —— 万一后面还有标签，
                    // 这段空白属于块内分隔，不该吐给用户。
                    var next = 0;
                    while (next < _pending.Length && char.IsWhiteSpace(_pending[next]))
                    {
                        next++;
                    }

                    if (next >= _pending.Length)
                    {
                        goto stateBreak;
                    }

                    _pending.Remove(0, next);
                    _state = FilterState.Plain;
                    continue;
                }

                default:
                {
                    var open = IndexOf('<');
                    if (open < 0)
                    {
                        output.Append(_pending);
                        _pending.Clear();
                        goto stateBreak;
                    }

                    if (open > 0)
                    {
                        output.Append(_pending.ToString(0, open));
                        _pending.Remove(0, open);
                    }

                    var probeLength = Math.Min(_pending.Length - 1, ProbeLength);
                    var probe = _pending.ToString(1, probeLength).ToLowerInvariant();
                    var verdict = ClassifyPrefix(probe);

                    if (verdict == PrefixVerdict.Match)
                    {
                        _pending.Remove(0, 1); // 吃掉 '<'
                        _state = FilterState.InTag;
                        // DSML 形态下 probe 以分隔符开头，剥掉之后才看得见标签名。
                        _tagOpensParameter = StripDsmlPrefix(probe)
                            .StartsWith(TagParameter, StringComparison.Ordinal);
                        continue;
                    }

                    if (verdict == PrefixVerdict.NotMatch)
                    {
                        output.Append('<');
                        _pending.Remove(0, 1);
                        continue;
                    }

                    // 还判不准：等下一片。上限兜底。
                    if (!GiveUpIfHopeless(output))
                    {
                        goto stateBreak;
                    }

                    continue;
                }
            }

        stateBreak:
            break;
        }

        return output.ToString();
    }

    /// <summary>
    /// 回合结束时的收尾。
    ///
    /// 停在普通态 ⇒ 挂起的都是判不准的普通文本，吐出去；
    /// 停在标签态 ⇒ 模型输出被截断在半截标签上，这段**丢掉**（残缺标签给用户看没意义）。
    /// </summary>
    internal string Flush()
    {
        if (_pending.Length == 0)
        {
            _state = FilterState.Plain;
            _tagOpensParameter = false;
            return string.Empty;
        }

        var rest = _state == FilterState.Plain ? _pending.ToString() : string.Empty;
        _pending.Clear();
        _state = FilterState.Plain;
        _tagOpensParameter = false;
        return rest;
    }

    /// <summary>本片之后是否还有内容扣在缓冲区里（日志/诊断用）。</summary>
    internal int PendingLength => _pending.Length;

    /// <summary>
    /// 挂起超限兜底：把扣着的东西整体放行并复位。
    /// 返回 false 表示还没超限，调用方该停下等下一片。
    /// </summary>
    private bool GiveUpIfHopeless(StringBuilder output)
    {
        if (_pending.Length <= MaxPendingBeforeGiveUp)
        {
            return false;
        }

        output.Append(_pending);
        _pending.Clear();
        _state = FilterState.Plain;
        _tagOpensParameter = false;
        return true;
    }

    private int IndexOf(char value)
    {
        for (var i = 0; i < _pending.Length; i++)
        {
            if (_pending[i] == value)
            {
                return i;
            }
        }

        return -1;
    }

    /// <summary>
    /// 找参数值的闭标签 `&lt;/parameter`（T-312 补）。
    ///
    /// 不能直接找字面 `&lt;/parameter`：DSML 形态下闭标签是
    /// `&lt;/｜｜DSML｜｜ parameter&gt;`，中间夹着分隔符。只认字面量就永远等不到闭合，
    /// 参数值会被当正文整段吐到界面上（半截命令），状态机也跟着错位。
    ///
    /// 返回 `&lt;` 的下标；没找到返回 -1（含「分隔符还没收全」这种暂时判不准的情形）。
    /// </summary>
    private int IndexOfCloseParameterTag()
    {
        for (var i = 0; i + 1 < _pending.Length; i++)
        {
            if (_pending[i] != '<' || _pending[i + 1] != '/')
            {
                continue;
            }

            var after = i + 2;
            if (MatchesLower(after, TagParameter) || MatchesLower(SkipDsmlPrefixAt(after), TagParameter))
            {
                return i;
            }
        }

        return -1;
    }

    /// <summary>
    /// 剥掉 `&lt;` 之后的**可选**全角分隔符，返回剩下的部分（入参必须已是小写）。
    ///
    /// 只剥 `｜｜DSML｜｜` / `|DSML|` 这一类；不是这个形态原样返回 —— 正文里真出现
    /// 竖线（表格、Markdown）时不能动。
    /// </summary>
    private static string StripDsmlPrefix(string value)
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

    /// <summary>`SkipDsmlPrefixAt` 的字符串版：判前缀用，值已小写。</summary>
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

    /// <summary>
    /// 缓冲区版：从 <paramref name="start"/> 起跳过可选分隔符，返回跳过后的位置。
    /// 没命中分隔符原样返回（调用方靠「返回值是否变化」判断）。
    /// </summary>
    private int SkipDsmlPrefixAt(int start)
    {
        var i = start;
        var bars = 0;
        while (i < _pending.Length && (_pending[i] == '｜' || _pending[i] == '|') && bars < 2)
        {
            i++;
            bars++;
        }

        if (bars == 0)
        {
            return start;
        }

        while (i < _pending.Length && char.IsWhiteSpace(_pending[i]))
        {
            i++;
        }

        if (!MatchesLower(i, "dsml"))
        {
            return start;
        }

        i += 4;
        bars = 0;
        while (i < _pending.Length && (_pending[i] == '｜' || _pending[i] == '|') && bars < 2)
        {
            i++;
            bars++;
        }

        if (bars == 0)
        {
            return start;
        }

        while (i < _pending.Length && char.IsWhiteSpace(_pending[i]))
        {
            i++;
        }

        return i;
    }

    /// <summary>缓冲区里从 <paramref name="index"/> 起是否匹配 <paramref name="value"/>（小写，忽略大小写）。</summary>
    private bool MatchesLower(int index, string value)
    {
        if (index < 0 || index + value.Length > _pending.Length)
        {
            return false;
        }

        for (var j = 0; j < value.Length; j++)
        {
            if (char.ToLowerInvariant(_pending[index + j]) != value[j])
            {
                return false;
            }
        }

        return true;
    }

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

    private static PrefixVerdict ClassifyPrefix(string probe)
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

    /// <summary>全角 / 半角两种分隔符写法（已小写）。</summary>
    private static readonly string[] DsmlMarkers = ["｜｜dsml｜｜", "||dsml||"];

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

    private enum FilterState
    {
        /// <summary>普通正文。</summary>
        Plain,

        /// <summary>已吃掉 `<`，等 `>`。</summary>
        InTag,

        /// <summary>`&lt;parameter …&gt;` 的参数值，吞到 `&lt;/parameter&gt;`。</summary>
        InParameterValue,

        /// <summary>刚吃完一个标签，正跳过标签之间的空白。</summary>
        AfterTag
    }

    private enum PrefixVerdict
    {
        Match,
        NotMatch,
        Inconclusive
    }
}
