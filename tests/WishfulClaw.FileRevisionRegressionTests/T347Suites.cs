using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-347 回归：回执里的 `revision` 必须等于**落盘后磁盘字节**的 hash。
///
/// 现在的写法是：CAS 比对基准取 `File.ReadAllBytes`（含 BOM），回执却取
/// `ComputeRevision(Encoding.UTF8.GetBytes(updated))`（不含 BOM）。对
/// `.ps1`/`.bat`/`.cmd` 这类 `WriteOnceAsync` 会把 BOM **写回去**的扩展名，
/// 两者差 3 字节 ⇒ 模型拿着刚拿到的 revision 再改同一文件，必然
/// `REVISION_CONFLICT`，而文案说的是「文件被别人改了」—— 它没有。
///
/// 这一组锁三件事：
/// 1. 带 BOM 的 `.ps1`：一次 Edit 的回执 revision == 磁盘实际 revision；
/// 2. 拿那个回执 revision 立刻再 Edit ⇒ 不许报 CAS 冲突（这是真痛感：连改两处就断）；
/// 3. 无 BOM 的 `.ps1`、以及非脚本文件：回执 revision 也必须等于磁盘实际。
///
/// 边界：T-305/T-334 在 `Program.cs`/`T334Suites.cs`，T-335/T-341/T-344 各自成文件，
/// 这里只管 T-347（判据编号见 `requirements/T-347.md` §五）。
/// </summary>
internal static partial class Program
{
    private static void RunBomRevisionSuite(string root)
    {
        // ── 判据 1/2：带 BOM 的脚本，改一次之后回执 revision 还认得自己的落盘结果 ──
        {
            var path = Path.Combine(root, "t347-with-bom.ps1");
            File.WriteAllBytes(
                path,
                [0xEF, 0xBB, 0xBF, .. System.Text.Encoding.UTF8.GetBytes("Write-Host 'a'\r\n# tail\r\n")]);

            var read1 = RunRead(path).GetAwaiter().GetResult().Content;
            var r1 = RevisionIn(read1);
            Check(r1 == Contract(path), "#t347-1 Read 的 revision == 磁盘字节 hash（前提）");

            var edit1 = RunEdit(path, "'a'", "'b'", r1).GetAwaiter().GetResult();
            Check(!edit1.IsError, $"#t347-2 带 expectedRevision 的首次 Edit 成功（实得：{Truncate(edit1.Content)}）");

            var afterEdit = File.ReadAllBytes(path);
            Check(afterEdit.Length > 3 && afterEdit[0] == 0xEF && afterEdit[1] == 0xBB && afterEdit[2] == 0xBF,
                "#t347-3 .ps1 的 BOM 被写回（前提，T-334 的口径）");

            var r2 = RevisionField(edit1.Content);
            Check(r2.Length == 64, "#t347-4 回执里带 revision");
            Check(r2 == Contract(path),
                $"#t347-5 回执 revision == 落盘后磁盘 revision（回执 {r2[..Math.Min(8, r2.Length)]} vs 磁盘 {Contract(path)[..8]}）");

            // 痛感现场：模型拿着刚给的 revision 改第二处，不该被当成「别人改了文件」
            var edit2 = RunEdit(path, "# tail", "# tail2", r2).GetAwaiter().GetResult();
            Check(!edit2.IsError,
                $"#t347-6 拿上一次回执 revision 连改第二处不许冲突（实得：{Truncate(edit2.Content)}）");
            Check(File.ReadAllText(path).Contains("# tail2"), "#t347-7 第二处确实改了");
        }

        // ── 判据 8：无 BOM 的脚本不该因为修这个而凭空长出 BOM ──
        {
            var path = Path.Combine(root, "t347-no-bom.ps1");
            File.WriteAllText(path, "Write-Host 'c'\r\n", new System.Text.UTF8Encoding(false));

            var r1 = RevisionIn(RunRead(path).GetAwaiter().GetResult().Content);
            var edit = RunEdit(path, "'c'", "'d'", r1).GetAwaiter().GetResult();
            Check(!edit.IsError, "#t347-8 无 BOM 脚本首次 Edit 成功");
            Check(RevisionField(edit.Content) == Contract(path), "#t347-9 无 BOM 脚本回执 revision == 磁盘");
            var bytes = File.ReadAllBytes(path);
            Check(!(bytes.Length > 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF),
                "#t347-10 无 BOM 脚本不许被写成带 BOM");
        }

        // ── 判据 11/12：非脚本文件（BOM 一律不写）口径同样要自洽 ──
        {
            var path = Path.Combine(root, "t347-plain.md");
            File.WriteAllBytes(path, [0xEF, 0xBB, 0xBF, .. System.Text.Encoding.UTF8.GetBytes("hello\n")]);

            var r1 = RevisionIn(RunRead(path).GetAwaiter().GetResult().Content);
            var edit = RunEdit(path, "hello", "world", r1).GetAwaiter().GetResult();
            Check(!edit.IsError, "#t347-11 .md 首次 Edit 成功");
            Check(RevisionField(edit.Content) == Contract(path), "#t347-12 .md 回执 revision == 磁盘");
        }

        // ── 判据 13：批量 edits 与行号寻址两条路径的回执同样要对得上 ──
        {
            var path = Path.Combine(root, "t347-batch.ps1");
            File.WriteAllBytes(
                path,
                [0xEF, 0xBB, 0xBF, .. System.Text.Encoding.UTF8.GetBytes("Write-Host 'x'\r\nWrite-Host 'y'\r\n")]);

            var left = RunEdits(path, ("'x'", "'X'"), ("'y'", "'Y'")).GetAwaiter().GetResult();
            Check(!left.IsError, "#t347-13 批量 edits 成功");
            Check(RevisionField(left.Content) == Contract(path),
                "#t347-14 批量 edits 回执 revision == 磁盘");
        }
        // ── 判据 15/16：Write 的成功回执以前根本没有 revision ──
        {
            var path = Path.Combine(root, "t347-write-bom.ps1");
            File.WriteAllBytes(
                path,
                [0xEF, 0xBB, 0xBF, .. System.Text.Encoding.UTF8.GetBytes("Write-Host 'old'\r\n")]);

            var r1 = RevisionIn(RunRead(path).GetAwaiter().GetResult().Content);
            var write = RunWrite(path, "Write-Host 'new'\r\n", r1).GetAwaiter().GetResult();
            Check(!write.IsError, $"#t347-15 Write 成功（实得：{Truncate(write.Content)}）");
            Check(RevisionField(write.Content) == Contract(path),
                "#t347-16 Write 回执 revision == 落盘后磁盘 revision（含 BOM）");
        }
    }

    private static string Truncate(string text) => text.Length <= 120 ? text : text[..120] + "…";

    /// <summary>Edit/Write 的回执是 JSON，revision 在 `"revision":"…"` 里（注意与 `revisionBefore` 区分）。</summary>
    private static string RevisionField(string json)
    {
        const string marker = "\"revision\":\"";
        var at = json.IndexOf(marker, StringComparison.Ordinal);
        if (at < 0)
        {
            throw new InvalidOperationException("回执里没有 revision：" + Truncate(json));
        }

        at += marker.Length;
        return json[at..json.IndexOf('"', at)];
    }
}
