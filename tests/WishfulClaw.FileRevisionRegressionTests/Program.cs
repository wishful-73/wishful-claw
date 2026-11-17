using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-305 回归：核心文件工具的「版本」概念（`revision`）+ 一次多处原子改动（`edits[]`）。
///
/// 为什么要写这些断言：这两个能力**全部是沉默的**。
///   · CAS 没接上时不报错，只是继续丢更新 —— 两个 agent 各自读到旧内容、串行覆盖，
///     后写的赢、先写的静默消失（`FileEditTool.cs:57` 那段注释讲的就是这个）。
///   · `edits[]` 的原子性没做对时也不报错，只是第 1 条落了盘、第 2 条失败后返回错误，
///     磁盘上留下一个「只改了一半」的文件 —— 比彻底失败更难查。
///   · 行尾被误伤（`\r\r\n`）更隐蔽：文件还能读、代码还能编译，只是从此每行多个字节。
///
/// 判据编号对应 `docs/plans/t3-iter-6/requirements/T-305.md` §七。
/// 第 7.1 第 2 步「用另一个进程改文件」这里用 `File.WriteAllText` 直接落盘模拟 ——
/// 它绕开了工具的路径锁，正是判据要的那个效果。
/// </summary>
internal static partial class Program
{
    private static int _passed;

    public static int Main()
    {
        var root = Path.Combine(Path.GetTempPath(), "wc-t305-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(root);

        try
        {
            RunRevisionSuite(root);
            RunCasSuite(root);
            RunBatchAtomicitySuite(root);
            RunLineEndingSuite(root);
            RunLineEndingEquivalenceSuite(root);
            RunLineNumberPrefixSuite(root);
            RunMissDiagnosticsSuite(root);
        RunTrailingWhitespaceSuite(root);
        RunBomRevisionSuite(root);
        RunReadBoundsSuite(root);
        RunEditAmbiguitySuite(root);
        RunGrepBoundsSuite(root);
        RunListSuite(root);
        RunGrepByteBudgetSuite(root);
        RunMemoryArgsSuite(root);
        RunShellCwdSuite(root);
        RunTrailingSpaceCrlfSuite(root);
            RunLineRangeSuite(root);
            RunCompatSuite(root);
            RunWriteCasSuite(root);

            Console.WriteLine($"FileRevision regression checks passed: {_passed}");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"FileRevision regression test failed: {ex}");
            return 1;
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { /* 临时目录清不掉不影响结论 */ }
        }
    }

    // ── §7.1 前段：revision 本身的语义 ───────────────────────────────────────

    private static void RunRevisionSuite(string root)
    {
        var path = NewFile(root, "rev.txt", "alpha\nbeta\n");

        // revision 是全文 SHA-256 的小写十六进制（裁定 §4.5-1）
        var rev = FileReadTool.ComputeRevision(File.ReadAllBytes(path));
        Check(rev.Length == 64, "#rev 是 64 位十六进制");
        Check(rev == rev.ToLowerInvariant(), "#rev 全部小写");
        Check(rev.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')), "#rev 只含 hex 字符");

        // 同内容同值 —— 这是 CAS 能成立的前提
        Check(rev == FileReadTool.ComputeRevision(File.ReadAllBytes(path)), "#rev 同内容稳定");

        // 一个字节的差别必须变 —— 否则 CAS 形同虚设
        Check(rev != FileReadTool.ComputeRevision(Encoding.UTF8.GetBytes("alpha\nbeta\r\n")),
            "#rev 行尾不同 ⇒ revision 不同（注释承诺「含行尾」）");
        Check(rev != FileReadTool.ComputeRevision(new byte[] { 0xEF, 0xBB, 0xBF }.Concat(File.ReadAllBytes(path)).ToArray()),
            "#rev BOM 不同 ⇒ revision 不同（注释承诺「含 BOM」）");

        // Read 的输出把 revision 放在末尾一行 meta，不混进正文
        var output = RunRead(path).Result;
        var found = RevisionIn(output.Content);
        Check(found == rev, "#read 回执里的 revision 与字节 hash 一致");

        var lines = output.Content.Split('\n');
        Check(lines[^1].Trim() == $"[revision: {rev}]", "#read 的 revision 在最后一行、独占一行");
        Check(lines[0].StartsWith("     1\talpha", StringComparison.Ordinal), "#read 的第一行仍是「行号 + Tab + 正文」");
        Check(lines[1].TrimEnd('\r') == "     2\tbeta", "#read 的正文行未被 meta 污染");

        // 只读窗口也必须是全文 hash（§4.1 A-1：只读一行也要算全文）
        var partial = RunRead(path, offset: 1, limit: 1).Result;
        Check(RevisionIn(partial.Content) == rev, "#read offset/limit 窗口不影响 revision（仍是全文 hash）");
    }

    // ── §7.1 核心：陈旧 revision 必须零副作用地失败 ───────────────────────────

    private static void RunCasSuite(string root)
    {
        var path = NewFile(root, "cas.txt", "line-1\nline-2\nline-3\n");

        var r1 = RevisionIn(RunRead(path).Result.Content);

        // 第 2 步：外部进程（这里直接落盘）改文件，绕开工具的路径锁
        File.WriteAllText(path, "line-1\nEXTERNAL\nline-3\n", new UTF8Encoding(false));

        // 第 3 步：拿旧 revision 去 Edit ⇒ 必须失败，且磁盘保持外部改完的样子
        var stale = RunEdit(path, expectedRevision: r1, oldString: "line-2", newString: "MINE").Result;
        Check(stale.IsError, "#cas1 陈旧 revision ⇒ 工具报错");
        Check(stale.Error == "REVISION_CONFLICT", "#cas1 错误码是 REVISION_CONFLICT（模型能据此重读）");
        Check(stale.Content.Contains("\"revision\":\"" + Contract(path) + "\"", StringComparison.Ordinal),
            "#cas1 回执带上磁盘当前 revision，模型不用再猜");
        Check(File.ReadAllText(path) == "line-1\nEXTERNAL\nline-3\n", "#cas1 零副作用：外部改动的内容原样保留");

        // 第 4 步：重读拿 R2 ⇒ 成功，且 revisionBefore == R2
        var r2 = RevisionIn(RunRead(path).Result.Content);
        Check(r2 != r1, "#cas2 外部改动后 revision 变了");
        var ok = RunEdit(path, expectedRevision: r2, oldString: "EXTERNAL", newString: "MINE").Result;
        Check(!ok.IsError, "#cas2 带上新 revision ⇒ 成功");
        Check(ok.Content.Contains("\"revisionBefore\":\"" + r2 + "\"", StringComparison.Ordinal),
            "#cas2 回执的 revisionBefore 就是 R2");
        Check(File.ReadAllText(path) == "line-1\nMINE\nline-3\n", "#cas2 内容确实改了");
        Check(ok.Content.Contains("\"revision\":\"" + Contract(path) + "\"", StringComparison.Ordinal),
            "#cas2 回执的 revision 就是落盘后的字节 hash");
    }

    // ── §7.2：edits[] 要么全落地、要么全不动 ────────────────────────────────

    private static void RunBatchAtomicitySuite(string root)
    {
        // 5. 三条互不相关 ⇒ 一次全落地
        var path = NewFile(root, "batch.txt", "AAA\nBBB\nCCC\nDDD\n");
        var ok = RunEdits(path, ("AAA", "aaa"), ("CCC", "ccc"), ("DDD", "ddd")).Result;
        Check(!ok.IsError, "#batch1 三条全部命中 ⇒ 成功");
        Check(ok.Content.Contains("\"changed\":3", StringComparison.Ordinal), "#batch1 changed == 3");
        var after = File.ReadAllText(path);
        Check(after == "aaa\nBBB\nccc\nddd\n", "#batch1 三条全部落地、未选中的 BBB 原样保留");

        // 6. 其中一条 oldText 出现 2 次 ⇒ 整单拒绝，其它条也不许落盘
        var dup = NewFile(root, "dup.txt", "X1\nSAME\nY1\nSAME\n");
        var rejected = RunEdits(dup, ("X1", "x1"), ("SAME", "same"), ("Y1", "y1")).Result;
        Check(rejected.IsError, "#batch2 有歧义条目 ⇒ 报错");
        Check(rejected.Content.Contains("occurs 2 times", StringComparison.Ordinal), "#batch2 说清是「出现 2 次」");
        Check(File.ReadAllText(dup) == "X1\nSAME\nY1\nSAME\n", "#batch2 零副作用：第 1、3 条也没落盘");

        // 7. 其中一条 oldText 不存在 ⇒ 同上
        var missing = NewFile(root, "missing.txt", "P\nQ\nR\n");
        var gone = RunEdits(missing, ("P", "p"), ("NOT-THERE", "x"), ("R", "r")).Result;
        Check(gone.IsError, "#batch3 有条目找不到 ⇒ 报错");
        Check(gone.Content.Contains("not found", StringComparison.Ordinal), "#batch3 说清是「找不到」");
        Check(File.ReadAllText(missing) == "P\nQ\nR\n", "#batch3 零副作用：其余条目不落盘");

        // 重叠区间 ⇒ 拒绝（否则先后顺序会决定结果）
        var overlap = NewFile(root, "overlap.txt", "0123456789\n");
        var over = RunEdits(overlap, ("012345", "a"), ("345678", "b")).Result;
        Check(over.IsError, "#batch4 区间重叠 ⇒ 报错");
        Check(over.Content.Contains("overlap", StringComparison.OrdinalIgnoreCase), "#batch4 说清是「重叠」");
        Check(File.ReadAllText(overlap) == "0123456789\n", "#batch4 零副作用");

        // 边界：空数组、超上限、oldText 空、newText == oldText
        var edge = NewFile(root, "edge.txt", "keep\n");
        Check(RunEdits(edge).Result.IsError, "#batch5 空 edits 数组 ⇒ 报错");
        var many = Enumerable.Range(0, 101).Select(i => ($"no-{i}", $"yes-{i}")).ToArray();
        var tooMany = RunEdits(edge, many).Result;
        Check(tooMany.IsError && tooMany.Content.Contains("at most 100", StringComparison.Ordinal),
            "#batch5 超过 100 条 ⇒ 报错并说明上限");
        Check(RunEdits(edge, ("", "x")).Result.IsError, "#batch5 oldText 为空 ⇒ 报错");
        Check(RunEdits(edge, ("keep", "keep")).Result.IsError, "#batch5 newText 与 oldText 相同 ⇒ 报错");
        Check(File.ReadAllText(edge) == "keep\n", "#batch5 边界情形全部零副作用");
    }

    // ── §7.3：行尾不被误伤（覆盖 §2.5 的 `\r\r\n` 推导） ─────────────────────

    private static void RunLineEndingSuite(string root)
    {
        // 8. 混合行尾：只改一行，其余行的行尾一个字节不能变
        var mixed = NewFileBytes(root, "mixed.txt", "a\r\nb\nc\r\nd\n");
        var r = RunEdits(mixed, ("b" + "\n", "B\n")).Result;
        Check(!r.IsError, "#eol1 混合行尾文件可编辑");
        Check(File.ReadAllBytes(mixed).SequenceEqual(Encoding.UTF8.GetBytes("a\r\nB\nc\r\nd\n")),
            "#eol1 只有被选中的那段变了，其余 CRLF/LF 一字不动");

        // 9. newText 自带 \r\n ⇒ 落盘不得出现 \r\r\n
        var crlf = NewFileBytes(root, "crlf.txt", "one\r\ntwo\r\nthree\r\n");
        var r2 = RunEdits(crlf, ("two", "2\r\nTWO")).Result;
        Check(!r2.IsError, "#eol2 CRLF 文件可编辑");
        var bytes = File.ReadAllBytes(crlf);
        var text = Encoding.UTF8.GetString(bytes);
        Check(!text.Contains("\r\r", StringComparison.Ordinal), "#eol2 不产生 \\r\\r\\n（旧实现的坑）");
        Check(text == "one\r\n2\r\nTWO\r\nthree\r\n", "#eol2 内容与行尾都如预期");

        // 10. 无 BOM 的文件编辑后仍无 BOM（iter-32 S-80：默认不写 BOM）
        Check(bytes.Length == 0 || !(bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF),
            "#eol3 原文无 BOM ⇒ 编辑后仍无 BOM");

        // 老路径（old_string）也要保住原有行尾风格
        var legacy = NewFileBytes(root, "legacy.txt", "x\r\ny\r\nz\r\n");
        var r3 = RunEdit(legacy, oldString: "y", newString: "Y").Result;
        Check(!r3.IsError && File.ReadAllBytes(legacy).SequenceEqual(Encoding.UTF8.GetBytes("x\r\nY\r\nz\r\n")),
            "#eol4 老路径保持 CRLF，不整体拉平");
    }

    // ── §7.4：兼容层不破 ────────────────────────────────────────────────────

    private static void RunCompatSuite(string root)
    {
        // 11. 老调用不带 expectedRevision ⇒ 仍然能用，但要回 WARNING_NO_REVISION
        var path = NewFile(root, "compat.txt", "old\n");
        var legacy = RunEdit(path, oldString: "old", newString: "new").Result;
        Check(!legacy.IsError, "#compat1 不带 revision 的老调用仍成功");
        Check(legacy.Content.Contains("WARNING_NO_REVISION", StringComparison.Ordinal),
            "#compat1 回执明确警告「这次覆盖检测不到并发」");
        Check(File.ReadAllText(path) == "new\n", "#compat1 内容改对了");

        // 12. replace_all 行为不变
        var all = NewFile(root, "all.txt", "tick\ntick\ntick\n");
        var ra = RunEdit(all, oldString: "tick", newString: "tock", replaceAll: true).Result;
        Check(!ra.IsError, "#compat2 replace_all 可用");
        Check(File.ReadAllText(all) == "tock\ntock\ntock\n", "#compat2 replace_all 仍是替换全部");

        // replace_all=false 且多处命中 ⇒ 老行为：报错不猜
        var ambiguous = NewFile(root, "amb.txt", "dup\ndup\n");
        Check(RunEdit(ambiguous, oldString: "dup", newString: "one").Result.IsError,
            "#compat3 多处命中且未开 replace_all ⇒ 拒绝（老行为保持不变）");

        // 老调用带了 revision 也要一起工作（兼容层与 CAS 交叠的地方）
        var both = NewFile(root, "both.txt", "a\nb\n");
        var rb = RevisionIn(RunRead(both).Result.Content);
        var mixed = RunEdit(both, expectedRevision: rb, oldString: "b", newString: "B").Result;
        Check(!mixed.IsError && !mixed.Content.Contains("WARNING_NO_REVISION", StringComparison.Ordinal),
            "#compat4 老参数 + revision 同时给 ⇒ 校验通过且不报警告");
    }

    // ── §4.4：Write 的选填 expectedRevision ─────────────────────────────────

    private static void RunWriteCasSuite(string root)
    {
        var path = NewFile(root, "write.txt", "v1\n");
        var r1 = RevisionIn(RunRead(path).Result.Content);

        File.WriteAllText(path, "v2-external\n", new UTF8Encoding(false));

        var stale = RunWrite(path, "v3", expectedRevision: r1).Result;
        Check(stale.IsError && stale.Error == "REVISION_CONFLICT", "#write1 陈旧 revision ⇒ 拒绝");
        Check(File.ReadAllText(path) == "v2-external\n", "#write1 零副作用：外部内容保留");

        var fresh = RunWrite(path, "v3", expectedRevision: Contract(path)).Result;
        Check(!fresh.IsError, "#write2 正确 revision ⇒ 成功");
        Check(File.ReadAllText(path) == "v3", "#write2 内容已覆盖");

        // 不带 revision = 无条件覆盖（裁定 ②：不打断「我就是要覆盖」的用法）
        var blind = RunWrite(path, "v4").Result;
        Check(!blind.IsError && File.ReadAllText(path) == "v4", "#write3 不带 revision ⇒ 无条件覆盖");

        // 传了 revision 但文件已消失 ⇒ 按冲突处理，不许静默新建
        var ghost = Path.Combine(root, "ghost.txt");
        var resurrect = RunWrite(ghost, "hello", expectedRevision: new string('a', 64)).Result;
        Check(resurrect.IsError && resurrect.Error == "REVISION_CONFLICT", "#write4 文件不存在却传了 revision ⇒ 冲突");
        Check(!File.Exists(ghost), "#write4 没有静默新建");
    }

    // ── 工具调用封装 ────────────────────────────────────────────────────────

    private static Task<ToolResult> RunRead(string path, int? offset = null, int? limit = null)
    {
        var json = new Dictionary<string, object> { ["file_path"] = path };
        if (offset is not null) json["offset"] = offset.Value;
        if (limit is not null) json["limit"] = limit.Value;
        return new FileReadTool().ExecuteAsync(ToJson(json), Context());
    }

    private static Task<ToolResult> RunEdit(
        string path,
        string? oldString = null,
        string? newString = null,
        string? expectedRevision = null,
        bool replaceAll = false)
    {
        var json = new Dictionary<string, object> { ["file_path"] = path };
        if (oldString is not null) json["old_string"] = oldString;
        if (newString is not null) json["new_string"] = newString;
        if (expectedRevision is not null) json["expectedRevision"] = expectedRevision;
        if (replaceAll) json["replace_all"] = true;
        return new FileEditTool().ExecuteAsync(ToJson(json), Context());
    }

    private static Task<ToolResult> RunEdits(string path, params (string Old, string New)[] edits)
    {
        var json = new Dictionary<string, object>
        {
            ["file_path"] = path,
            ["edits"] = edits.Select(e => new Dictionary<string, object>
            {
                ["oldText"] = e.Old,
                ["newText"] = e.New
            }).ToArray()
        };
        return new FileEditTool().ExecuteAsync(ToJson(json), Context());
    }

    private static Task<ToolResult> RunWrite(string path, string content, string? expectedRevision = null)
    {
        var json = new Dictionary<string, object> { ["file_path"] = path, ["content"] = content };
        if (expectedRevision is not null) json["expectedRevision"] = expectedRevision;
        return new FileWriteTool().ExecuteAsync(ToJson(json), Context());
    }

    private static ToolExecutionContext Context() => new(WorkingFolder: null, SandboxEnabled: false);

    private static JsonElement ToJson(Dictionary<string, object> payload) =>
        JsonSerializer.SerializeToElement(payload, new JsonSerializerOptions { PropertyNamingPolicy = null });

    // ── 断言与辅助 ──────────────────────────────────────────────────────────

    private static string NewFile(string root, string name, string content)
    {
        var path = Path.Combine(root, name);
        File.WriteAllText(path, content, new UTF8Encoding(false));
        return path;
    }

    private static string NewFileBytes(string root, string name, string content)
    {
        var path = Path.Combine(root, name);
        File.WriteAllBytes(path, Encoding.UTF8.GetBytes(content));
        return path;
    }

    private static string RevisionIn(string readOutput)
    {
        var match = Regex.Match(readOutput, @"\[revision: ([0-9a-f]{64})\]");
        if (!match.Success)
        {
            throw new InvalidOperationException($"Read 输出里没有 revision 行：\n{readOutput}");
        }
        return match.Groups[1].Value;
    }

    private static string Contract(string path) => FileReadTool.ComputeRevision(File.ReadAllBytes(path));

    private static void Check(bool condition, string label)
    {
        if (!condition)
        {
            throw new InvalidOperationException($"断言失败：{label}");
        }
        _passed++;
        Console.WriteLine($"  ok  {label}");
    }
}
