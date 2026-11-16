using System.Text;
using System.Text.Json;

namespace WishfulClaw.Agent.Tools.FileTools;

using static WishfulClaw.Agent.Tools.ToolHelpers;

/// <summary>
/// T-334 第三刀：`Edit` 的**第二种寻址方式** —— 按行号替换。
///
/// ```jsonc
/// Edit({ file_path, startLine: 2, endLine: 4, newText: "...", expectedRevision: "..." })
/// ```
///
/// 这是与 `old_string` / `edits[]` **并列**的路径，不是替换它。
/// 老大原话（2026-11-16 15:38）：「行号只是其中一种可选方式，可以传 oldText 也可以走行号形式」。
///
/// ## 为什么单独一个文件
///
/// 三条硬规则（互斥 / 强制 revision / 越界报错）各自都要写一段校验和一段文案，
/// 塞进 `FileEditTool` 会把它推过 500 行的门禁红线。分开之后两边都能一眼读完。
///
/// ## 与内容寻址共用什么
///
/// 行尾处理完全走 <see cref="LineEndingAware"/>：切行用 <c>SplitLines</c>（口径与 `Read` 一致），
/// 补行尾用 <c>StyleOfSpan</c> + <c>ApplyStyle</c>。替换只动目标区间，其余字节不动。
/// </summary>
internal static class LineRangeEdit
{
    /// <summary>一次行号替换请求。</summary>
    internal readonly record struct Request(int StartLine, int EndLine, string NewText);

    /// <summary>
    /// 判断这次调用是不是走行号路径，是的话把参数解析出来。
    ///
    /// 判据 1（§五 1 / §4.2 第 1 条）：给了行号参数又给内容参数 ⇒ **报错**，不是「优先用哪个」。
    /// 语义歧义比报错危险得多。
    ///
    /// 返回 false 表示「不是行号路径」，调用方照旧走内容寻址。
    /// </summary>
    public static bool TryRead(JsonElement input, out Request request, out string? error)
    {
        request = default;
        error = null;

        var hasStart = input.TryGetProperty("startLine", out _);
        var hasEnd = input.TryGetProperty("endLine", out _);
        var hasNewText = input.TryGetProperty("newText", out var newTextProp);

        if (!hasStart && !hasEnd && !hasNewText)
        {
            return false;
        }

        // 互斥：行号路径与内容寻址不许同时出现。
        var hasContentForm =
            input.TryGetProperty("old_string", out _) ||
            input.TryGetProperty("new_string", out _) ||
            input.TryGetProperty("replace_all", out _) ||
            input.TryGetProperty("edits", out _);
        if (hasContentForm)
        {
            error = "startLine/endLine/newText (line addressing) cannot be combined with " +
                    "old_string/new_string/edits (content addressing). Use one form per call.";
            return true;
        }

        if (!hasStart)
        {
            error = "endLine/newText require startLine. Give startLine (1-based, same numbering as Read).";
            return true;
        }

        // 判据 2：行号会因任何外部改动漂移，「不给 revision」是**必然**可能改错地方 ——
        // 比内容寻址更危险，所以这里是硬拒而不是警告。
        var expectedRevision = GetString(input, "expectedRevision");
        if (string.IsNullOrWhiteSpace(expectedRevision))
        {
            error = "startLine addressing requires expectedRevision. Line numbers drift on any external " +
                    "change, so a revision from a previous Read is mandatory. Read the file and retry with its revision.";
            return true;
        }

        var startLine = GetInt(input, "startLine", 0);
        // 只给 startLine ⇒ 单行替换。
        var endLine = hasEnd ? GetInt(input, "endLine", 0) : startLine;
        var newText = hasNewText && newTextProp.ValueKind == JsonValueKind.String
            ? newTextProp.GetString() ?? string.Empty
            : string.Empty;

        request = new Request(startLine, endLine, newText);
        return true;
    }

    /// <summary>
    /// 按行号替换。返回 false 表示 <paramref name="error"/> 有值、**一个字都没改**。
    ///
    /// 行号 1-based，与 `Read` 输出的行号完全一致（判据 5 / §4.2 第 5 条）。
    /// 两套行号必出事故，所以切行用的是同一份 <c>SplitLines</c>。
    /// </summary>
    public static bool TryApply(string original, Request request, out string result, out string? error)
    {
        result = original;
        error = null;

        var lines = LineEndingAware.SplitLines(original);

        // 判据 3：越界必须报错并回实际行数 —— 静默截断会把「改第 2-99 行」变成
        // 「改了 2-20 行」而调用方完全不知道。
        if (request.StartLine < 1)
        {
            error = $"startLine must be >= 1 (1-based, same numbering as Read), got {request.StartLine}.";
            return false;
        }

        if (request.EndLine < request.StartLine)
        {
            error = $"endLine ({request.EndLine}) must be >= startLine ({request.StartLine}).";
            return false;
        }

        if (request.EndLine > lines.Length)
        {
            error = $"endLine ({request.EndLine}) is past the end of the file, which has {lines.Length} line(s).";
            return false;
        }

        if (lines.Length == 0)
        {
            error = "The file has no lines to address.";
            return false;
        }

        var first = lines[request.StartLine - 1];
        var last = lines[request.EndLine - 1];

        var rawStart = first.Start;
        var rawEnd = last.TerminatorEnd;
        var spanLength = rawEnd - rawStart;

        // 该段的行尾风格 —— 只补这一段，不看全文件（混合行尾文件里不会把邻居的风格带过去）。
        var style = LineEndingAware.StyleOfSpan(original, rawStart, spanLength);
        var replacement = BuildReplacement(request.NewText, original, last.End, last.TerminatorEnd, style);

        var builder = new StringBuilder(original.Length - spanLength + replacement.Length);
        builder.Append(original, 0, rawStart);
        builder.Append(replacement);
        builder.Append(original, rawEnd, original.Length - rawEnd);

        result = builder.ToString();
        return true;
    }

    /// <summary>
    /// 算出真正要塞进那个区间的文本。
    ///
    /// 判据 4：`newText` 为空 = 删掉这几行**连同行尾**；删到文件末尾时不留空行。
    /// 所以「要不要补末尾行尾」看的是**被替换区间自己**有没有行尾：
    ///   · 区间结尾带行尾（后面还有行）⇒ 补一个，否则下一行会和它黏成一行；
    ///   · 区间结尾就是文件末尾（原文没有收尾换行）⇒ 不补，保持「文件末尾无换行」。
    /// </summary>
    private static string BuildReplacement(
        string newText,
        string original,
        int contentEnd,
        int terminatorEnd,
        LineEndingAware.Style style)
    {
        if (newText.Length == 0)
        {
            return string.Empty;
        }

        var styled = LineEndingAware.ApplyStyle(newText, style);

        // 区间自带行尾（terminatorEnd > contentEnd）⇒ 替换文本也必须有收尾，否则会跟下一行黏住。
        var spanHadTerminator = terminatorEnd > contentEnd;
        if (!spanHadTerminator)
        {
            return styled;
        }

        // newText 自己已经以换行结尾 ⇒ 那就是收尾，不再补第二个（避免凭空多一个空行）。
        if (styled.EndsWith("\r\n", System.StringComparison.Ordinal) ||
            styled.EndsWith('\n'))
        {
            return styled;
        }

        return styled + (style == LineEndingAware.Style.CrLf ? "\r\n" : "\n");
    }
}
