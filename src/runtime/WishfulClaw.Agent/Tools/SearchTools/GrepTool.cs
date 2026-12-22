using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent.Tools.SearchTools;

using static WishfulClaw.Agent.Tools.ToolHelpers;

/// <summary>
/// Search file contents with regex patterns.
/// Adapted from WishfulClaw AgentRuntimeNativeToolExecutor.GrepAsync.
/// </summary>
public sealed class GrepTool : IToolExecutor
{
    // T-352：按**字节**计，且要低于 ToolCallProcessor 的总闸（32KB），否则 Grep 认为「没到上限」、
    // 上层却从中间砍一刀 —— 模型以为看到的是一份完整结果。留 4KB 给尾部提示。
    private const int MaxResultBytes = 28 * 1024;
    private const int MaxMatches = 500;
    private const int DefaultContextLines = 0;

    public string Name => "Grep";

    public string Description => "Search file contents using a regular expression pattern. Supports context lines, file pattern filtering, and case-insensitive search. The path may be a single file, in which case file_pattern is ignored.";

    public string[]? VisibleScopes => ToolVisibilityScopes.Everywhere;
    public bool IsCore => true;
    public JsonElement InputSchema { get; } = ParseSchema(
        """{"type":"object","properties":{"pattern":{"type":"string","description":"Regular expression pattern to search for"},"path":{"type":"string","description":"Root directory, or a single file, to search from. Defaults to working folder. When a single file is given, file_pattern is ignored."},"file_pattern":{"type":"string","description":"File name pattern to filter (e.g. *.cs). Default: *","default":"*"},"case_insensitive":{"type":"boolean","description":"Case-insensitive search. Default: false","default":false},"context_lines":{"type":"integer","description":"Number of context lines before and after match. Default: 0","default":0},"limit":{"type":"integer","description":"Maximum number of matches. Default: 500","default":500},"exclude_dirs":{"type":"array","items":{"type":"string"},"description":"Directory names to exclude from the search (e.g. [\"release\", \"docs\"]). Common dependency/build dirs are always excluded."}},"required":["pattern"]}""");

    public async Task<ToolResult> ExecuteAsync(JsonElement input, ToolExecutionContext context)
    {
        var pattern = GetString(input, "pattern");
        if (string.IsNullOrWhiteSpace(pattern))
        {
            return new ToolResult("Grep requires a pattern", true);
        }

        var root = ResolveSearchPath(input, context);
        var isSingleFile = File.Exists(root) && !Directory.Exists(root);
        if (!isSingleFile && !Directory.Exists(root))
        {
            return new ToolResult($"Path not found: {root}", true);
        }

        if (isSingleFile && IsBinaryExtension(root))
        {
            return new ToolResult($"Cannot grep a binary file: {root}", true);
        }

        var caseInsensitive = GetBool(input, "case_insensitive", false);
        var filePattern = GetString(input, "file_pattern") ?? "*";
        var contextLines = GetInt(input, "context_lines", DefaultContextLines);
        if (contextLines < 0)
        {
            // T-350：负数会让 contextStart > contextEnd，匹配行本身变成空串 ——
            // results 里有条目、内容是空行，看起来像「搜到了但什么都没显示」。
            return new ToolResult(
                $"context_lines cannot be negative (got {contextLines}). Use 0 for no context, or a positive number of lines.",
                true);
        }

        var requestedLimit = GetInt(input, "limit", MaxMatches);
        if (requestedLimit < 1)
        {
            // T-350：0 会让「results.Count(0) >= 0」在第一次循环就 break，
            // 然后回「No matches found.」—— 文件里明明有匹配。报错，不静默夹取。
            return new ToolResult(
                $"limit must be at least 1 (got {requestedLimit}). Omit it to use the default {MaxMatches}.",
                true);
        }
        var maxResults = Math.Min(requestedLimit, MaxMatches);
        var excludeDirs = SearchFilter.ParseExcludeDirs(input);

        var regexOptions = RegexOptions.Compiled | RegexOptions.Multiline;
        if (caseInsensitive)
        {
            regexOptions |= RegexOptions.IgnoreCase;
        }

        Regex regex;
        try
        {
            regex = new Regex(pattern, regexOptions, TimeSpan.FromSeconds(10));
        }
        catch (ArgumentException ex)
        {
            return new ToolResult($"Invalid regex pattern: {ex.Message}", true);
        }

        try
        {
            var results = new List<GrepMatch>();
            var totalBytes = 0;
            var truncatedByBytes = false;
            var stats = new FileEnumerationStats();

            // 单文件模式：展示基准取父目录（Path.GetRelativePath(root, root) 会得到 "."）
            var searchBase = isSingleFile ? Path.GetDirectoryName(root) ?? root : root;

            foreach (var file in isSingleFile ? [root] : EnumerateSearchableFiles(root, filePattern, excludeDirs, stats))
            {
                if (results.Count >= maxResults || truncatedByBytes)
                {
                    break;
                }

                string[] lines;
                try
                {
                    var content = await File.ReadAllTextAsync(file, context.CancellationToken);
                    lines = content.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
                }
                catch (OperationCanceledException)
                {
                    throw;
                }
                catch
                {
                    // T-643：目标文件正被别的进程写着（子 agent 的 Edit 就是「读全文 → 替换 → 写回」），
                    // File.ReadAllTextAsync 撞上共享冲突会抛 IOException。旧代码空 catch 吞掉，
                    // 这个文件的匹配凭空消失，输出仍是干净的 "No matches found."。
                    stats.ReadFailed++;
                    if (stats.Unreadable.Count < 5)
                    {
                        stats.Unreadable.Add(Path.GetRelativePath(searchBase, file).Replace('\\', '/'));
                    }

                    continue;
                }

                var relativePath = Path.GetRelativePath(searchBase, file).Replace('\\', '/');

                for (var i = 0; i < lines.Length; i++)
                {
                    if (results.Count >= maxResults)
                    {
                        break;
                    }

                    var match = regex.Match(lines[i]);
                    if (!match.Success)
                    {
                        continue;
                    }

                    var contextStart = Math.Max(0, i - contextLines);
                    var contextEnd = Math.Min(lines.Length - 1, i + contextLines);
                    var contextBuilder = new StringBuilder();

                    for (var j = contextStart; j <= contextEnd; j++)
                    {
                        if (contextBuilder.Length > 0)
                        {
                            contextBuilder.Append('\n');
                        }
                        contextBuilder.Append($"{relativePath}:{j + 1}: {lines[j]}");
                    }

                    var contextStr = contextBuilder.ToString();
                    var contextBytes = Encoding.UTF8.GetByteCount(contextStr);
                    if (totalBytes + contextBytes > MaxResultBytes)
                    {
                        // T-350：只 break 内层会继续枚举剩下的文件（白白扫盘），而且一句提示都不给。
                        // 置标志让外层也停，尾部说清楚是被字节上限截的。
                        truncatedByBytes = true;
                        break;
                    }

                    results.Add(new GrepMatch(relativePath, i + 1, lines[i], contextStr));
                    totalBytes += contextBytes + 1;
                }
            }

            if (results.Count == 0)
            {
                var gaps = DescribeGaps(stats);
                if (ShouldReportPatternRejected(stats.Candidates, stats.PatternRejected))
                {
                    var rejected =
                        $"No matches found. file_pattern \"{filePattern}\" matched none of the {stats.Candidates} candidate file(s) under {root}. " +
                        "Globs support \"*\" and \"?\" — check the extension you meant, e.g. \"*.ts\" or \"*.tsx\".";
                    return new ToolResult(gaps.Length == 0
                        ? rejected
                        : $"{rejected} Also: {gaps} — this empty result is not conclusive.");
                }

                if (gaps.Length > 0)
                {
                    // T-643：有可读文件没命中，但有文件没读到 —— 不许裸报 "No matches found."。
                    return new ToolResult(
                        $"No readable file matched — {gaps}. This empty result is not conclusive; retry after the writer finishes.");
                }

                return new ToolResult("No matches found.");
            }

            var builder = new StringBuilder();
            foreach (var match in results)
            {
                if (builder.Length > 0)
                {
                    builder.Append('\n');
                }

                if (contextLines > 0)
                {
                    builder.Append(match.Context);
                }
                else
                {
                    builder.Append($"{match.File}:{match.Line}: {match.Content}");
                }
            }

            if (results.Count >= maxResults)
            {
                builder.Append($"\n... (showing first {results.Count} matches)");
            }
            else if (truncatedByBytes)
            {
                builder.Append(
                    $"\n... (output truncated at {MaxResultBytes / 1024} KB; there are more matches — " +
                    "narrow path or file_pattern, or add a more specific pattern)");
            }

            var gapSummary = DescribeGaps(stats);
            if (gapSummary.Length > 0)
            {
                builder.Append($"\n... ({gapSummary})");
            }

            return new ToolResult(builder.ToString());
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            return new ToolResult($"Failed to grep: {ex.Message}", true, ex.Message);
        }
    }

    private static IEnumerable<string> EnumerateSearchableFiles(string root, string filePattern, IReadOnlyList<string> excludeDirs, FileEnumerationStats? stats = null)
    {
        var matchesFileName = CreateFileNameMatcher(filePattern);

        foreach (var file in EnumerateFilesRecursive(root, stats))
        {
            // TL-1: skip default dependency/build dirs and caller excludes
            if (SearchFilter.IsExcluded(file, root, excludeDirs))
            {
                continue;
            }

            if (stats is not null)
            {
                stats.Candidates++;
            }

            var fileName = Path.GetFileName(file);
            if (!matchesFileName(fileName))
            {
                if (stats is not null)
                {
                    stats.PatternRejected++;
                }

                continue;
            }

            // Skip binary-looking files
            if (IsBinaryExtension(file))
            {
                continue;
            }

            yield return file;
        }
    }

    /// <summary>Test seam: matches a single file name against a file_pattern glob.</summary>
    internal static bool MatchesFileName(string fileName, string pattern)
    {
        return CreateFileNameMatcher(pattern)(fileName);
    }

    /// <summary>
    /// Builds a file-name matcher for a glob-ish pattern. Supports "*" (any run of
    /// characters) and "?" (single character); the legacy "*." + literal extension
    /// form keeps a fast suffix-compare path. Any other wildcard form is translated
    /// into an anchored regex. Previously only "*.ext" was understood, so patterns
    /// such as "*.ts*" silently matched nothing.
    /// </summary>
    internal static Func<string, bool> CreateFileNameMatcher(string pattern)
    {
        if (string.IsNullOrEmpty(pattern) || pattern == "*")
        {
            return static _ => true;
        }

        if (pattern.IndexOfAny(WildcardChars) < 0)
        {
            return name => name.Equals(pattern, StringComparison.OrdinalIgnoreCase);
        }

        if (pattern.Length > 2 && pattern[0] == '*' && pattern[1] == '.' && pattern.IndexOfAny(WildcardChars, 2) < 0)
        {
            var suffix = pattern[1..]; // ".cs"
            return name => name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase);
        }

        var regex = new Regex(GlobToRegex(pattern), RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        return name => regex.IsMatch(name);
    }

    private static string GlobToRegex(string pattern)
    {
        var builder = new StringBuilder("^");
        foreach (var ch in pattern)
        {
            switch (ch)
            {
                case '*':
                    builder.Append(".*");
                    break;
                case '?':
                    builder.Append('.');
                    break;
                default:
                    builder.Append(Regex.Escape(ch.ToString()));
                    break;
            }
        }

        builder.Append('$');
        return builder.ToString();
    }

    /// <summary>
    /// True when file_pattern rejected every candidate file: no content match is
    /// possible, so the empty result is worth explaining instead of a bare
    /// "No matches found.".
    /// </summary>
    internal static bool ShouldReportPatternRejected(int candidates, int rejected)
    {
        return candidates > 0 && rejected == candidates;
    }

    /// <summary>
    /// T-643：递归枚举，把「读不了」的目录记进 stats 而不是让整个枚举中断。
    /// `SearchOption.AllDirectories` 遇到无权限目录会抛 UnauthorizedAccessException，
    /// 外层 catch 会把整次搜索变红；而遍历中途丢掉的文件同样回不来，且没人知道。
    /// </summary>
    private static IEnumerable<string> EnumerateFilesRecursive(string dir, FileEnumerationStats? stats)
    {
        List<string>? files = null;
        List<string>? subdirs = null;
        try
        {
            files = new List<string>(Directory.EnumerateFiles(dir, "*", SearchOption.TopDirectoryOnly));
            subdirs = new List<string>(Directory.EnumerateDirectories(dir, "*", SearchOption.TopDirectoryOnly));
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or DirectoryNotFoundException or IOException)
        {
            if (stats is not null)
            {
                stats.SkippedDirs++;
            }
        }

        if (files is null || subdirs is null)
        {
            yield break;
        }

        foreach (var file in files)
        {
            yield return file;
        }

        foreach (var subdir in subdirs)
        {
            foreach (var nested in EnumerateFilesRecursive(subdir, stats))
            {
                yield return nested;
            }
        }
    }

    /// <summary>
    /// T-643：空结果必须自带解释（原则同 T-350）。读失败 / 目录枚举失败都要明写，
    /// 不许让模型把「没读到」当成「不存在」。
    /// </summary>
    private static string DescribeGaps(FileEnumerationStats stats)
    {
        var parts = new List<string>();
        if (stats.ReadFailed > 0)
        {
            var names = stats.Unreadable.Count > 0 ? $": {string.Join(", ", stats.Unreadable)}" : string.Empty;
            parts.Add($"{stats.ReadFailed} file(s) could not be read — busy or locked, skipped{names}");
        }

        if (stats.SkippedDirs > 0)
        {
            parts.Add(
                $"{stats.SkippedDirs} director{(stats.SkippedDirs == 1 ? "y" : "ies")} could not be enumerated — permission denied, skipped");
        }

        return string.Join("; ", parts);
    }

    private static readonly char[] WildcardChars = { '*', '?' };

    private static readonly string[] BinaryExtensions =
    [
        ".exe", ".dll", ".pdb", ".so", ".dylib", ".bin",
        ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico",
        ".zip", ".gz", ".tar", ".7z", ".rar", ".pdf"
    ];

    private static bool IsBinaryExtension(string file)
    {
        return BinaryExtensions.Contains(Path.GetExtension(file).ToLowerInvariant());
    }

    private sealed class FileEnumerationStats
    {
        /// <summary>Files that survived directory filtering and were tested against file_pattern.</summary>
        public int Candidates { get; set; }

        /// <summary>Files rejected by file_pattern.</summary>
        public int PatternRejected { get; set; }

        /// <summary>T-643: files that matched the pattern but could not be read (busy or locked).</summary>
        public int ReadFailed { get; set; }

        /// <summary>T-643: directories skipped because they could not be enumerated.</summary>
        public int SkippedDirs { get; set; }

        /// <summary>T-643: first few unreadable file names, for the explanation line.</summary>
        public List<string> Unreadable { get; } = new();
    }

    private sealed record GrepMatch(string File, int Line, string Content, string Context);
}
