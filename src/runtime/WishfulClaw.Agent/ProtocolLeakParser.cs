namespace WishfulClaw.Agent;

using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

/// <summary>
/// 协议标签的**唯一**前缀表（T-312）。
///
/// 两个消费方：<see cref="ProtocolLeakStreamFilter"/> 拿它判「这片 delta 是不是标签开头」，
/// <see cref="ProtocolLeakParser"/> 拿它清「被截断在半截标签上」的尾巴。
/// 分两处写就等于两处会不同步 —— 加新形态只改这里。
///
/// 全部小写比较。
/// </summary>
internal static class ProtocolLeakTags
{
    internal static readonly string[] Prefixes =
    [
        "invoke",
        "/invoke",
        "parameter",
        "/parameter",
        "function_calls",
        "/function_calls",
        "function_call",
        "/function_call",
        // DSML 的外壳，包着整组调用块：`<｜｜DSML｜｜ calls> … </｜｜DSML｜｜ calls>`。
        "calls",
        "/calls",
        "行动名称",
        "｜｜dsml",
        "｜dsml",
        "|dsml",
        "antml:"
    ];
}

/// <summary>
/// 从正文里救回「被写成文本的工具调用」（T-312）。
///
/// 现场：模型没走原生 `tool_calls` 通道，而是把调用原样写进 `content`：
///
/// <code>
/// &lt;行动名称=read_terminal&gt;
/// &lt;invoke name="Terminal"&gt;
/// &lt;parameter name="action"&gt;read&lt;/parameter&gt;
/// &lt;parameter name="terminalId"&gt;term-7f9b8883-…&lt;/parameter&gt;
/// &lt;/invoke&gt;
/// </code>
///
/// 后果比「显示难看」严重得多：`AgentLoop` 只看 `turn.ToolCalls`，正文里的调用它不认，
/// 于是这一轮按「纯文本回合」结束 —— **工具从来没执行**，agent 每轮都想读终端、每轮都被吞，
/// 只能反复输出「我继续等」。所以本类只做剥离是不够的，必须把调用**解析回真正的
/// `AgentRuntimeNativeToolCall`**，让它进正常执行链。
///
/// 取证方式（只读查正式库 `~/.wishful-claw/index.db`）：
/// `messages.content like '%&lt;invoke name=%'` 命中 1 条 assistant 消息，len=2245，
/// 正文末尾就是上面那段。worker 日志搜不到 —— 日志只记摘要，不记正文。
/// </summary>
internal static class ProtocolLeakParser
{
    /// <summary>
    /// 标签名前的**可选**全角分隔符（T-312 补）：DeepSeek 的原生协议没被上游剥干净时，
    /// 每个标签都会被它整个包住 —— `&lt;｜｜DSML｜｜ invoke name="Bash"&gt;`。
    ///
    /// 这是比原生形态危险得多的变种：`&lt;` 后面不进 `invoke` 而是进分隔符，按 `<invoke` 写的
    /// 正则**一个都匹配不到** ⇒ `Calls` 为空 ⇒ `AgentLoop` 当纯文本回合收尾 ⇒ **loop 直接停**。
    /// 同时流式过滤器认得 `｜｜dsml` 前缀、把整块吞掉 ⇒ 界面干干净净，光看显示发现不了。
    ///
    /// 竖线半角全角都收，1~2 个，两侧空白随意。
    /// </summary>
    private const string DsmlPrefix = @"(?:[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*)?";

    /// <summary>
    /// `<invoke name="X"> … </invoke>`。工具名限定 ASCII 标识符 —— 本仓工具名全是
    /// `Terminal` / `Bash` / `Read` 这种形态，放宽会误吃正文里正常的尖括号文本。
    /// </summary>
    private static readonly Regex InvokeBlock = new(
        @"<" + DsmlPrefix + @"invoke\s+name\s*=\s*[""']?([A-Za-z0-9_\-\.]+)[""']?\s*>(?<body>.*?)</" + DsmlPrefix + @"invoke\s*>",
        RegexOptions.Singleline | RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static readonly Regex ParameterTag = new(
        @"<" + DsmlPrefix + @"parameter\s+name\s*=\s*[""']?([A-Za-z0-9_\-\.]+)[""']?\s*>(?<value>.*?)</" + DsmlPrefix + @"parameter\s*>",
        RegexOptions.Singleline | RegexOptions.Compiled | RegexOptions.IgnoreCase);

    /// <summary>
    /// 残留清理：调用块被摘掉之后，这些孤立标记不该留在正文里。
    ///
    /// - `<行动名称=…>` 是模型自造的中文前缀（跟真工具名无关，所以只删不解析）；
    /// - `calls` 是 DSML 的外壳，包着整组调用块，块被摘走后壳子还在；
    /// - 散落的分隔符本身也要清。
    /// </summary>
    private static readonly Regex StrayMarkers = new(
        @"(<行动名称\s*=[^>\r\n]*>" +
        @"|</?" + DsmlPrefix + @"(?:invoke|parameter|function_calls?|calls)\b[^>\r\n]*>" +
        @"|</?antml:[a-z_]+\s*>" +
        @"|｜｜DSML｜｜|<\|DSML\|>)",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    /// <summary>
    /// 剥掉协议标签，并把其中的调用解析回来。
    /// </summary>
    internal static ProtocolLeakResult Extract(string text)
    {
        if (string.IsNullOrEmpty(text) || !MayContainProtocolTag(text))
        {
            return new ProtocolLeakResult(text ?? string.Empty, [], false);
        }

        var calls = new List<ProtocolLeakCall>();
        var cleaned = InvokeBlock.Replace(text, match =>
        {
            var name = match.Groups[1].Value;
            var body = match.Groups["body"].Value;
            var arguments = ParseArguments(body);
            calls.Add(new ProtocolLeakCall(name, arguments));
            // 整块拿掉，连带吃掉紧邻的换行，避免正文留下大段空洞。
            return string.Empty;
        });

        var hadStrayMarkers = false;
        cleaned = StrayMarkers.Replace(cleaned, _ =>
        {
            hadStrayMarkers = true;
            return string.Empty;
        });

        // 摘掉块之后常留下「一行空、一行空」的尾巴，收成单尾。
        cleaned = TrailingBlankLines.Replace(cleaned, "\n").TrimEnd();

        // 被上游截断时标签会只剩半截（`<invoke name="Term`），完整块正则匹配不到。
        // 这类尾巴必须砍掉：留在正文里，用户看到的就是一条半截协议标签。
        var beforeTrim = cleaned;
        cleaned = TrimUnclosedTrailingTag(cleaned);
        if (cleaned.Length != beforeTrim.Length)
        {
            hadStrayMarkers = true;
        }

        return new ProtocolLeakResult(cleaned, calls, calls.Count > 0 || hadStrayMarkers);
    }

    /// <summary>
    /// 砍掉文末那段「开了头但没有 `&gt;`」的标签。
    ///
    /// 只认 <see cref="ProtocolLeakTags.Prefixes"/> 里的形态 —— 正文里真出现
    /// `a &lt; b` 这种裸尖括号（没有已知前缀）时原样保留，别把正常数学式吃掉。
    /// </summary>
    internal static string TrimUnclosedTrailingTag(string text)
    {
        var open = text.LastIndexOf('<');
        if (open < 0 || text.IndexOf('>', open) >= 0)
        {
            return text;
        }

        var tail = text[(open + 1)..];
        if (tail.Length == 0)
        {
            // 文末孤零零一个 `<`：标签既没名也没闭合，留着只会让渲染层当半截 HTML。
            return text[..open].TrimEnd();
        }

        var probe = (tail.Length > 32 ? tail[..32] : tail).ToLowerInvariant();

        foreach (var prefix in ProtocolLeakTags.Prefixes)
        {
            // 半截标签的两种形态：刚吐出前缀（`probe` 是前缀的前缀），
            // 或前缀之后已经带了 args（`probe` 以前缀开头）。
            if (prefix.StartsWith(probe, StringComparison.Ordinal) ||
                probe.StartsWith(prefix, StringComparison.Ordinal))
            {
                return text[..open].TrimEnd();
            }
        }

        return text;
    }

    private static readonly Regex TrailingBlankLines = new(@"[ \t]*\n(?:[ \t]*\n)+\z", RegexOptions.Compiled);

    private static List<KeyValuePair<string, string>> ParseArguments(string body)
    {
        var arguments = new List<KeyValuePair<string, string>>();
        foreach (Match match in ParameterTag.Matches(body))
        {
            arguments.Add(new KeyValuePair<string, string>(
                match.Groups[1].Value,
                match.Groups["value"].Value));
        }

        return arguments;
    }

    /// <summary>
    /// 低成本前置过滤：正文里连 `<` 都没有就根本不用跑正则。
    /// </summary>
    internal static bool MayContainProtocolTag(string text) =>
        text.Contains('<') || text.Contains('｜') || text.Contains('|');

    /// <summary>
    /// 把解析出来的调用转成原生调用记录。参数值先试 JSON 字面量（`5000` / `true`），
    /// 不行就当字符串 —— 工具侧读参数时两种都能处理，这里优先保留类型信息。
    /// </summary>
    internal static JsonElement BuildArgumentsJson(IReadOnlyList<KeyValuePair<string, string>> arguments)
    {
        var buffer = new MemoryStream();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            foreach (var (key, raw) in arguments)
            {
                writer.WritePropertyName(key);
                if (TryWriteJsonLiteral(writer, raw))
                {
                    continue;
                }

                writer.WriteStringValue(raw);
            }

            writer.WriteEndObject();
        }

        using var document = JsonDocument.Parse(buffer.ToArray());
        return document.RootElement.Clone();
    }

    private static bool TryWriteJsonLiteral(Utf8JsonWriter writer, string raw)
    {
        var trimmed = raw.Trim();
        if (trimmed.Length == 0 || trimmed.Length > 32)
        {
            return false;
        }

        // 只认标量字面量。对象/数组不在此列 —— 工具参数里几乎不出现，而误判代价更大。
        if (trimmed.Equals("true", StringComparison.OrdinalIgnoreCase))
        {
            writer.WriteBooleanValue(true);
            return true;
        }

        if (trimmed.Equals("false", StringComparison.OrdinalIgnoreCase))
        {
            writer.WriteBooleanValue(false);
            return true;
        }

        if (trimmed.Equals("null", StringComparison.OrdinalIgnoreCase))
        {
            writer.WriteNullValue();
            return true;
        }

        // 数字字面量判定：以数字或负号开头；但 `007`、`0x1f` 这类伪数字留成字符串。
        var index = trimmed[0] == '-' ? 1 : 0;
        var numericCandidate =
            trimmed.Length > index && char.IsAsciiDigit(trimmed[index]) &&
            !(index == 0 && trimmed.Length > 1 && trimmed[0] == '0' && char.IsAsciiDigit(trimmed[1]));

        if (numericCandidate &&
            double.TryParse(
                trimmed,
                System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture,
                out var number))
        {
            writer.WriteNumberValue(number);
            return true;
        }

        return false;
    }
}

/// <summary>一次正文解析的结果：干净正文 + 救回来的调用 + 到底动没动过。</summary>
internal sealed record ProtocolLeakResult(
    string CleanText,
    IReadOnlyList<ProtocolLeakCall> Calls,
    bool Leaked);

/// <summary>文本形态的一次调用（参数还是原始字符串，交给 <see cref="ProtocolLeakParser.BuildArgumentsJson"/> 转 JSON）。</summary>
internal sealed record ProtocolLeakCall(
    string Name,
    IReadOnlyList<KeyValuePair<string, string>> Arguments);
