// T-344 拆分产物：从 Program.cs 搬出的 DSML 包裹形态那一组。
//
// 拆的理由只有一条 —— Program.cs 涨到 504 行，超了 500 行门禁，而它是测试不是运行时，
// 拆成 partial 零风险。切分按「原生形态 / DSML 形态」这个既有分界走，没有按行数硬切。
using System.Text.Json;
using WishfulClaw.Agent;

namespace WishfulClaw.ProtocolLeakRegressionTests;

internal static partial class Program
{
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
            <｜｜DSML｜｜ parameter name="command">cd D:\claw\wishful-claw; ls</｜｜DSML｜｜ parameter>
            </｜｜DSML｜｜ invoke>
            </｜｜DSML｜｜ calls>
            """;

        var result = ProtocolLeakParser.Extract(live);
        AssertEqual(1, result.Calls.Count, "DSML 包裹的调用块要能解析出来");
        AssertEqual("Bash", result.Calls[0].Name, "DSML 形态下工具名正确");
        AssertEqual(1, result.Calls[0].Arguments.Count, "DSML 形态下取到参数");
        AssertEqual("command", result.Calls[0].Arguments[0].Key, "DSML 形态下参数名正确");
        AssertEqual(
            @"cd D:\claw\wishful-claw; ls",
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
}
