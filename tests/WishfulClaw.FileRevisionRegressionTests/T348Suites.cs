using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-348 回归：Read 被截断 / 越界 / 空文件时必须**说出实情**。
///
/// 现状：`limit` 默认 2000，超过就直接 break，尾部只有 `[revision: …]`。
/// 一个 5000 行的文件，模型看到的是「2000 行 + revision」，它会合理地以为读完了 ——
/// 然后基于「文件就 2000 行」下判断，或者去 Edit 一个它根本没看见的位置。
/// offset 超出末尾时更糟：输出只剩 revision 行，看起来像空文件。
///
/// 这一组锁四件事：
/// 1. 截断 ⇒ 说明「总共 N 行、给的是 a-b、下一段用 offset=b+1」；
/// 2. offset 越界 ⇒ 说明实有行数，并且是错误（不是「空文件」）；
/// 3. 空文件 ⇒ 明说 empty；
/// 4. 完整读完的小文件 ⇒ **不许**加这些噪音（不能每读一次都多两行）。
/// </summary>
internal static partial class Program
{
    private static void RunReadBoundsSuite(string root)
    {
        // ── 判据 1/2：5000 行文件，默认 limit 截断 ──
        {
            var path = Path.Combine(root, "t348-big.txt");
            File.WriteAllText(path, string.Join("\n", Enumerable.Range(1, 5000)) + "\n");

            var read = RunRead(path).GetAwaiter().GetResult();
            Check(!read.IsError, "#t348-1 大文件默认读成功");
            Check(read.Content.Contains("2000\t2000"), "#t348-2 默认给到第 2000 行（前提）");
            Check(read.Content.Contains("5000"),
                "#t348-3 截断时必须报出总行数（实得尾部：" + Tail(read.Content) + "）");
            Check(read.Content.Contains("offset=2001") || read.Content.Contains("offset 2001"),
                "#t348-4 必须指出下一段怎么读");
        }

        // ── 判据 5：offset 越界 ──
        {
            var path = Path.Combine(root, "t348-small.txt");
            File.WriteAllText(path, "a\nb\nc\n");

            var read = RunRead(path, offset: 999).GetAwaiter().GetResult();
            Check(read.IsError, "#t348-5 offset 越界要按错误回（现在会静默返回只剩 revision 的空结果）");
            Check(read.Content.Contains("3"), "#t348-6 越界错误里要说出实有 3 行");
        }

        // ── 判据 7：空文件 ──
        {
            var path = Path.Combine(root, "t348-empty.txt");
            File.WriteAllText(path, string.Empty);

            var read = RunRead(path).GetAwaiter().GetResult();
            Check(!read.IsError, "#t348-7 空文件不是错误");
            Check(read.Content.Contains("empty", StringComparison.OrdinalIgnoreCase),
                "#t348-8 空文件要说明 empty（实得：" + Tail(read.Content) + "）");
        }

        // ── 判据 9：完整读完的小文件不许加噪音 ──
        {
            var path = Path.Combine(root, "t348-fit.txt");
            File.WriteAllText(path, "x\ny\nz\n");

            var read = RunRead(path).GetAwaiter().GetResult();
            Check(!read.Content.Contains("showing") && !read.Content.Contains("of 3"),
                "#t348-9 读完整时不许出现截断提示（实得：" + Tail(read.Content) + "）");
            Check(read.Content.Contains("[revision: "), "#t348-10 revision 仍在（前提）");
        }

        // ── 判据 11：offset 正好落在末尾之后一行（边界不越界）──
        {
            var path = Path.Combine(root, "t348-edge.txt");
            File.WriteAllText(path, "p\nq\n");

            var read = RunRead(path, offset: 3).GetAwaiter().GetResult();
            Check(read.IsError, "#t348-11 offset=行数+1 同样是越界，不许当成空结果");
        }
    }

    private static string Tail(string text)
    {
        var trimmed = text.Replace("\r", string.Empty).TrimEnd('\n');
        return trimmed.Length <= 90 ? trimmed : "…" + trimmed[^90..];
    }
}
