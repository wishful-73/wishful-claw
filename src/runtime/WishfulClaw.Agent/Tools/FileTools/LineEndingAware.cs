using System;
using System.Collections.Generic;
using System.Text;

namespace WishfulClaw.Agent.Tools.FileTools;

/// <summary>
/// T-334：行尾感知的文本匹配与替换。**两条寻址路径（按内容 / 按行号）共用这一份。**
///
/// ## 它解决的问题
///
/// `Read` 的输出是「行号 + Tab + 按 `\n` 切开的正文」，从里面照抄出来的文本天然是 `\n`，
/// 而磁盘上这份 `.cs` / `.ts` 很可能是 `\r\n`。肉眼绝对看不出来（§2.3），
/// 所以在原文上直接 `IndexOf` 必然找不到 —— 这就是「看着一模一样却匹配失败」。
///
/// ## 做法：折叠视图 + 下标映射
///
/// 1. 在原文上建一个「折叠视图」：`\r\n` → `\n`，单独 `\r` → `\n`，同时记一张
///    `折叠下标 → 原始下标` 的表；
/// 2. 在折叠视图里 `IndexOf`，拿到**折叠区间**；
/// 3. 用映射表把区间换回**原始字节区间**，只替换那一段；
/// 4. `newText` 原样插入，仅把它的 `\n` 补成**那一段原文**用的行尾。
///
/// 这样原文其余部分一个字节都不动，混合行尾文件也不会被整体拉平。
///
/// ## 明确不做（§六）
///
/// 不做空白折叠、不做大小写忽略、不做正则。只做行尾等价 —— 匹配失败必须继续失败。
/// 模糊匹配会把「改错地方」变成新的沉默故障。
/// </summary>
public static class LineEndingAware
{
    /// <summary>行尾风格。只有两种 — <c>\r\n</c> 与 <c>\n</c>。</summary>
    public enum Style
    {
        /// <summary>LF（`\n`）。文件里压根没有换行时也取这个。</summary>
        Lf,

        /// <summary>CRLF（`\r\n`）。</summary>
        CrLf,
    }

    /// <summary>
    /// 探测**全文件**的行尾风格。
    ///
    /// 取**第一个出现的换行**来决定，而不是「见没见过 `\r\n`」—— 对齐 hashline 的
    /// `detectLineEnding`（`packages/hashline/src/normalize.ts:10-16`）。
    /// 旧代码用 <c>content.Contains("\r\n")</c> 判断：只要文件里**任意一处**是 CRLF
    /// 就把整篇拉成 CRLF。混合行尾文件改一行、整篇 `git diff` 飘红，就是那个写法造成的。
    ///
    /// 注意：这个值只用于「没有任何上下文可依」的兜底。**区间替换走
    /// <see cref="StyleOfSpan"/>，看的是那一段自己**，不是全文件。
    /// </summary>
    public static Style Detect(string text)
    {
        var lf = text.IndexOf('\n');
        if (lf < 0)
        {
            return Style.Lf;
        }

        return lf > 0 && text[lf - 1] == '\r' ? Style.CrLf : Style.Lf;
    }

    /// <summary>
    /// 全文行尾是否一致。混合行尾文件用折叠映射照样安全，这个只用于日志 / 报错说明 ——
    /// **不参与任何替换决策**（参与决策会让「混合」变成了第三种行为，更难推理）。
    /// </summary>
    public static bool IsUniform(string text)
    {
        var seenCrLf = false;
        var seenLoneLf = false;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] != '\n')
            {
                continue;
            }

            if (i > 0 && text[i - 1] == '\r')
            {
                seenCrLf = true;
            }
            else
            {
                seenLoneLf = true;
            }

            if (seenCrLf && seenLoneLf)
            {
                return false;
            }
        }

        return true;
    }

    /// <summary>
    /// 折叠视图：把 `\r\n` 与独行 `\r` 都变成单个 `\n`。
    ///
    /// 返回的 <paramref name="foldToRaw"/> 长度是 <c>折叠后长度 + 1</c>，
    /// 最后一项是**原文长度** —— 这样「区间末端」也能直接查表，不用特判末位。
    /// </summary>
    public static string Fold(string raw, out int[] foldToRaw)
    {
        // 没有 \r 时折叠视图就是原文本身，映射是恒等的。
        if (raw.IndexOf('\r') < 0)
        {
            foldToRaw = new int[raw.Length + 1];
            for (var i = 0; i <= raw.Length; i++)
            {
                foldToRaw[i] = i;
            }

            return raw;
        }

        var builder = new StringBuilder(raw.Length);
        var map = new List<int>(raw.Length + 1);

        for (var i = 0; i < raw.Length; i++)
        {
            if (raw[i] == '\r')
            {
                // `\r\n` 与裸 `\r` 都只产出一个折叠位，指向 `\r` 那一格。
                map.Add(i);
                builder.Append('\n');

                // `\r\n` 的第二半不再单独占一个折叠位。
                if (i + 1 < raw.Length && raw[i + 1] == '\n')
                {
                    i++;
                }

                continue;
            }

            map.Add(i);
            builder.Append(raw[i]);
        }

        // 末端哨兵：折叠位置「最后一格之后」对应原文末尾。
        map.Add(raw.Length);

        foldToRaw = map.ToArray();
        return builder.ToString();
    }

    /// <summary>
    /// 把折叠视图里的区间 `[foldStart, foldStart + foldLength)` 换回原文区间。
    /// </summary>
    public static (int Index, int Length) ToRawSpan(int[] foldToRaw, int foldStart, int foldLength)
    {
        var rawStart = foldToRaw[foldStart];
        return (rawStart, foldToRaw[foldStart + foldLength] - rawStart);
    }

    /// <summary>
    /// 一段原文用的是哪种行尾。**按这一段自己看**，不看全文件 ——
    /// 混合行尾文件里，替换一行不该把这一行改成邻居的风格。
    ///
    /// 区间内没有换行（单行替换）时，**往前找最近的那个换行**；找不到才退回全文件探测。
    /// 不能直接退回全文件：混合行尾文件里「第一个换行」可能离得很远，多半不是这一片的风格。
    /// </summary>
    public static Style StyleOfSpan(string raw, int index, int length)
    {
        var end = Math.Min(index + length, raw.Length);
        for (var i = Math.Max(0, index); i < end; i++)
        {
            if (raw[i] == '\n')
            {
                return i > 0 && raw[i - 1] == '\r' ? Style.CrLf : Style.Lf;
            }
        }

        // 往前找最近的换行 —— 用「本行所属的上一个行尾」代表这一片的风格。
        for (var i = Math.Min(index, raw.Length) - 1; i >= 0; i--)
        {
            if (raw[i] == '\n')
            {
                return i > 0 && raw[i - 1] == '\r' ? Style.CrLf : Style.Lf;
            }
        }

        return Detect(raw);
    }

    /// <summary>
    /// 把 <paramref name="replacement"/> 的 `\n` 补成 <paramref name="style"/> 要求的行尾。
    ///
    /// **只对要插入的这一段生效**，不碰文件其他地方。已经是 `\r\n` 的不重复补 ——
    /// 旧代码 `updated.Replace("\n", "\r\n")` 会把 `\r\n` 变成 `\r\r\n`，那是 §2.2 的第二个坑。
    /// </summary>
    public static string ApplyStyle(string replacement, Style style)
    {
        if (style != Style.CrLf)
        {
            return replacement;
        }

        if (replacement.IndexOf('\n') < 0)
        {
            return replacement;
        }

        // 先收成纯 \n，再统一补 —— 这是唯一不会产出 \r\r\n 的顺序。
        var normalized = replacement.Replace("\r\n", "\n").Replace('\r', '\n');
        return normalized.Replace("\n", "\r\n");
    }

    /// <summary>
    /// 在折叠视图里找 <paramref name="needle"/>（会先折叠它）的唯一出现位置。
    ///
    /// 找到 0 次或不止一次都返回 <c>null</c> —— 由调用方用
    /// <see cref="CountInFolded"/> 给准确文案。这里不抛、不猜。
    /// </summary>
    public static (int FoldIndex, int FoldLength)? FindUnique(string rawFolded, string needle)
    {
        var foldedNeedle = Fold(needle, out _);
        if (foldedNeedle.Length == 0)
        {
            return null;
        }

        var first = rawFolded.IndexOf(foldedNeedle, StringComparison.Ordinal);
        if (first < 0)
        {
            return null;
        }

        if (rawFolded.IndexOf(foldedNeedle, first + 1, StringComparison.Ordinal) >= 0)
        {
            return null;
        }

        return (first, foldedNeedle.Length);
    }

    /// <summary>折叠视图里 <paramref name="needle"/> 出现了几次（用于「不唯一」的报错文案）。</summary>
    public static int CountInFolded(string rawFolded, string needle)
    {
        var foldedNeedle = Fold(needle, out _);
        if (foldedNeedle.Length == 0)
        {
            return 0;
        }

        var count = 0;
        var index = 0;
        while (index <= rawFolded.Length - foldedNeedle.Length)
        {
            var hit = rawFolded.IndexOf(foldedNeedle, index, StringComparison.Ordinal);
            if (hit < 0)
            {
                break;
            }

            count++;
            index = hit + foldedNeedle.Length;
        }

        return count;
    }

    /// <summary>
    /// 把原文切成行（行尾不含在内容里）。
    ///
    /// **口径必须与 <see cref="FileReadTool"/> 的 `StreamReader.ReadLine` 一致** ——
    /// 行号路径靠它定位，两处差一格模型就会改错行：
    /// `\r\n`、`\n`、`\r` 都算行尾；末尾有换行时**不额外补一个空行**。
    ///
    /// 每项含义：<c>Start</c> 该行在原文中的起始下标；<c>End</c> 不含行尾的结束下标；
    /// <c>TerminatorEnd</c> 含行尾之后的结束下标（删整行时用它把行尾一起删掉）。
    /// </summary>
    public static (int Start, int End, int TerminatorEnd)[] SplitLines(string raw)
    {
        var lines = new List<(int, int, int)>(Math.Max(1, raw.Length / 40));
        var lineStart = 0;

        for (var i = 0; i < raw.Length; i++)
        {
            if (raw[i] == '\r')
            {
                var contentEnd = i;
                var terminatorEnd = i + 1;
                if (i + 1 < raw.Length && raw[i + 1] == '\n')
                {
                    terminatorEnd = i + 2;
                    i++;
                }

                lines.Add((lineStart, contentEnd, terminatorEnd));
                lineStart = terminatorEnd;
                continue;
            }

            if (raw[i] == '\n')
            {
                lines.Add((lineStart, i, i + 1));
                lineStart = i + 1;
            }
        }

        // 末尾没有换行 ⇒ 还有最后一行。有换行 ⇒ 不再补空行（与 ReadLine 一致）。
        if (lineStart < raw.Length)
        {
            lines.Add((lineStart, raw.Length, raw.Length));
        }

        return lines.ToArray();
    }
}
