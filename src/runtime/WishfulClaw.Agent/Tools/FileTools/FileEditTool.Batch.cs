// T-344 拆分产物：`FileEditTool` 的批量 `edits` 路径与匹配助手。
//
// 拆的理由只有一条 —— `FileEditTool.cs` 加完 T-344 的兜底后到 544 行，超了 500 行门禁；
// 切点用的是文件里本来就有的分界（单条 old/new 一条路、批量 edits 一条路），没有按行数硬切。
//
// 两条路共用同一套判断（T-335 判据 7 要求行为一致）：精确匹配 → 剥行号再试 →
// 只差行尾空白再试 → 才报错。所以这里的东西不是「批量专用」，而是两条路共用的下半截。
using System.Text;
using System.Text.Json;
using WishfulClaw.Agent.Tools.AgentChanges;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Tools.FileTools;

public sealed partial class FileEditTool
{
    private static List<(string Old, string New)>? ReadEdits(JsonElement input)
    {
        if (!input.TryGetProperty("edits", out var editsElement) || editsElement.ValueKind != JsonValueKind.Array)
        {
            return null;
        }

        var edits = new List<(string Old, string New)>();
        foreach (var item in editsElement.EnumerateArray())
        {
            var oldText = JsonHelpers.GetString(item, "oldText")
                          ?? JsonHelpers.GetString(item, "old_string");
            var newText = JsonHelpers.GetString(item, "newText")
                          ?? JsonHelpers.GetString(item, "new_string");
            if (oldText is null || newText is null)
            {
                return null;
            }

            edits.Add((oldText, newText));
        }

        return edits;
    }

    /// <summary>
    /// 批量替换：**先整体校验，再动手**，保证「要么全成，要么全不动」。
    ///
    /// 混合行尾的文件会被整体拉平，`newText` 自带 `\r\n` 时还会变成 `\r\r\n`。
    /// 这里的做法是**只替换被选中的那一段字节**：原文的其余部分原样保留，
    /// newText 只按**这一段自己的**行尾补（`LineEndingAware.StyleOfSpan`）。
    /// </summary>
    private static string ApplyEdits(
        string original,
        List<(string Old, string New)> edits,
        out string? error,
        out bool anyStrippedLineNumbers,
        out bool anyLooseTrailingSpace)
    {
        error = null;
        anyStrippedLineNumbers = false;
        anyLooseTrailingSpace = false;

        // T-334 第二刀：整批共用一份折叠视图 —— 定位在折叠坐标里做，替换在原始坐标里做。
        var folded = LineEndingAware.Fold(original, out var foldToRaw);

        // 先整体校验，再动手 —— 校验和替换分成两趟，保证"要么全成，要么全不动"。
        var located = new List<(int Index, int Length, string New)>(edits.Count);
        foreach (var (oldText, newText) in edits)
        {
            if (oldText.Length == 0)
            {
                error = "Each edit requires a non-empty oldText";
                return original;
            }
            if (oldText == newText ||
                LineEndingAware.Fold(oldText, out _) == LineEndingAware.Fold(newText, out _))
            {
                error = "newText must differ from oldText";
                return original;
            }

            // T-334：在**折叠视图**里数 —— 模型给的 oldText 天然是 `\n`，
            // 磁盘上是 `\r\n` 也照样对得上。这是「看着一样却匹配失败」的解法。
            var needle = oldText;
            var occurrences = LineEndingAware.CountInFolded(folded, needle);

            // T-335：与老三参数路径同一套兜底 —— 原样找不到时，再逐个试剥掉行号前缀的候选。
            // 判据 7 要求两条路径行为一致，所以这里不能只修一边。
            if (occurrences == 0)
            {
                foreach (var candidate in LineNumberPrefix.Candidates(oldText))
                {
                    var candidateOccurrences = LineEndingAware.CountInFolded(folded, candidate.Text);
                    if (candidateOccurrences > 0)
                    {
                        needle = candidate.Text;
                        occurrences = candidateOccurrences;
                        anyStrippedLineNumbers = true;
                        break;
                    }
                }
            }

            // T-344：最后一道兜底 —— 只差行尾空白。
            // 排在剥行号之后、报错之前：正常调用走不到这里，走到了也只是「本来必错」变「能改」。
            TrailingSpaceMatch.Match? loose = null;
            if (occurrences == 0)
            {
                loose = TrailingSpaceMatch.FindUnique(folded, needle, newText, out var looseCandidates);
                if (loose is null && looseCandidates > 1)
                {
                    error =
                        "oldText only matches if trailing whitespace is ignored, and then it is not unique. " +
                        $"Provide more surrounding context.\noldText: {oldText}";
                    return original;
                }
            }

            if (occurrences == 0 && loose is null)
            {
                error = $"oldText not found in file.\n{LineNumberPrefix.DescribeMiss(folded, oldText)}\noldText: {oldText}";
                return original;
            }
            if (occurrences > 1)
            {
                error = $"oldText occurs {occurrences} times; each edit must match exactly once.\noldText: {oldText}";
                return original;
            }

            // 折叠坐标 → 原始字节区间。两条路各取各的坐标。
            if (loose is { } looseMatch)
            {
                var (looseIndex, looseLength) = LineEndingAware.ToRawSpan(
                    foldToRaw, looseMatch.FoldIndex, looseMatch.FoldLength);
                located.Add((looseIndex, looseLength, looseMatch.Replacement));
                anyLooseTrailingSpace = true;
                continue;
            }

            var hit = LineEndingAware.FindUnique(folded, needle)!.Value;
            var (rawIndex, rawLength) = LineEndingAware.ToRawSpan(foldToRaw, hit.FoldIndex, hit.FoldLength);
            located.Add((rawIndex, rawLength, newText));
        }

        // 重叠检测：两段被替换的区间相交 ⇒ 拒绝。否则先后顺序会影响结果。
        var ordered = located.OrderBy(e => e.Index).ToList();
        for (var i = 1; i < ordered.Count; i++)
        {
            if (ordered[i].Index < ordered[i - 1].Index + ordered[i - 1].Length)
            {
                error = "Edits overlap; split them or widen the context so they do not intersect.";
                return original;
            }
        }

        // 从后往前拼，避免前面的替换让后面的下标失效。
        // 每条只按**自己那一段**的行尾补 newText —— 混合行尾文件里不会把邻居的风格带过去。
        var builder = new StringBuilder(original);
        for (var i = ordered.Count - 1; i >= 0; i--)
        {
            var (index, length, replacement) = ordered[i];
            var styled = LineEndingAware.ApplyStyle(
                replacement,
                LineEndingAware.StyleOfSpan(original, index, length));
            builder.Remove(index, length);
            builder.Insert(index, styled);
        }
        return builder.ToString();
    }

    /// <summary>
    /// 在折叠视图里定位、在原始字符串里替换（老三参数路径专用）。
    ///
    /// 可能替换多处（`replace_all`），所以仍然**从后往前**拼 —— 折叠下标映射回原始下标后，
    /// 前面的替换不会让后面的区间失效。
    /// </summary>
    private static string ReplaceFolded(
        string original,
        string foldedContent,
        int[] foldToRaw,
        string foldedNeedle,
        string replacement,
        bool replaceAll)
    {
        var spans = new List<(int Index, int Length)>();
        var cursor = 0;
        while (foldedNeedle.Length > 0 && cursor <= foldedContent.Length - foldedNeedle.Length)
        {
            var hit = foldedContent.IndexOf(foldedNeedle, cursor, StringComparison.Ordinal);
            if (hit < 0)
            {
                break;
            }

            spans.Add(LineEndingAware.ToRawSpan(foldToRaw, hit, foldedNeedle.Length));
            cursor = hit + foldedNeedle.Length;
            if (!replaceAll)
            {
                break;
            }
        }

        // 从后往前拼，避免前面的替换让后面的下标失效。
        var builder = new StringBuilder(original);
        for (var i = spans.Count - 1; i >= 0; i--)
        {
            var (index, length) = spans[i];
            var styled = LineEndingAware.ApplyStyle(
                replacement,
                LineEndingAware.StyleOfSpan(original, index, length));
            builder.Remove(index, length);
            builder.Insert(index, styled);
        }

        return builder.ToString();
    }

    private static int CountOccurrences(string haystack, string needle)
    {
        var count = 0;
        var index = 0;
        while ((index = haystack.IndexOf(needle, index, StringComparison.Ordinal)) != -1)
        {
            count++;
            index += needle.Length;
        }
        return count;
    }

    private static string ReplaceFirst(string text, string search, string replace)
    {
        var index = text.IndexOf(search, StringComparison.Ordinal);
        return index < 0 ? text : text.Remove(index, search.Length).Insert(index, replace);
    }

    private static string EscapeJson(string s)
    {
        return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
    }
}
