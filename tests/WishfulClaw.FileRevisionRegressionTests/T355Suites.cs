using System.Text;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-355 回归：T-344 那道「只差行尾空白」的兜底，遇到 **CRLF 的 oldText** 时整个失效。
///
/// <c>TrailingSpaceMatch.FindUnique</c> 拿到的是两样不同坐标系的东西：
/// <c>foldedContent</c>（`\r` 已被 <c>LineEndingAware.Fold</c> 剥掉，只剩 `\n`）和
/// <c>oldString</c> / <c>needle</c>（**未折叠**，模型给什么就是什么）。
///
/// 而 <c>TrimEnd</c> 只剥 `' '` 和 `'\t'`，不剥 `'\r'`。于是 oldText 走 CRLF 时，
/// 每行都比折叠后的内容多一个 `\r`，整行比较恒不相等 —— 兜底一次都命不中，
/// 报的还是「not found」。
///
/// 同一层里，剥行号那条兜底（`LineNumberPrefix`）是**先把候选折叠再比**的
/// （`LineEndingAware.Fold(candidate.Text, out _)`），行尾空白这条没折。
/// 两条兜底的坐标系不一致，就是这个 bug。
///
/// 触发形态很日常：模型从任何 Windows 语境里抄一段带 `\r\n` 的文本当 oldText。
/// </summary>
internal static partial class Program
{
    private static void RunTrailingSpaceCrlfSuite(string root)
    {
        // 磁盘上是 CRLF，且那行行尾带三个空格
        const string seed = "keep\r\n    spaced line   \r\nend\r\n";

        // ── ① CRLF 的 oldText：T-344 兜底必须照样命中 ──
        var p1 = NewFile(root, "t355-1.txt", seed);
        var r1 = RunEdit(
            p1,
            oldString: "    spaced line\r\nend",
            newString: "    spaced line fixed\r\nend").Result;

        Check(!r1.IsError,
            $"#t355-1 CRLF 的 oldText 只差行尾空格 ⇒ 能改（实得：{Truncate(r1.Content)}）");
        Check(r1.Content.Contains("\"matchedIgnoringTrailingWhitespace\":true", StringComparison.Ordinal),
            $"#t355-1b 回执仍要点明是「忽略行尾空白」匹配上的（实得：{Truncate(r1.Content)}）");

        var after1 = File.ReadAllText(p1);
        Check(after1.Contains("    spaced line fixed", StringComparison.Ordinal),
            "#t355-1c 改到了正确那一行");
        Check(after1.StartsWith("keep\r\n", StringComparison.Ordinal),
            "#t355-1d 未改动的行保留 CRLF 原样");

        // ── ② 批量 edits 那条路径同一套判断（T-335 判据 7 的「两边一致」） ──
        var p2 = NewFile(root, "t355-2.txt", seed);
        var r2 = RunEdits(p2, ("    spaced line\r\nend", "    spaced line via batch\r\nend")).Result;
        Check(!r2.IsError,
            $"#t355-2 批量路径同样能改（实得：{Truncate(r2.Content)}）");
        Check(File.ReadAllText(p2).Contains("    spaced line via batch", StringComparison.Ordinal),
            "#t355-2b 批量路径改到了正确那一行");

        // ── ③ 反向：CRLF 的 oldText 也不许把「行首缩进不对」蒙对（兜底不吞缩进错误） ──
        const string indentSeed = "line one\r\n    indented four\r\n        indented eight\r\ntail\r\n";
        var p3 = NewFile(root, "t355-3.txt", indentSeed);
        var r3 = RunEdit(
            p3,
            oldString: "    indented four\r\n      indented eight",
            newString: "x\r\ny").Result;
        Check(r3.IsError, $"#t355-3 CRLF oldText 下缩进错了仍然报错（实得：{Truncate(r3.Content)}）");
        Check(File.ReadAllText(p3) == indentSeed, "#t355-3b 零副作用");

        // ── ④ 反向：CRLF oldText 的「不唯一」也要说「不唯一」，不是说「找不到」 ──
        const string dupSeed = "alpha   \r\nbeta\r\nmid\r\nalpha  \r\nbeta\r\n";
        var p4 = NewFile(root, "t355-4.txt", dupSeed);
        var r4 = RunEdit(p4, oldString: "alpha\r\nbeta", newString: "alpha\r\nBETA").Result;
        Check(r4.IsError && r4.Content.Contains("not unique", StringComparison.Ordinal),
            $"#t355-4 CRLF oldText 下兜底命中不唯一 ⇒ 说「not unique」（实得：{Truncate(r4.Content)}）");
        Check(File.ReadAllText(p4) == dupSeed, "#t355-4b 零副作用");
    }
}
