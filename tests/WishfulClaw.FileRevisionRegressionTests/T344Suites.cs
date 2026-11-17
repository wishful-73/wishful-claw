using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-344 回归：`oldText` 只差**行尾空白**时不再 miss。
///
/// 真机形态（逐字）：
///
///     磁盘   `    spaced line   `（行尾三个空格）
///     oldText `    spaced line`
///     → oldText not found in file.
///       Closest line in the file:     spaced line
///       Your old_text starts with:     spaced line
///
/// 三条信息里那条差异（三个空格）谁也看不见 —— 模型重抄一遍还是同样的结果，
/// 于是同一处改动反复失败。这一组锁四件事：
///
/// 1. 只差行尾空白 → **改成**，并且回执里说清楚是「忽略行尾空白才匹配上的」；
/// 2. 没改的行保留磁盘上的原样字节（行尾空格不能被顺手抹掉，否则 diff 没法 review）；
/// 3. 行首空白照样参与比较 —— T-341 的缩进失配必须**继续报错**，不许被这条兜底吞掉；
/// 4. 兜底命中不唯一 ⇒ 报错要求更多上下文，不许替模型挑一处。
///
/// 边界：T-305/T-334 在 `Program.cs` 与 `T334Suites.cs`，T-335 在 `T335Suites.cs`，
/// T-341 在 `T341Suites.cs`，这里只管 T-344（判据编号见 `requirements/T-344.md` §五）。
/// </summary>
internal static partial class Program
{
    private static void RunTrailingWhitespaceSuite(string root)
    {
        // 判据 1：中间行行尾多空格。文件里那行确实带三个空格，oldText 没抄。
        const string seed = "keep   \n    spaced line   \nend\n";
        var p1 = NewFile(root, "t344-1.txt", seed);
        var r1 = RunEdit(p1, oldString: "    spaced line\nend", newString: "    spaced line fixed\nend").Result;
        Check(!r1.IsError, "#t344-1 只差行尾空格 ⇒ 能改（以前必错）");
        Check(r1.Content.Contains("\"matchedIgnoringTrailingWhitespace\":true", StringComparison.Ordinal),
            "#t344-1 回执里点明这次是「忽略行尾空白」匹配上的，不假装是精确匹配");

        var after1 = File.ReadAllText(p1);
        Check(after1.Contains("    spaced line fixed", StringComparison.Ordinal), "#t344-1 改到了正确那一行");
        // 判据 2：没被改的那一行，行尾三个空格一个不少。
        Check(after1.StartsWith("keep   \n", StringComparison.Ordinal),
            "#t344-1 未改动的行保留磁盘原样（行尾三个空格还在）");

        // 判据 1b：批量 edits 那条路径（agent 现在实际走的就是它）行为一致。
        var p2 = NewFile(root, "t344-2.txt", seed);
        var r2 = RunEdits(p2, ("    spaced line\nend", "    spaced line via batch\nend")).Result;
        Check(!r2.IsError, "#t344-2 批量 edits 路径同样能改");
        Check(File.ReadAllText(p2).Contains("    spaced line via batch", StringComparison.Ordinal),
            "#t344-2 批量路径改到了正确那一行");

        // 判据 3：行首空白不忽略 —— T-341 的形态必须继续报错。
        const string t341Seed = "line one\n    indented four\n        indented eight\ntail\n";
        var p3 = NewFile(root, "t344-3.txt", t341Seed);
        var r3 = RunEdit(p3, oldString: "    indented four\n      indented eight", newString: "x\ny").Result;
        Check(r3.IsError, "#t344-3 行首缩进不对仍报错（兜底不吞缩进错误）");
        Check(!r3.Content.Contains("matchedIgnoringTrailingWhitespace", StringComparison.Ordinal),
            "#t344-3 也不许静默按「忽略空白」改掉");
        Check(File.ReadAllText(p3) == t341Seed, "#t344-3 零副作用");

        // 判据 4：忽略行尾空白后有两处一样 ⇒ 不猜，要求更多上下文。
        // 两处都得带行尾空格，否则其中一处会走精确匹配，测不到兜底的歧义分支。
        const string dupSeed = "alpha   \nbeta\nmid\nalpha  \nbeta\n";
        var p4 = NewFile(root, "t344-4.txt", dupSeed);
        var r4 = RunEdit(p4, oldString: "alpha\nbeta", newString: "alpha\nBETA").Result;
        Check(r4.IsError, "#t344-4 兜底命中不唯一 ⇒ 报错");
        Check(r4.Content.Contains("not unique", StringComparison.Ordinal),
            "#t344-4 点明「不唯一」而不是「找不到」");
        Check(File.ReadAllText(p4) == dupSeed, "#t344-4 零副作用");

        // 判据 5：精确匹配仍然优先 —— 文件里本来就没有那个「多余空格」时，不该报成宽松匹配。
        var p5 = NewFile(root, "t344-5.txt", "plain\nline\n");
        var r5 = RunEdit(p5, oldString: "plain\nline", newString: "PLAIN\nline").Result;
        Check(!r5.IsError, "#t344-5 精确匹配照旧成功");
        Check(!r5.Content.Contains("matchedIgnoringTrailingWhitespace", StringComparison.Ordinal),
            "#t344-5 精确命中的回执里不能带宽松标记（否则没人能区分两种路径）");

        // 判据 7：newText 自带 CRLF 时不能拼出 `\r\r\n`（T-334 踩过这个坑，本单的兜底路径同样要守）。
        var p7 = NewFile(root, "t344-7.txt", "keep\r\n    spaced line   \r\nend\r\n");
        var r7 = RunEdit(p7, oldString: "    spaced line\nend", newString: "    spaced line crlf\r\nend").Result;
        Check(!r7.IsError, "#t344-7 newText 带 CRLF：能改");
        var after7 = File.ReadAllText(p7);
        Check(!after7.Contains("\r\r\n", StringComparison.Ordinal),
            "#t344-7 不许拼出 \\r\\r\\n（两套换行叠在一起）");

        // 判据 6：CRLF 文件里同样成立（折叠视图里数、原始字节上改，T-334 的约束不破）。
        var p6 = NewFile(root, "t344-6.txt", "keep\r\n    spaced line   \r\nend\r\n");
        var r6 = RunEdit(p6, oldString: "    spaced line\nend", newString: "    spaced line crlf\nend").Result;
        Check(!r6.IsError, "#t344-6 CRLF 文件也能改");
        var after6 = File.ReadAllText(p6);
        Check(after6.Contains("    spaced line crlf\r\n", StringComparison.Ordinal),
            "#t344-6 替换进去的行尾仍是 CRLF（没把整篇拉成 LF）");
        Check(after6.StartsWith("keep\r\n", StringComparison.Ordinal),
            "#t344-6 未改动的行保留 CRLF 与行尾空白");
    }
}
