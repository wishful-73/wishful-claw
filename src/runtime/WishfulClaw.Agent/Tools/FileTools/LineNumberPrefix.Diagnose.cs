using System;
using System.Collections.Generic;
using System.Text;

namespace WishfulClaw.Agent.Tools.FileTools;

/// <summary>
/// <see cref="LineNumberPrefix"/> 的**诊断**那一半：匹配失败时，把「差在哪」摆给调用方看。
///
/// 与剥前缀那一半（`LineNumberPrefix.cs`）分开的原因有两个：
///
/// 1. **职责不同**。那一半决定「能不能剥、剥完能不能命中」，改错会误改文件；
///    这一半只在**已经失败**之后跑，改错最多是文案难听。风险等级差一个量级，
///    放一个文件里被一起改动、一起 review，不合适。
/// 2. **行数**。合在一起 576 行，超 500 行门禁。这条边界是顺着职责切的，
///    不是为了让行数掉下来硬凑的。
/// </summary>
internal static partial class LineNumberPrefix
{
    /// <summary>
    /// 给「找不到」的报错补一段可自诊的提示：把 <paramref name="oldText"/> 与文件里最像的那一处并排放出来，
    /// 让调用方自己看见差在哪。
    ///
    /// 这**不是**模糊匹配 —— 工具不替人做替换，只是把两边摆出来。
    ///
    /// ── T-341：为什么不能只比第一行 ───────────────────────────────
    ///
    /// 旧实现取 oldText 的第一行、再找文件里跟它最像的一行，两条并排。
    /// 多行 oldText 失配时，第一行往往是**对的**（模型从 Read 抄下来，
    /// 头一行抄对、后面的缩进/内容抄错，是最常见的形态）——
    /// 于是「最接近的行」与「你的开头」逐字相同，报错信息量为零：
    ///
    ///     Closest line in the file:     indented four
    ///     Your old_text starts with:     indented four
    ///
    /// 真正的差异在第二行（文件 8 空格 / oldText 6 空格），报错根本没提。
    ///
    /// 现在改成：先拿首行在文件里**落点**（宽松匹配），然后逐行往下比，
    /// 报出**第一个分歧行**并带行号；空白可视化（空格→·、Tab→→），
    /// 因为「8 空格 vs 6 空格」肉眼看不见。
    ///
    /// 首行就落不到点时才退回 <see cref="ClosestLine"/> —— 那种情形下它是有用的。
    /// </summary>
    public static string DescribeMiss(string foldedContent, string oldText)
    {
        var wanted = MeaningfulLines(oldText);
        if (wanted.Count == 0)
        {
            return "It does not appear in the file at all.";
        }

        // 文案分两种：抄了行号的要说「我已经帮你剥过了」。
        // 不能靠调用方的 strippedLineNumbers —— 那个只在「剥完命中」时才为真，
        // 而恰恰是「剥完仍找不到」这一刻最需要说清（判据 6 实测踩到）。
        //
        // T-341：没抄行号就**不要**再念行号那句话 —— 这一例的 real 原因
        // 是缩进差两格，把注意力引到「行号」上是跑题。
        var lookedStripped = LooksLikeLineNumberCopy(oldText);

        var builder = new StringBuilder();
        builder.Append(lookedStripped
            ? "Your old_text was not found, even after removing the leading line numbers from it. Do not include the leading line number or the tab that Read prints — copy only the text after the tab."
            : "Your old_text was not found.");

        var fileLines = foldedContent.Split('\n');
        for (var i = 0; i < fileLines.Length; i++)
        {
            fileLines[i] = fileLines[i].TrimEnd('\r');
        }

        var diff = FindFirstDivergence(fileLines, wanted);
        if (diff is { } where)
        {
            AppendDivergence(builder, where);
            return builder.ToString();
        }

        // 首行就落不到点 —— 回到旧口径（比「最接近的行」）。
        // 比「最接近的行」要用**去掉前缀之后**的正文：否则 probe 里那截 `     3\t`
        // 让它跟任何一行都共享 0 个字符，明明有近乎一致的行也报不出（判据 6 实测）。
        var probeCore = StripPrefixForDisplay(wanted[0].Text);
        var best = ClosestLine(foldedContent, probeCore);
        if (best is not null)
        {
            builder.Append("\nClosest line in the file: ");
            builder.Append(Preview(best));
        }

        builder.Append("\nYour old_text starts with: ");
        builder.Append(Preview(wanted[0].Text));
        return builder.ToString();
    }

    /// <summary>oldText 里的一行：已剥行号前缀，并记住它在原抄件里的第几行（1-based）。</summary>
    private readonly record struct WantLine(string Text, int Ordinal);

    /// <summary>第一个分歧的位置。<paramref name="RanOutOfFile"/> 为真时文件已到底，<paramref name="WantOrdinal"/> 处没有对应行。</summary>
    private readonly record struct Divergence(
        int FileIndex,
        int WantIndex,
        int WantOrdinal,
        bool RanOutOfFile,
        string FileLine,
        string WantLineText);

    /// <summary>
    /// 把 oldText 拆成「待比对的行」：逐行剥行号前缀，跳过开头的纯空白行。
    ///
    /// 中间的空白行**保留** —— 它们是块的一部分，少了就对不上。
    /// </summary>
    private static List<WantLine> MeaningfulLines(string text)
    {
        var result = new List<WantLine>();
        var raw = text.Split('\n');
        var started = false;

        for (var i = 0; i < raw.Length; i++)
        {
            var line = StripPrefixForDisplay(raw[i].TrimEnd('\r'));
            if (!started && line.Length == 0)
            {
                continue;
            }

            started = true;
            result.Add(new WantLine(line, i + 1));
        }

        return result;
    }

    /// <summary>
    /// 先用首行在文件里「落点」（宽松：只比 TrimEnd 之后的内容），
    /// 再从落点逐行往下比（严格），返回走得最远的那个候选的第一个分歧。
    ///
    /// 全都一刀不错就不返回 —— 那是「本应命中却报 miss」的异常态，交给旧口径展示。
    /// </summary>
    private static Divergence? FindFirstDivergence(string[] fileLines, List<WantLine> wanted)
    {
        var anchor = wanted[0].Text.TrimEnd();
        if (anchor.Length == 0)
        {
            return null;
        }

        // 文件以换行结尾时，Split 会多出一个空元素 —— 它是「结尾」，不是空行。
        // 不排掉的话，「oldText 比文件长」会被报成「文件第 N 行是空的」（实测踩到）。
        var fileCount = fileLines.Length;
        if (fileCount > 0 && fileLines[fileCount - 1].Length == 0)
        {
            fileCount--;
        }

        Divergence? best = null;
        var bestWalked = -1;

        for (var start = 0; start < fileCount; start++)
        {
            if (!string.Equals(fileLines[start].TrimEnd(), anchor, StringComparison.Ordinal))
            {
                continue;
            }

            // 严格逐行比（行尾空格也算差异 —— 它正是失配的常见原因之一）。
            var k = 0;
            while (k < wanted.Count && start + k < fileCount
                   && string.Equals(fileLines[start + k], wanted[k].Text, StringComparison.Ordinal))
            {
                k++;
            }

            if (k >= wanted.Count)
            {
                continue; // 整块一模一样却报了 miss：不是本函数该解释的事
            }

            if (k <= bestWalked)
            {
                continue;
            }

            bestWalked = k;
            best = start + k >= fileCount
                ? new Divergence(start + k, k, wanted[k].Ordinal, true, string.Empty, wanted[k].Text)
                : new Divergence(start + k, k, wanted[k].Ordinal, false, fileLines[start + k], wanted[k].Text);
        }

        return best;
    }

    /// <summary>把「第一个分歧行」写成人能看的几行：位置 + 文件那行 + 你那行 + 差在哪。</summary>
    private static void AppendDivergence(StringBuilder builder, Divergence diff)
    {
        if (diff.RanOutOfFile)
        {
            builder.Append("\nThe file ends before your old_text does: your line ");
            builder.Append(diff.WantOrdinal);
            builder.Append(" has no counterpart in the file.");
            return;
        }

        builder.Append(diff.WantIndex == 0
            ? "\nYour old_text starts with a line the file does not have exactly"
            : "\nThe first line matches the file, but the next one does not");
        builder.Append(" (file line ");
        builder.Append(diff.FileIndex + 1);
        builder.Append(", your line ");
        builder.Append(diff.WantOrdinal);
        builder.Append("):");

        builder.Append("\n  file : ");
        builder.Append(PreviewVisible(diff.FileLine));
        builder.Append("\n  yours: ");
        builder.Append(PreviewVisible(diff.WantLineText));

        if (OnlyWhitespaceDiffers(diff.FileLine, diff.WantLineText))
        {
            builder.Append("\n  (the only difference is whitespace — count the leading spaces/Tabs)");
        }

        builder.Append("\n  (· is a space, → is a Tab)");
    }

    /// <summary>两行去掉所有空白后是否相同 —— 用来把「只差缩进」这种情况点明。</summary>
    private static bool OnlyWhitespaceDiffers(string a, string b) =>
        string.Equals(SqueezeWhitespace(a), SqueezeWhitespace(b), StringComparison.Ordinal);

    private static string SqueezeWhitespace(string text)
    {
        var builder = new StringBuilder(text.Length);
        foreach (var ch in text)
        {
            if (!char.IsWhiteSpace(ch))
            {
                builder.Append(ch);
            }
        }

        return builder.ToString();
    }

    /// <summary>把一行里可能存在的「行号 + Tab」前缀去掉，只用于报错展示。</summary>
    private static string StripPrefixForDisplay(string line)
    {
        var contentStart = IndexOfContentAfterLineNumber(line);
        if (contentStart >= 0 && contentStart < line.Length)
        {
            return line.Substring(contentStart);
        }

        // 只留了一个 Tab 的形态（判据 2）。
        return line.Length > 0 && line[0] == '\t' ? line.Substring(1) : line;
    }

    /// <summary>
    /// 把行里的空白显形：空格→`·`、Tab→`→`。
    ///
    /// 只显形**前导与行尾**的空白（那两处是缩进/对齐出错的高发区），
    /// 中间的空格保留原样 —— 一条长行全换成 `·` 就没法读了。
    /// 超长截断，但截断时补一句「后面还有」，不让人误以为行就这么短。
    /// </summary>
    private static string PreviewVisible(string line)
    {
        var tabbed = line.Replace("\t", "→");

        var lead = 0;
        while (lead < tabbed.Length && tabbed[lead] == ' ')
        {
            lead++;
        }

        var tail = tabbed.Length;
        while (tail > lead && tabbed[tail - 1] == ' ')
        {
            tail--;
        }

        var builder = new StringBuilder(tabbed.Length + 4);
        builder.Append('·', lead);
        builder.Append(Preview(tabbed.Substring(lead, tail - lead)));
        builder.Append('·', tabbed.Length - tail);
        return builder.ToString();
    }

    /// <summary>在文件里找与 <paramref name="probe"/> 共享前缀最长的那一行（纯展示，不参与匹配）。</summary>
    private static string? ClosestLine(string foldedContent, string probe)
    {
        string? best = null;
        var bestScore = 0;
        var probeCore = probe.TrimStart();

        foreach (var line in foldedContent.Split('\n'))
        {
            var core = line.Trim();
            if (core.Length == 0)
            {
                continue;
            }

            var score = SharedPrefix(core, probeCore);

            // 包含关系也算近（模型多抄了前后缀时属于这种情况）。
            if (score == 0)
            {
                if (core.Contains(probeCore, StringComparison.Ordinal) || probeCore.Contains(core, StringComparison.Ordinal))
                {
                    score = 1;
                }
            }

            if (score > bestScore)
            {
                bestScore = score;
                best = line;
            }
        }

        return bestScore >= 3 ? best : null;
    }

    private static int SharedPrefix(string a, string b)
    {
        var limit = Math.Min(a.Length, b.Length);
        var i = 0;
        while (i < limit && a[i] == b[i])
        {
            i++;
        }

        return i;
    }

    private static string Preview(string line)
    {
        var trimmed = line.Replace("\t", "\\t");
        const int Max = 80;
        return trimmed.Length <= Max ? trimmed : trimmed.Substring(0, Max) + "…";
    }
}
