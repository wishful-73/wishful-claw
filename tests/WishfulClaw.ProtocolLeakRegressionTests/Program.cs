using System.Text;
using System.Text.Json;
using WishfulClaw.Agent;

namespace WishfulClaw.ProtocolLeakRegressionTests;

/// <summary>
/// T-312 回归：模型把工具调用写成文本时，必须**救回成真调用**，而不只是把标签藏起来。
///
/// 现场（正式库 `~/.wishful-work/index.db` 实测）：一条 assistant 消息的 `content`
/// 里原样存着 `<invoke name="Terminal"><parameter …></invoke>`，`tool_calls` 是空的。
/// 后果不是「显示难看」——`AgentLoop` 只看 `turn.ToolCalls`，正文里的调用它不认，
/// 于是整轮按纯文本结束，工具从来没跑，agent 每轮都重复「我继续等」。
///
/// 所以这组断言的重点是 `Calls` 有没有解析出来、参数类型有没有保住，
/// 以及流式拦截器会不会把正常正文里的 `<` 吃掉。
/// </summary>
internal static class Program
{
    private static int _passed;

    public static int Main()
    {
        try
        {
            RunExtractSuite();
            RunDsmlWrappedSuite();
            RunStrayMarkerSuite();
            RunUnclosedTailSuite();
            RunArgumentsJsonSuite();
            RunStreamFilterRawTextSuite();
            RunStreamFilterTagSuite();
            RunStreamFilterDsmlSuite();
            RunStreamFilterSplitSuite();
            RunStreamFilterFlushSuite();

            Console.WriteLine($"ProtocolLeak regression checks passed: {_passed}");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"ProtocolLeak regression test failed: {ex}");
            return 1;
        }
    }

    // ── 正文剥离 + 调用救回 ─────────────────────────────────────────────────

    /// <summary>
    /// T-342：把 CRLF 归一成 LF，**仅供断言比对用**。
    ///
    /// 仓库 `core.autocrlf = true`，`.cs` 检出到 Windows 工作区是 CRLF，
    /// 而 C# 的 raw string literal **不做行尾归一** —— 字面量里的换行就是 `\r\n`。
    /// 解析器又原样透传（这是对的，见下），所以期望值必须同样过一道，否则断言必红。
    ///
    /// 注意：**不要在解析器里做这个归一**。参数值要原样回传给工具，
    /// `\r\n` 与 `\n` 在命令行里是不同的东西（同一单 §四「刻意不做」）。
    /// </summary>
    private static string Lf(string? text) => (text ?? string.Empty).Replace("\r\n", "\n");

    private static void RunExtractSuite()
    {
        // 现场原文的缩小版：中文前缀 + 一个 invoke 块 + 两个参数。
        var live = """
            我看一下终端。

            <行动名称=read_terminal>
            <invoke name="Terminal">
            <parameter name="action">read</parameter>
            <parameter name="terminalId">term-7f9b8883-abcd</parameter>
            </invoke>
            """;

        var result = ProtocolLeakParser.Extract(live);

        AssertEqual(1, result.Calls.Count, "现场样例解析出 1 个调用");
        AssertEqual("Terminal", result.Calls[0].Name, "工具名取 invoke 的 name 属性");
        AssertEqual(2, result.Calls[0].Arguments.Count, "两个参数都取到");
        AssertEqual("action", result.Calls[0].Arguments[0].Key, "第一个参数名");
        AssertEqual("read", result.Calls[0].Arguments[0].Value, "第一个参数值");
        AssertEqual("terminalId", result.Calls[0].Arguments[1].Key, "第二个参数名");
        AssertTrue(result.Leaked, "命中标签时 Leaked 必须为 true");
        AssertFalse(result.CleanText.Contains("<invoke", StringComparison.Ordinal), "剥离后不留 invoke 标签");
        AssertFalse(result.CleanText.Contains("<parameter", StringComparison.Ordinal), "剥离后不留 parameter 标签");
        AssertFalse(result.CleanText.Contains("行动名称", StringComparison.Ordinal), "剥离后不留中文前缀");
        AssertEqual("我看一下终端。", result.CleanText, "正文保留，尾巴空行收干净");

        // 没有标签的普通正文：一个字符都不许动。
        var plain = "普通回复，没有任何标签。\n第二行。";
        var plainResult = ProtocolLeakParser.Extract(plain);
        AssertEqual(plain, plainResult.CleanText, "普通正文原样返回");
        AssertEqual(0, plainResult.Calls.Count, "普通正文没有调用");
        AssertFalse(plainResult.Leaked, "普通正文 Leaked 为 false");

        // 空串 / null 不许炸。
        AssertEqual(string.Empty, ProtocolLeakParser.Extract(string.Empty).CleanText, "空串安全");
        AssertEqual(string.Empty, ProtocolLeakParser.Extract(null!).CleanText, "null 安全");

        // 多个调用块。
        var twoCalls = """
            <invoke name="Read"><parameter name="file_path">a.cs</parameter></invoke>
            <invoke name="Bash"><parameter name="command">ls</parameter></invoke>
            """;
        var twoResult = ProtocolLeakParser.Extract(twoCalls);
        AssertEqual(2, twoResult.Calls.Count, "两个 invoke 块都解析出来");
        AssertEqual("Read", twoResult.Calls[0].Name, "第一个调用是 Read");
        AssertEqual("Bash", twoResult.Calls[1].Name, "第二个调用是 Bash");
        AssertEqual(string.Empty, twoResult.CleanText, "两块都被剥离，正文为空");

        // 参数值里的尖括号和换行要原样保留 —— 代码片段当参数是常态。
        var withBrackets = """
            <invoke name="Bash"><parameter name="command">echo "<a>"
            ls -la</parameter></invoke>
            """;
        var bracketResult = ProtocolLeakParser.Extract(withBrackets);
        AssertEqual(1, bracketResult.Calls.Count, "含尖括号的参数值仍能解析");
        // T-342：raw string literal **不做行尾归一** —— Windows 检出（autocrlf=true）里
        // 它的换行就是 \r\n，而解析器原样透传。两边都过 Lf() 才能比较。
        AssertEqual(Lf("echo \"<a>\"\nls -la"), Lf(bracketResult.Calls[0].Arguments[0].Value), "参数值里的尖括号与换行原样保留");

        // T-342：钉住「解析器不归一 CRLF」这个**现状**。
        // 不是希望它坏，而是不希望有人「顺手」把 \r\n 改成 \n —— 那会改到工具真实收到的命令行。
        var crlf = "<invoke name=\"Bash\"><parameter name=\"command\">a\r\nb</parameter></invoke>";
        var crlfResult = ProtocolLeakParser.Extract(crlf);
        AssertEqual(1, crlfResult.Calls.Count, "CRLF 输入也能解析");
        AssertEqual("a\r\nb", crlfResult.Calls[0].Arguments[0].Value, "参数值里的 CRLF 原样透传（不做行尾归一）");

        // 正文里正常的数学比较不能被当成标签吃掉。
        var math = "当 n < 10 且 m > 3 时成立。";
        var mathResult = ProtocolLeakParser.Extract(math);
        AssertEqual(math, mathResult.CleanText, "裸尖括号的正文原样保留");
        AssertFalse(mathResult.Leaked, "裸尖括号不算泄漏");

        // 属性可以不带引号（弱模型常这么写）。
        var unquoted = """<invoke name=Terminal><parameter name=action>read</parameter></invoke>""";
        var unquotedResult = ProtocolLeakParser.Extract(unquoted);
        AssertEqual(1, unquotedResult.Calls.Count, "不带引号的 name 属性也能解析");
        AssertEqual("Terminal", unquotedResult.Calls[0].Name, "不带引号时工具名正确");
    }

    /// <summary>
    /// DSML 全角分隔符包住每个标签的形态（DeepSeek 原生协议没被上游剥干净时就这么进 content）：
    ///
    /// <code>
    /// &lt;｜｜DSML｜｜ calls&gt;
    /// &lt;｜｜DSML｜｜ invoke name="Bash"&gt;
    /// &lt;｜｜DSML｜｜ parameter name="command"&gt;ls&lt;/｜｜DSML｜｜ parameter&gt;
    /// &lt;/｜｜DSML｜｜ invoke&gt;
    /// &lt;/｜｜DSML｜｜ calls&gt;
    /// </code>
    ///
    /// 这形态比原生形态危险得多：`&lt;` 后面不进 `invoke` 而是进分隔符，按 `<invoke` 写的正则
    /// **一个都匹配不到** ⇒ `Calls` 为空 ⇒ `AgentLoop` 判定纯文本回合 ⇒ **loop 直接停**。
    /// 与此同时流式过滤器认得 `｜｜dsml` 前缀，把整块吞掉 ⇒ 界面上干干净净，
    /// 光看显示根本发现不了 —— 这就是「以为修好了，其实工具从来没跑」的现场。
    /// </summary>
    private static void RunDsmlWrappedSuite()
    {
        var live = """
            我先跑一条命令。
            <｜｜DSML｜｜ calls>
            <｜｜DSML｜｜ invoke name="Bash">
            <｜｜DSML｜｜ parameter name="command">cd D:\claw\wishful-work; ls</｜｜DSML｜｜ parameter>
            </｜｜DSML｜｜ invoke>
            </｜｜DSML｜｜ calls>
            """;

        var result = ProtocolLeakParser.Extract(live);
        AssertEqual(1, result.Calls.Count, "DSML 包裹的调用块要能解析出来");
        AssertEqual("Bash", result.Calls[0].Name, "DSML 形态下工具名正确");
        AssertEqual(1, result.Calls[0].Arguments.Count, "DSML 形态下取到参数");
        AssertEqual("command", result.Calls[0].Arguments[0].Key, "DSML 形态下参数名正确");
        AssertEqual(
            @"cd D:\claw\wishful-work; ls",
            result.Calls[0].Arguments[0].Value,
            "DSML 形态下参数值正确（闭标签带分隔符也不许截断）");
        AssertTrue(result.Leaked, "DSML 形态算泄漏");
        AssertEqual("我先跑一条命令。", result.CleanText, "DSML 外壳与整块都剥干净");
        AssertFalse(result.CleanText.Contains("DSML", StringComparison.Ordinal), "不残留分隔符");
        AssertFalse(result.CleanText.Contains("calls", StringComparison.Ordinal), "不残留 calls 外壳");

        // 尖括号写进参数字符串（代码片段当参数是常态），DSML 形态下也得原样保住。
        var withBrackets = """
            <｜｜DSML｜｜ invoke name="Bash">
            <｜｜DSML｜｜ parameter name="command">echo "<a>"
            ls -la</｜｜DSML｜｜ parameter>
            </｜｜DSML｜｜ invoke>
            """;
        var bracketResult = ProtocolLeakParser.Extract(withBrackets);
        AssertEqual(1, bracketResult.Calls.Count, "DSML 形态含尖括号参数仍能解析");
        AssertEqual(
            Lf("echo \"<a>\"\nls -la"),
            Lf(bracketResult.Calls[0].Arguments[0].Value),
            "DSML 形态参数字符串里的尖括号与换行原样保留");

        // 两种形态混着来（模型一轮里既写原生又写 DSML），两个都得救回来。
        var mixed = """
            <invoke name="Read"><parameter name="file_path">a.cs</parameter></invoke>
            <｜｜DSML｜｜ invoke name="Bash"><｜｜DSML｜｜ parameter name="command">ls</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>
            """;
        var mixedResult = ProtocolLeakParser.Extract(mixed);
        AssertEqual(2, mixedResult.Calls.Count, "原生形态与 DSML 形态同时被认出来");
        AssertEqual("Read", mixedResult.Calls[0].Name, "混合形态第一个调用");
        AssertEqual("Bash", mixedResult.Calls[1].Name, "混合形态第二个调用");
        AssertEqual(string.Empty, mixedResult.CleanText, "混合形态全部剥干净");
    }

    private static void RunStrayMarkerSuite()
    {
        // 只有孤立标记、没有完整 invoke 块（模型写到一半被截）：
        // 标签必须清掉，Leaked 必须为 true —— 但要如实报告没有救回任何调用。
        var stray = "我先看看。\n<行动名称=read_terminal>\n</invoke>";
        var result = ProtocolLeakParser.Extract(stray);
        AssertEqual(0, result.Calls.Count, "孤立标记不产生调用");
        AssertTrue(result.Leaked, "孤立标记也算泄漏");
        AssertEqual("我先看看。", result.CleanText, "孤立标记被清干净");

        // DSML 全角分隔符。
        var dsml = "开头｜｜DSML｜｜中间<invoke name=\"Read\"><parameter name=\"file_path\">x</parameter></invoke>结尾";
        var dsmlResult = ProtocolLeakParser.Extract(dsml);
        AssertEqual(1, dsmlResult.Calls.Count, "带 DSML 分隔符的调用仍能解析");
        AssertFalse(dsmlResult.CleanText.Contains("DSML", StringComparison.Ordinal), "DSML 分隔符被清掉");
        AssertTrue(dsmlResult.CleanText.Contains("开头", StringComparison.Ordinal), "前缀正文保留");
        AssertTrue(dsmlResult.CleanText.Contains("结尾", StringComparison.Ordinal), "后缀正文保留");
    }

    private static void RunUnclosedTailSuite()
    {
        // 上游在标签中间断开：`<invoke name="Term` 没有 `>`，完整块正则匹配不到，
        // 必须靠 TrimUnclosedTrailingTag 砍掉，否则用户看到半截标签。
        AssertEqual("正在处理", ProtocolLeakParser.TrimUnclosedTrailingTag("正在处理<inv"), "半截前缀被砍掉");
        AssertEqual("正在处理", ProtocolLeakParser.TrimUnclosedTrailingTag("正在处理<invoke name=\"Term"), "带属性的半截标签被砍掉");
        AssertEqual("正在处理", ProtocolLeakParser.TrimUnclosedTrailingTag("正在处理<parameter name=\"actio"), "半截 parameter 被砍掉");
        AssertEqual("正在处理", ProtocolLeakParser.TrimUnclosedTrailingTag("正在处理<"), "孤立左尖括号被砍掉");

        // 正常数学表达式一个字都不许动。
        AssertEqual("当 n < 10 时", ProtocolLeakParser.TrimUnclosedTrailingTag("当 n < 10 时"), "已闭合的比较式不动");
        AssertEqual("a < b", ProtocolLeakParser.TrimUnclosedTrailingTag("a < b"), "未闭合但非标签的尖括号不动");
        AssertEqual("末位尖括号 <tag> 在前", ProtocolLeakParser.TrimUnclosedTrailingTag("末位尖括号 <tag> 在前"), "最后的尖括号已闭合就不处理");

        // Extract 全链路上也要生效。
        var truncated = "我看一下<invoke name=\"Term";
        var result = ProtocolLeakParser.Extract(truncated);
        AssertEqual("我看一下", result.CleanText, "Extract 也会砍掉半截标签尾巴");
        AssertTrue(result.Leaked, "半截标签算泄漏");
        AssertEqual(0, result.Calls.Count, "半截标签救不回调用");
    }

    // ── 参数 JSON 化 ────────────────────────────────────────────────────────

    private static void RunArgumentsJsonSuite()
    {
        var json = BuildArgs(
            ("action", "read"),
            ("lineCount", "5000"),
            ("follow", "true"),
            ("dryRun", "false"),
            ("nothing", "null"),
            ("offset", "-3"),
            ("ratio", "0.5"));

        AssertEqual("read", json.GetProperty("action").GetString(), "普通字符串保持字符串");
        AssertEqual(JsonValueKind.Number, json.GetProperty("lineCount").ValueKind, "纯数字转成 number");
        AssertEqual(5000, json.GetProperty("lineCount").GetInt32(), "数字值正确");
        AssertEqual(JsonValueKind.True, json.GetProperty("follow").ValueKind, "true 转成 bool");
        AssertEqual(JsonValueKind.False, json.GetProperty("dryRun").ValueKind, "false 转成 bool");
        AssertEqual(JsonValueKind.Null, json.GetProperty("nothing").ValueKind, "null 转成 null");
        AssertEqual(-3, json.GetProperty("offset").GetInt32(), "负数转成 number");
        AssertEqual(0.5, json.GetProperty("ratio").GetDouble(), "小数转成 number");

        // 伪数字必须留字符串：`007` 变成 7 会改语义（权限位、编号），`0x1f` 变 0 更是灾难。
        var pseudo = BuildArgs(("perm", "007"), ("mask", "0x1f"), ("zip", "01234"));
        AssertEqual(JsonValueKind.String, pseudo.GetProperty("perm").ValueKind, "007 留成字符串");
        AssertEqual("007", pseudo.GetProperty("perm").GetString(), "007 内容不变");
        AssertEqual(JsonValueKind.String, pseudo.GetProperty("mask").ValueKind, "0x1f 留成字符串");
        AssertEqual("01234", pseudo.GetProperty("zip").GetString(), "前导零数字留成字符串");

        // 空对象 / 无参数调用不能炸（模型常写 ```<invoke name="Bash"></invoke>```）。
        var empty = ProtocolLeakParser.BuildArgumentsJson([]);
        AssertEqual(JsonValueKind.Object, empty.ValueKind, "无参数时仍是合法空对象");

        // 需要转义的字符必须被正确编码。
        var escaped = BuildArgs(("command", "echo \"hi\"\nrm -rf /tmp/x\t\\"));
        AssertEqual("echo \"hi\"\nrm -rf /tmp/x\t\\", escaped.GetProperty("command").GetString(), "引号/换行/制表/反斜杠往返一致");
    }

    // ── 流式拦截器：普通正文 ────────────────────────────────────────────────

    private static void RunStreamFilterRawTextSuite()
    {
        var filter = new ProtocolLeakStreamFilter();
        AssertEqual("你好", filter.Feed("你好"), "无标签的分片原样吐出");
        AssertEqual(0, filter.PendingLength, "吐完不留挂起");
        AssertEqual("", filter.Feed(""), "空分片安全");
        AssertEqual("", filter.Feed(null!), "null 分片安全");

        // 正文里带数学符号：分两片喂，`<` 落在片尾，必须等下一片判明后还原。
        var math = new ProtocolLeakStreamFilter();
        var first = math.Feed("当 n <");
        var second = math.Feed(" 10 时");
        AssertEqual("当 n ", first, "判不准的左尖括号先扣住");
        AssertEqual("< 10 时", second, "下一片判明后原样吐出");
        AssertEqual("当 n < 10 时", first + second, "拼起来与原文一致");

        // 片尾挂着 `<` 但后面紧跟的字符已经能排除协议标签：立刻放行，不白扣。
        var htmlish = new ProtocolLeakStreamFilter();
        var a = htmlish.Feed("见 <b");
        var b = htmlish.Feed("> 标签");
        AssertEqual("见 <b", a, "`<b` 不是协议标签前缀，立即放行");
        AssertEqual("> 标签", b, "后续分片照常吐出");
    }

    // ── 流式拦截器：标签 ────────────────────────────────────────────────────

    private static void RunStreamFilterTagSuite()
    {
        // 一整片里就含完整调用块：块内全吞，块外正文保留。
        var filter = new ProtocolLeakStreamFilter();
        var visible = filter.Feed(
            "我先读一下。<invoke name=\"Terminal\"><parameter name=\"action\">read</parameter></invoke>好。");
        AssertEqual("我先读一下。好。", visible, "块内吞掉，块外正文保留");

        // 连续两个标签块之间的换行也是块内分隔，不该吐出来。
        var multi = new ProtocolLeakStreamFilter();
        var multiVisible = multi.Feed(
            "看：<invoke name=\"Read\">\n<parameter name=\"file_path\">a.cs</parameter>\n</invoke>\n完。");
        AssertEqual("看：完。", multiVisible, "相邻标签块连同块间空白一起吞");

        // 中文前缀形态。
        var cn = new ProtocolLeakStreamFilter();
        AssertEqual("走了", cn.Feed("走了<行动名称=read_terminal>"), "中文前缀被吞");

        // `｜｜DSML｜｜` 这种全角分隔符**不**归过滤器管：它不是 `<tag>` 形态，
        // 形态变体又多（有的带尖括号、有的不带），在流里猜着吞容易把正文一起吃进去。
        // 它在流式过程中会短暂出现在正文里，回合结束时由 ProtocolLeakParser 剥离，
        // 落库 content 是干净的。这是有意的不对称，别当成漏修。
        var dsml = new ProtocolLeakStreamFilter();
        AssertEqual("甲｜｜DSML｜｜", dsml.Feed("甲｜｜DSML｜｜"), "全角 DSML 由 Parser 在回合末处理，过滤器放行");
    }

    // ── 流式拦截器：DSML 包裹形态 ──────────────────────────────────────────

    /// <summary>
    /// DSML 形态在流里的两处坑，都必须被这一组钉死：
    ///
    /// 1. **参数值不许漏**：`&lt;｜｜DSML｜｜ parameter …&gt;ls&lt;/｜｜DSML｜｜ parameter&gt;`，
    ///    闭标签带着分隔符。若只认 `&lt;/parameter`，就永远等不到闭合 ⇒ 参数值当正文吐出去，
    ///    界面出现半截命令。
    /// 2. **整块要吞干净**：外壳 `calls` / `invoke` 收尾之后不能留空白行。
    /// </summary>
    private static void RunStreamFilterDsmlSuite()
    {
        var block =
            "<｜｜DSML｜｜ invoke name=\"Bash\">" +
            "<｜｜DSML｜｜ parameter name=\"command\">ls -la</｜｜DSML｜｜ parameter>" +
            "</｜｜DSML｜｜ invoke>";

        var filter = new ProtocolLeakStreamFilter();
        var visible = filter.Feed("我跑一下。" + block + "完了。");
        AssertEqual("我跑一下。完了。", visible, "DSML 整块连带块间空白一起吞，参数值不许漏");

        // 逐字符喂 —— 模型流式输出一定会这么切。分隔符被切在中间是最坏情况。
        var charByChar = new ProtocolLeakStreamFilter();
        var collected = new StringBuilder();
        foreach (var ch in "甲" + block + "乙")
        {
            collected.Append(charByChar.Feed(ch.ToString()));
        }

        collected.Append(charByChar.Flush());
        AssertEqual("甲乙", collected.ToString(), "DSML 形态逐字符喂入也只吐块外正文");

        // 外壳 `calls` 包裹多个调用块：外壳本身也得吞掉，不能把 `<calls>` 留在正文里。
        var wrapped = new ProtocolLeakStreamFilter();
        var wrappedVisible = wrapped.Feed(
            "开始<｜｜DSML｜｜ calls>" + block + block + "</｜｜DSML｜｜ calls>结束");
        AssertEqual("开始结束", wrappedVisible, "calls 外壳与内部多个块全部吞掉");
    }

    // ── 流式拦截器：跨分片 ──────────────────────────────────────────────────

    private static void RunStreamFilterSplitSuite()
    {
        // 标签被切碎成多片 —— 模型流式输出一定会这么发生。
        // 断言口径：拼起来必须等于「块外正文」，片内任何一片都不许漏出标签字符。
        var filter = new ProtocolLeakStreamFilter();
        var visible = new StringBuilder();
        foreach (var piece in new[]
                 {
                     "先看", "<inv", "oke na", "me=\"Term", "inal\">", "<param", "eter name=\"action\">",
                     "read", "</param", "eter>", "</inv", "oke>", "再看"
                 })
        {
            visible.Append(filter.Feed(piece));
        }

        visible.Append(filter.Flush());
        AssertEqual("先看再看", visible.ToString(), "逐片喂入后只吐块外正文");

        // 前缀被切在一个字符上：`<` 单独一片，后面才补全成标签。
        // 这是最坏情况 —— 每个字符都是一片，判定必须靠挂起而不是靠运气。
        var charByChar = new ProtocolLeakStreamFilter();
        var leakedChars = new StringBuilder();
        foreach (var ch in "<invoke name=\"Read\"></invoke>尾")
        {
            leakedChars.Append(charByChar.Feed(ch.ToString()));
        }

        leakedChars.Append(charByChar.Flush());
        AssertEqual("尾", leakedChars.ToString(), "逐字符喂入后只吐块外正文");
    }

    // ── 流式拦截器：收尾 ────────────────────────────────────────────────────

    private static void RunStreamFilterFlushSuite()
    {
        // 结束时还扣着一段判不准的普通文本 ⇒ 必须吐出去，不能吞用户的字。
        var pending = new ProtocolLeakStreamFilter();
        AssertEqual("等", pending.Feed("等<"), "左尖括号挂起");
        AssertEqual("<", pending.Flush(), "收尾时把挂起的普通字符吐出来");
        AssertEqual("", pending.Flush(), "Flush 第二次为空");

        // 结束时断在半截标签上 ⇒ 这段丢掉（残缺标签给用户看没意义）。
        var truncated = new ProtocolLeakStreamFilter();
        AssertEqual("", truncated.Feed("<invoke name=\"Ter"), "半截标签全吞");
        AssertEqual("", truncated.Flush(), "截断的标签尾巴丢弃");

        // 收尾后状态必须复位，下一个回合还能用。
        var reused = new ProtocolLeakStreamFilter();
        reused.Feed("<invoke name=\"Read\">");
        reused.Flush();
        AssertEqual("新回合", reused.Feed("新回合"), "复位后能继续正常输出");
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    private static JsonElement BuildArgs(params (string Key, string Value)[] pairs)
    {
        var list = pairs
            .Select(p => new KeyValuePair<string, string>(p.Key, p.Value))
            .ToList();
        return ProtocolLeakParser.BuildArgumentsJson(list);
    }

    private static void AssertTrue(bool value, string what)
    {
        if (!value)
        {
            throw new InvalidOperationException($"expected true: {what}");
        }

        _passed++;
    }

    private static void AssertFalse(bool value, string what) => AssertTrue(!value, what);

    private static void AssertEqual(string expected, string? actual, string what)
    {
        if (!string.Equals(expected, actual, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                $"{what}\n  expected: <{Escape(expected)}>\n  actual:   <{Escape(actual)}>");
        }

        _passed++;
    }

    private static void AssertEqual(int expected, int actual, string what)
    {
        if (expected != actual)
        {
            throw new InvalidOperationException($"{what}\n  expected: {expected}\n  actual:   {actual}");
        }

        _passed++;
    }

    private static void AssertEqual(double expected, double actual, string what)
    {
        if (Math.Abs(expected - actual) > 1e-9)
        {
            throw new InvalidOperationException($"{what}\n  expected: {expected}\n  actual:   {actual}");
        }

        _passed++;
    }

    private static void AssertEqual(JsonValueKind expected, JsonValueKind actual, string what)
    {
        if (expected != actual)
        {
            throw new InvalidOperationException($"{what}\n  expected: {expected}\n  actual:   {actual}");
        }

        _passed++;
    }

    private static string Escape(string? value) => value is null
        ? "<null>"
        : value
            .Replace("\r", "\\r", StringComparison.Ordinal)
            .Replace("\n", "\\n", StringComparison.Ordinal)
            .Replace("\t", "\\t", StringComparison.Ordinal);
}
