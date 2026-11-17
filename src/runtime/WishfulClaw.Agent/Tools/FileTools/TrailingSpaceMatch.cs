// T-344：`oldText` 只因**行尾空白**不同就整体 miss 的兜底匹配。
//
// 真机形态（跟着是逐字抄下来的）：
//   磁盘上  `    spaced line   `（行尾三个空格）
//   oldText `    spaced line`     → `oldText not found in file.`
// 而两行 `TrimEnd` 之后一模一样 —— 模型看不见自己少抄了三个空格，
// 报错里那两个字符串在人眼里长得完全相同，于是它只能whole重抄一遍再来，还是一样的结果。
//
// 这个文件只做一件事：**整行对整行**地找，比较时忽略每行行尾的 ` ` / `\t`。
// 刻意保持窄：oldText 的第一行必须落在某行的行首、最后一行必须落到某行的行尾，
// 所以「从行中间开始改一段」这种正常用法不会走到这里（走了也会因为对不齐而找不到，
// 退回原来的报错），不会悄悄替模型猜范围。
using System.Text;

namespace WishfulClaw.Agent.Tools.FileTools;

internal static class TrailingSpaceMatch
{
    /// <summary>
    /// 一次「忽略行尾空白」的命中。坐标是**折叠视图**里的坐标（`\n` 已归一），
    /// 调用方负责翻回原始字节区间，与精确匹配那条路一样。
    /// `Replacement` 不是原样的 newText —— 见 <see cref="BuildReplacement"/>。
    /// </summary>
    public readonly record struct Match(int FoldIndex, int FoldLength, string Replacement);

    /// <summary>
    /// 找唯一的那一处。多于一处或一处都没有就返回 null，由调用方维持原来的失败语义
    /// （报错文案里那句「provide more surrounding context」比我们替它挑一个安全）。
    /// </summary>
    public static Match? FindUnique(string foldedContent, string oldText, string newText, out int candidates)
    {
        candidates = 0;
        if (foldedContent.Length == 0 || oldText.Length == 0)
        {
            return null;
        }

        var contentLines = SplitLines(foldedContent);
        var needleLines = SplitNeedle(oldText);
        if (needleLines.Count == 0 || needleLines.Count > contentLines.Count)
        {
            return null;
        }

        Match? found = null;
        var last = contentLines.Count - needleLines.Count;
        for (var i = 0; i <= last; i++)
        {
            if (!WindowMatches(contentLines, i, needleLines))
            {
                continue;
            }

            candidates++;
            if (candidates > 1)
            {
                // 已经知道不唯一了，没必要把剩下的数完去拼文案。
                return null;
            }

            var start = contentLines[i].Start;
            var end = contentLines[i + needleLines.Count - 1].End;
            var replacement = BuildReplacement(contentLines, i, needleLines, newText);
            found = new Match(start, end - start, replacement);
        }

        return candidates == 1 ? found : null;
    }

    private static bool WindowMatches(List<(int Start, int End, string Text)> lines, int offset, List<string> needleLines)
    {
        for (var k = 0; k < needleLines.Count; k++)
        {
            if (!LineEqualsIgnoringTrailingSpace(lines[offset + k].Text, needleLines[k]))
            {
                return false;
            }
        }

        return true;
    }

    /// <summary>
    /// 整行相等，只忽略行尾的 ` ` / `\t`。
    /// 行首空白**照样参与比较** —— 它是有意义的（缩进层级），而且 T-341 那个真机上
    /// 「八空格写成六空格」的例子正是靠行首的差异才被定位到。
    /// </summary>
    private static bool LineEqualsIgnoringTrailingSpace(string line, string needle)
        => string.Equals(TrimEnd(line), TrimEnd(needle), StringComparison.Ordinal);

    /// <summary>
    /// 生成替换文本。
    ///
    /// 关键的一条：**没改的行保留磁盘上的原样字节**（连行尾那几个空格一起）。
    /// 否则模型改一个字符，Git 里会把整段的行尾空格都标成改动 —— 那种 diff 没法 review。
    /// 行数对不上（模型合并/拆分了行）就按 newText 原样来，不做对齐猜测。
    /// </summary>
    private static string BuildReplacement(
        List<(int Start, int End, string Text)> lines,
        int offset,
        List<string> needleLines,
        string newText)
    {
        var newLines = SplitNeedle(newText);
        if (newLines.Count != needleLines.Count)
        {
            return newText;
        }

        var builder = new StringBuilder(newText.Length + 8);
        for (var k = 0; k < newLines.Count; k++)
        {
            if (k > 0)
            {
                builder.Append('\n');
            }

            var original = lines[offset + k].Text;
            builder.Append(TrimEnd(original) == TrimEnd(newLines[k]) ? original : newLines[k]);
        }

        return builder.ToString();
    }

    private static List<(int Start, int End, string Text)> SplitLines(string content)
    {
        var lines = new List<(int Start, int End, string Text)>();
        var start = 0;
        for (var i = 0; i < content.Length; i++)
        {
            if (content[i] != '\n')
            {
                continue;
            }

            lines.Add((start, i, content.Substring(start, i - start)));
            start = i + 1;
        }

        // 文件以换行结尾时不再补一个「幽灵空行」——
        // T-341 在这上面栽过：多出来的空元素会被报成「文件某行是空的」。
        if (start < content.Length)
        {
            lines.Add((start, content.Length, content.Substring(start)));
        }

        return lines;
    }

    private static List<string> SplitNeedle(string text)
    {
        var lines = text.Split('\n');
        var result = new List<string>(lines.Length);
        foreach (var line in lines)
        {
            result.Add(line);
        }

        // oldText 以换行结尾是常见的抄法（选中一整段），末尾那个空元素不是一行。
        if (result.Count > 0 && result[^1].Length == 0)
        {
            result.RemoveAt(result.Count - 1);
        }

        return result;
    }

    /// <summary>
    /// T-355：除了 `' '` / `'\t'`，还要剥掉行尾的 `'\r'`。
    ///
    /// 原因：进来的两样东西不在同一个坐标系里 —— <c>foldedContent</c> 已经被
    /// <see cref="LineEndingAware.Fold"/> 剥掉 `\r`（只剩 `\n`），而 <c>oldText</c> 是模型
    /// 原样给的。oldText 走 CRLF 时，每行都比内容多一个 `\r`，整行比较恒不相等，
    /// T-344 那道兜底就一次都命不中，报的还是「not found」。
    ///
    /// 同一层的剥行号兜底（<see cref="LineNumberPrefix"/>）是先把候选折叠再比的，
    /// 行尾空白这条之前没折 —— 两条兜底坐标系不一致就是这个 bug。
    /// `\r` 在折叠视图里不可能属于内容，剥掉它不会把任何真实差异吃掉。
    /// </summary>
    private static string TrimEnd(string value)
    {
        var end = value.Length;
        while (end > 0 && value[end - 1] is ' ' or '\t' or '\r')
        {
            end--;
        }

        return end == value.Length ? value : value.Substring(0, end);
    }
}
