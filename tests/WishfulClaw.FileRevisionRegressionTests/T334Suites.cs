using System.Text;
using System.Text.Json;
using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-334 回归：`Edit` 的行尾等价匹配 + 按行号寻址。
///
/// 从 `Program.cs` 拆出来的原因很实在：那个文件加上这两组用例就过 500 行了，
/// 而门禁对超行文件只认「拆掉」或「写清代价的豁免」。
/// 边界按**单据分组**切：判据 1-5（行尾等价）与判据 6-12（行号寻址）留在这一份，
/// T-305 的老用例留在 `Program.cs`。
///
/// 判据编号对应 `docs/plans/t3-iter-6/requirements/T-334.md` §五。
/// </summary>
internal static partial class Program
{
    // ── T-334 判据 1-5：行尾等价匹配（`\n` 的 oldText 能命中 `\r\n` 的磁盘文件） ──

    /// <summary>
    /// 这一组锁的是 T-334 §2.3 那个坑：`Read` 的输出是按 `\n` 切开的，
    /// 所以模型照抄出来的 `oldText` 天然是 `\n`；磁盘上这份 `.cs` / `.ts` 却是 `\r\n`。
    /// 旧实现只把**两边**都折叠成 `\n` 再整篇写回 —— 匹配是对了，但落盘时
    /// `updated.Replace("\n", "\r\n")` 把整篇拉平（§2.2）。
    ///
    /// 判据号对应 `docs/plans/t3-iter-6/requirements/T-334.md` §五「能自动化的」1-5。
    /// </summary>
    private static void RunLineEndingEquivalenceSuite(string root)
    {
        // 判据 1：CRLF 文件，oldText 只含 \n、跨 3 行 ⇒ 成功，其余行行尾一字节不动
        var crlf = NewFileBytes(root, "t334-1.txt", "one\r\ntwo\r\nthree\r\nfour\r\n");
        var r1 = RunEdit(crlf, oldString: "two\nthree\nfour", newString: "TWO\nTHREE\nFOUR").Result;
        Check(!r1.IsError, "#t334-1 CRLF 文件 + 纯 LF 的 old_string ⇒ 命中（旧实现在这里就得靠 Python 脚本）");
        Check(File.ReadAllBytes(crlf).SequenceEqual(Encoding.UTF8.GetBytes("one\r\nTWO\r\nTHREE\r\nFOUR\r\n")),
            "#t334-1 只有目标三行变了，第 1 行的 CRLF 与末尾行尾一字节未动");

        // 判据 2：同一文件连改两次，第二次用第一次回执的 revision ⇒ 都成功
        var twice = NewFileBytes(root, "t334-2.txt", "alpha\r\nbeta\r\ngamma\r\n");
        var rev1 = RevisionIn(RunRead(twice).Result.Content);
        var first = RunEdit(twice, expectedRevision: rev1, oldString: "alpha", newString: "ALPHA").Result;
        Check(!first.IsError, "#t334-2 第一次按 CRLF 命中");
        var revAfterFirst = Contract(twice);
        Check(first.Content.Contains("\"revision\":\"" + revAfterFirst + "\"", StringComparison.Ordinal),
            "#t334-2 回执的 revision 就是落盘后字节 hash（可直接拿去下一刀）");
        var second = RunEdit(twice, expectedRevision: revAfterFirst, oldString: "beta", newString: "BETA").Result;
        Check(!second.IsError, "#t334-2 第二次用上次回执的 revision ⇒ 成功（不是 REVISION_CONFLICT）");
        Check(File.ReadAllBytes(twice).SequenceEqual(Encoding.UTF8.GetBytes("ALPHA\r\nBETA\r\ngamma\r\n")),
            "#t334-2 两次改动都落了盘，行尾仍是 CRLF");

        // 判据 3：混合行尾文件（CRLF / LF 各一半）改一行 ⇒ 只有那一行变
        var mixed = NewFileBytes(root, "t334-3.txt", "a\r\nb\nc\r\nd\n");
        var r3 = RunEdit(mixed, oldString: "b\nc", newString: "B\nC").Result;
        Check(!r3.IsError, "#t334-3 混合行尾文件可编辑");
        Check(File.ReadAllBytes(mixed).SequenceEqual(Encoding.UTF8.GetBytes("a\r\nB\nC\r\nd\n")),
            "#t334-3 被选的 LF 段仍是 LF，邻居的 CRLF 一字未动");

        // 判据 4：newText 自带 \n ⇒ 写入后是 \r\n，**不出现 \r\r\n**
        var crlf2 = NewFileBytes(root, "t334-4.txt", "x\r\ny\r\nz\r\n");
        var r4 = RunEdit(crlf2, oldString: "y", newString: "Y\nZ").Result;
        Check(!r4.IsError, "#t334-4 单行替换可编辑");
        var text4 = Encoding.UTF8.GetString(File.ReadAllBytes(crlf2));
        Check(!text4.Contains("\r\r", StringComparison.Ordinal), "#t334-4 不产生 \\r\\r\\n（旧实现的坑）");
        Check(text4 == "x\r\nY\r\nZ\r\nz\r\n", "#t334-4 newText 的 \\n 被补成 \\r\\n（只补这一段）");

        // 判据 5：edits[] 与老三参数两条路径，同一组用例结果一致
        const string seed = "aaa\r\nbbb\r\nccc\r\n";
        var viaLegacy = NewFileBytes(root, "t334-5a.txt", seed);
        var viaBatch = NewFileBytes(root, "t334-5b.txt", seed);
        var legacyResult = RunEdit(viaLegacy, oldString: "bbb", newString: "BBB--1\nBBB--2").Result;
        var batchResult = RunEdits(viaBatch, ("bbb", "BBB--1\nBBB--2")).Result;
        Check(!legacyResult.IsError && !batchResult.IsError, "#t334-5 两条路径都成功");
        Check(File.ReadAllBytes(viaLegacy).SequenceEqual(File.ReadAllBytes(viaBatch)),
            "#t334-5 两条路径的落盘字节完全一致");
        Check(Encoding.UTF8.GetString(File.ReadAllBytes(viaLegacy)) == "aaa\r\nBBB--1\r\nBBB--2\r\nccc\r\n",
            "#t334-5 两条路径都把 \\n 补成了该段的 \\r\\n");

        // 补充：只差行尾的两个串算同一个串，不静默写回一份「看不出变化」的文件。
        // 注意用例本身必须是真正的 no-op：`"keep"` → `"keep\n"` 会真的多出一个空行，那是实质改动、该允许。
        var noop = NewFileBytes(root, "t334-6.txt", "keep\r\n");
        var same = RunEdit(noop, oldString: "keep\n", newString: "keep\r\n").Result;
        Check(same.IsError, "#t334-6 折叠后 old/new 相同 ⇒ 拒绝（否则会写回一份看似没变的文件）");
        Check(File.ReadAllBytes(noop).SequenceEqual(Encoding.UTF8.GetBytes("keep\r\n")), "#t334-6 零副作用");
    }

    // ── T-334 判据 6-12：按行号寻址（与内容寻址并列的第二条路） ──────────────

    /// <summary>
    /// 行号寻址的三条硬规矩（单据 §4.2）：与内容寻址**互斥**、`expectedRevision` **强制**、
    /// 越界**报错不是截断**。这三条全是「不说就沉默出错」的类型：
    /// 互斥没做 ⇒ 两条路的参数谁生效看代码顺序；revision 没强制 ⇒ 行号一漂就改错地方；
    /// 越界静默截断 ⇒ 「改第 2-99 行」变成「改了 2-20 行」而调用方不知道。
    ///
    /// 判据号对应 `docs/plans/t3-iter-6/requirements/T-334.md` §五 6-12。
    /// </summary>
    private static void RunLineRangeSuite(string root)
    {
        // 判据 6：startLine=2, endLine=4 ⇒ 第 2/3/4 行被替换，第 1/5 行原样
        var five = NewFile(root, "t334-l6.txt", "l1\nl2\nl3\nl4\nl5\n");
        var r6 = RunEditLines(five, 2, 4, "X", RevisionIn(RunRead(five).Result.Content)).Result;
        Check(!r6.IsError, "#t334-6L 行号路径可用");
        Check(File.ReadAllText(five) == "l1\nX\nl5\n", "#t334-6L 只换 2-4 行，第 1/5 行原样、不丢行尾");

        // 判据 7：endLine 越界 ⇒ 明确报错（带实际行数），文件不动
        var over = NewFile(root, "t334-l7.txt", "a\nb\nc\n");
        var r7 = RunEditLines(over, 2, 99, "X", RevisionIn(RunRead(over).Result.Content)).Result;
        Check(r7.IsError, "#t334-7L endLine 越界 ⇒ 报错（不是静默截断到 3）");
        Check(r7.Content.Contains("3 line", StringComparison.Ordinal), "#t334-7L 报错里给实际行数");
        Check(File.ReadAllText(over) == "a\nb\nc\n", "#t334-7L 零副作用");

        // 判据 8a：不给 expectedRevision ⇒ 直接拒（不是警告）
        var noRev = NewFile(root, "t334-l8a.txt", "p\nq\n");
        var r8a = RunEditLines(noRev, 1, 1, "P", expectedRevision: null).Result;
        Check(r8a.IsError, "#t334-8L 行号路径不给 revision ⇒ 硬拒");
        Check(r8a.Content.Contains("expectedRevision", StringComparison.Ordinal), "#t334-8L 报错说清缺什么");
        Check(!r8a.Content.Contains("WARNING_NO_REVISION", StringComparison.Ordinal),
            "#t334-8L 不是「警告后继续」（那是内容寻址的降级行为）");
        Check(File.ReadAllText(noRev) == "p\nq\n", "#t334-8L 零副作用");

        // 判据 8b：陈旧 revision ⇒ REVISION_CONFLICT、零副作用
        var stale = NewFile(root, "t334-l8b.txt", "p\nq\n");
        var staleRev = RevisionIn(RunRead(stale).Result.Content);
        File.WriteAllText(stale, "p\nEXTERNAL\n", new UTF8Encoding(false));
        var r8b = RunEditLines(stale, 1, 1, "P", staleRev).Result;
        Check(r8b.IsError && r8b.Error == "REVISION_CONFLICT", "#t334-8L 陈旧 revision ⇒ REVISION_CONFLICT");
        Check(File.ReadAllText(stale) == "p\nEXTERNAL\n", "#t334-8L 零副作用：外部改动保留");

        // 判据 9a：newText="" ⇒ 那几行连同行尾被删
        var del = NewFile(root, "t334-l9a.txt", "a\nb\nc\nd\n");
        var r9a = RunEditLines(del, 2, 3, "", RevisionIn(RunRead(del).Result.Content)).Result;
        Check(!r9a.IsError, "#t334-9L 空 newText 允许（等于删行）");
        Check(File.ReadAllText(del) == "a\nd\n", "#t334-9L 删的是 2-3 行连同行尾，不留空行");

        // 判据 9b：删文件末尾（原文无收尾换行）⇒ 不留多一个空行
        var tail = NewFile(root, "t334-l9b.txt", "a\nb\nc");
        var r9b = RunEditLines(tail, 3, 3, "", RevisionIn(RunRead(tail).Result.Content)).Result;
        Check(!r9b.IsError, "#t334-9L 删末尾行可用");
        Check(File.ReadAllText(tail) == "a\nb\n", "#t334-9L 删完后没有多余空行（Read 仍只回 2 行）");

        // 判据 10：startLine=3,endLine=2 ⇒ 报错；startLine=0 ⇒ 报错；都零副作用
        var logic = NewFile(root, "t334-l10.txt", "x\ny\nz\n");
        var logicRev = RevisionIn(RunRead(logic).Result.Content);
        var reversed = RunEditLines(logic, 3, 2, "X", logicRev).Result;
        Check(reversed.IsError, "#t334-10L startLine > endLine ⇒ 报错");
        var zero = RunEditLines(logic, 0, 1, "X", logicRev).Result;
        Check(zero.IsError, "#t334-10L startLine=0 ⇒ 报错（1-based）");
        Check(File.ReadAllText(logic) == "x\ny\nz\n", "#t334-10L 两种错法都零副作用");

        // 判据 11：两种寻址同时给 ⇒ 报错，零副作用
        var both = NewFile(root, "t334-l11.txt", "m\nn\n");
        var bothRev = RevisionIn(RunRead(both).Result.Content);
        var mixedForm = RunEditMixedForm(both, bothRev).Result;
        Check(mixedForm.IsError, "#t334-11L startLine + old_string 同时给 ⇒ 报错（不是「优先用哪个」）");
        Check(File.ReadAllText(both) == "m\nn\n", "#t334-11L 零副作用");

        // 判据 12：全 LF / 全 CRLF / 混合，行号改中间一段 ⇒ 只有目标行变，其余行尾一字节不动
        var lf = NewFileBytes(root, "t334-l12-lf.txt", "a\nb\nc\nd\n");
        var lfRes = RunEditLines(lf, 2, 3, "B\nC", RevisionIn(RunRead(lf).Result.Content)).Result;
        Check(!lfRes.IsError && File.ReadAllBytes(lf).SequenceEqual(Encoding.UTF8.GetBytes("a\nB\nC\nd\n")),
            "#t334-12L 全 LF：只改 2-3 行");

        var crlf = NewFileBytes(root, "t334-l12-crlf.txt", "a\r\nb\r\nc\r\nd\r\n");
        var crlfRes = RunEditLines(crlf, 2, 3, "B\nC", RevisionIn(RunRead(crlf).Result.Content)).Result;
        Check(!crlfRes.IsError && File.ReadAllBytes(crlf).SequenceEqual(Encoding.UTF8.GetBytes("a\r\nB\r\nC\r\nd\r\n")),
            "#t334-12L 全 CRLF：newText 的 \\n 被补成 \\r\\n，首尾行一字节未动");

        // 混合行尾里被改的那一行是 LF ⇒ 替换文本按 LF 补，邻居的 CRLF 不许跟着变
        var mixedEol = NewFileBytes(root, "t334-l12-mixed.txt", "a\r\nb\nc\r\nd\n");
        var mixedRes = RunEditLines(mixedEol, 2, 2, "B", RevisionIn(RunRead(mixedEol).Result.Content)).Result;
        Check(!mixedRes.IsError && File.ReadAllBytes(mixedEol).SequenceEqual(Encoding.UTF8.GetBytes("a\r\nB\nc\r\nd\n")),
            "#t334-12L 混合行尾：被改行的 LF 保持 LF，邻居 CRLF 不动");

        // 补充：只给 startLine（不给 endLine）⇒ 单行替换
        var single = NewFile(root, "t334-l13.txt", "s1\ns2\ns3\n");
        var singleRes = RunEditLines(single, 2, null, "S2", RevisionIn(RunRead(single).Result.Content)).Result;
        Check(!singleRes.IsError && File.ReadAllText(single) == "s1\nS2\ns3\n",
            "#t334-13L 只给 startLine ⇒ 只换那一行");
    }

    /// <summary>按行号寻址调用 `Edit`。`endLine` 为 null ⇒ 只给 `startLine`（单行替换）。</summary>
    private static Task<ToolResult> RunEditLines(
        string path,
        int startLine,
        int? endLine,
        string newText,
        string? expectedRevision)
    {
        var json = new Dictionary<string, object>
        {
            ["file_path"] = path,
            ["startLine"] = startLine,
            ["newText"] = newText
        };
        if (endLine is not null) json["endLine"] = endLine.Value;
        if (expectedRevision is not null) json["expectedRevision"] = expectedRevision;
        return new FileEditTool().ExecuteAsync(ToJson(json), Context());
    }

    /// <summary>判据 11：同时给行号与内容两种寻址。</summary>
    private static Task<ToolResult> RunEditMixedForm(string path, string expectedRevision)
    {
        var json = new Dictionary<string, object>
        {
            ["file_path"] = path,
            ["startLine"] = 1,
            ["endLine"] = 1,
            ["newText"] = "X",
            ["old_string"] = "m",
            ["new_string"] = "X",
            ["expectedRevision"] = expectedRevision
        };
        return new FileEditTool().ExecuteAsync(ToJson(json), Context());
    }
}
