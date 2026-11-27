using System;
using System.Collections.Generic;
using System.Text;

namespace WishfulClaw.Agent.Tools.FileTools;

/// <summary>
/// T-335：把模型从 `Read` 输出里**连行号一起抄下来**的那部分前缀剥掉。
///
/// ## 它解决的问题
///
/// `Read` 的输出长这样（`FileReadTool.cs:183-187`）：
///
/// ```
///      3	    public int X;
///      4	    public int Y;
/// ```
///
/// 行号与正文之间是一个 `\t`。模型能看见的**只有**这段带前缀的文本，
/// 照着抄就必然把 `     3\t` 带进 `oldText` —— 于是 `not found`。
/// 实测（见 T-335 §一）这是当下最常见的一类失败，比行尾更常见。
///
/// 提示词里写了「strip the leading spaces, line number and tab」，但**提示词不是防线**：
/// 抄漏一次就报错一次。工具能兜的就该兜掉。
///
/// ## 边界（三条，缺一条就会变成新的沉默故障）
///
/// 1. **只剥 `oldText`，绝不剥文件内容**。磁盘上真有一行以 `123\t` 开头（Markdown 表格、
///    数据文件），不许被误当行号。
/// 2. **必须逐行全部命中才算「带前缀」**。只有部分行像行号 ⇒ 那是巧合，**不剥**，
///    宁可继续 `not found`，也不能剥掉一段真实正文。
/// 3. **剥完只用于匹配**，并且回执里要告诉调用方「我剥过了」—— 否则模型下次照旧犯，
///    还不知道工具已经能兜。
///
/// ## 明确不做
///
/// 不做空白折叠、不做大小写忽略、不做正则匹配（沿用 T-334 §六的裁定）。
/// 「缩进差一格」这种**实质差异**必须继续失败 —— 模糊匹配会把「改错地方」
/// 变成新的沉默故障，那比报错危险得多。
/// </summary>
internal static partial class LineNumberPrefix
{
    /// <summary>剥除结果。</summary>
    internal readonly record struct StripResult(string Text, bool Stripped);

    /// <summary>
    /// 给出**所有**可能的剥除结果，按「越像照抄的原样」排前面。
    ///
    /// 为什么要多个候选：模型可能只漏了行号、把 `\t` 留下（实测形态 2），
    /// 也可能把整段 `     3\t` 都抄了（形态 1）。
    /// 两者都要能救，但**不能同时剥**（会把形态 2 多剥一层）。
    ///
    /// 调用方必须**逐个试、命中了才采用** —— 这是这套兜底安全的前提：
    /// 剥错了就找不到，找不到就当没剥，绝不误改。
    /// </summary>
    public static IReadOnlyList<StripResult> Candidates(string text)
    {
        var results = new List<StripResult>(2);

        // 候选 1：连行号一起剥（`     3\t正文` → `正文`）。
        var full = StripWith(text, line => IndexOfContentAfterLineNumber(line));
        if (full.Stripped)
        {
            results.Add(full);
        }

        // 候选 2：只剥行尾遗留的那个 Tab（`\t正文` → `正文`）。
        //
        // **只在多行时才启用**，这是刻意的保守：单行 `\tif (x)` 是一个合法的、带 Tab 缩进的
        // oldText。若把它剥成 `if (x)`，就会匹配到文件里**另一处**缩进更深的同名行 ——
        // 那不是「救回抄错的」而是「改错地方」，正是本工具最该避免的沉默故障。
        // 多行时整块都带 Tab 且剥完还能唯一命中，就几乎只可能是「剥了行号、忘了剥 Tab」。
        var tabOnly = StripWith(text, line => line.Length > 0 && line[0] == '\t' ? 1 : -1);
        if (tabOnly.Stripped
            && CountNonEmptyLines(text) >= 2
            && !results.Exists(r => r.Text == tabOnly.Text))
        {
            results.Add(tabOnly);
        }

        return results;
    }

    /// <summary>
    /// 如果 <paramref name="text"/> 的**每一行**都带「行号 + Tab」前缀，就把前缀剥掉。
    ///
    /// 「每一行」是硬条件：只有部分行匹配时原样返回、<c>Stripped = false</c>。
    /// 空行不参与判定（照抄时中间的空行本来就不带前缀），但会保留。
    /// </summary>
    public static StripResult Strip(string text) =>
        StripWith(text, line => IndexOfContentAfterLineNumber(line));

    /// <summary>按给定的「正文起始下标探测器」剥一遍；-1 表示这一行不带该前缀。</summary>
    private static StripResult StripWith(string text, Func<string, int> locateContentStart)
    {
        if (text.Length == 0)
        {
            return new StripResult(text, false);
        }

        var lines = SplitKeepEmpty(text);
        var builder = new StringBuilder(text.Length);
        var sawPrefixed = false;
        var sawUnprefixedContent = false;

        foreach (var (line, hasTerminator) in lines)
        {
            if (line.Length == 0 || IsWhitespaceOnly(line))
            {
                // 空行照原样保留，既不证明也不否证「这是照抄来的」。
                builder.Append(line);
                if (hasTerminator)
                {
                    builder.Append('\n');
                }
                continue;
            }

            var contentStart = locateContentStart(line);
            if (contentStart < 0 || contentStart >= line.Length)
            {
                sawUnprefixedContent = true;
                builder.Append(line);
            }
            else
            {
                sawPrefixed = true;
                builder.Append(line, contentStart, line.Length - contentStart);
            }

            if (hasTerminator)
            {
                builder.Append('\n');
            }
        }

        // 有任何一行不像前缀 ⇒ 整段不剥（约束 2）。
        if (!sawPrefixed || sawUnprefixedContent)
        {
            return new StripResult(text, false);
        }

        return new StripResult(builder.ToString(), true);
    }

    /// <summary>
    /// 判断一行是不是「前导空白 + 数字 + Tab」，是的话返回正文起始下标，否则 -1。
    ///
    /// 只认 `\t` 分隔符 —— `Read` 输出用的就是 `\t`（`FileReadTool.cs:186`）。
    /// 不用「前导空白 + 数字 + 任意空白」：那会把 `    42    value` 这种正文误判成行号。
    /// </summary>
    private static int IndexOfContentAfterLineNumber(string line)
    {
        var i = 0;

        // 行号前面的左侧空格（Read 用 PadLeft 对齐，所以可能是空格）。
        // 只吃空格，不吃 Tab —— Tab 在后面当分隔符。
        while (i < line.Length && line[i] == ' ')
        {
            i++;
        }

        var digitsStart = i;
        while (i < line.Length && line[i] >= '0' && line[i] <= '9')
        {
            i++;
        }

        if (i == digitsStart)
        {
            return -1;
        }

        if (i >= line.Length || line[i] != '\t')
        {
            return -1;
        }

        return i + 1;
    }

    private static int CountNonEmptyLines(string text)
    {
        var count = 0;
        foreach (var (line, _) in SplitKeepEmpty(text))
        {
            if (line.Length > 0 && !IsWhitespaceOnly(line))
            {
                count++;
            }
        }

        return count;
    }

    private static bool IsWhitespaceOnly(string line)    {
        foreach (var ch in line)
        {
            if (ch != ' ' && ch != '\t')
            {
                return false;
            }
        }

        return true;
    }

    /// <summary>
    /// 按 `\n` / `\r\n` / `\r` 切行，**保留空行**，并告诉调用方这一行原来有没有行尾。
    ///
    /// 与 <see cref="LineEndingAware.SplitLines"/> 的差别：那个按 `ReadLine` 口径不产出
    /// 末尾空行，适合定位；这个要**原样重建**文本，所以必须能还原末尾空行。
    /// </summary>
    private static List<(string Line, bool HasTerminator)> SplitKeepEmpty(string text)
    {
        var result = new List<(string, bool)>();
        var start = 0;

        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] == '\r')
            {
                result.Add((text.Substring(start, i - start), true));
                if (i + 1 < text.Length && text[i + 1] == '\n')
                {
                    i++;
                }

                start = i + 1;
                continue;
            }

            if (text[i] == '\n')
            {
                result.Add((text.Substring(start, i - start), true));
                start = i + 1;
            }
        }

        if (start <= text.Length - 1)
        {
            result.Add((text.Substring(start), false));
        }

        return result;
    }

    /// <summary>
    /// <paramref name="text"/> 看起来是不是「照着 <c>Read</c> 的输出抄下来的」（每行都带「行号 + Tab」）。
    ///
    /// 与 <see cref="Candidates"/> 的区别：那个回答「能剥成什么」，这个只回答「像不像」。
    /// 剥完仍找不到时要用它 —— 那时没有任何候选命中，但文案仍然该说「你带了行号」。
    /// </summary>
    public static bool LooksLikeLineNumberCopy(string text) =>
        StripWith(text, line => IndexOfContentAfterLineNumber(line)).Stripped;
}
