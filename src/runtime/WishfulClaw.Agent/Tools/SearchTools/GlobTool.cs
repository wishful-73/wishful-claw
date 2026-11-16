using System;

using System.Collections.Generic;

using System.IO;

using System.Text;

using System.Text.Json;

using System.Threading.Tasks;

using WishfulClaw.Core.Tools;



namespace WishfulClaw.Agent.Tools.SearchTools;



using static WishfulClaw.Agent.Tools.ToolHelpers;



/// <summary>

/// Find files matching a glob pattern.

/// Adapted from WishfulClaw AgentRuntimeNativeToolExecutor.ExecuteGlobAsync.

/// </summary>

public sealed class GlobTool : IToolExecutor

{

    private const int DefaultLimit = 100;

    private const int MaxResultBytes = 28 * 1024;



    public string Name => "Glob";



    public string Description => "Find files matching a glob pattern (e.g. **/*.cs, src/**/*.tsx). Searches recursively from the working folder or specified path.";



    public string[]? VisibleScopes => ToolVisibilityScopes.Everywhere;

    public bool IsCore => true;

    public JsonElement InputSchema { get; } = ParseSchema(

        """{"type":"object","properties":{"pattern":{"type":"string","description":"Glob pattern (e.g. **/*.cs, src/**/*.tsx)"},"path":{"type":"string","description":"Root directory to search from. Defaults to working folder."},"limit":{"type":"integer","description":"Maximum number of results. Default: 100","default":100},"exclude_dirs":{"type":"array","items":{"type":"string"},"description":"Directory names to exclude from the search (e.g. [\"release\", \"docs\"]). Common dependency/build dirs are always excluded."}},"required":["pattern"]}""");



    public Task<ToolResult> ExecuteAsync(JsonElement input, ToolExecutionContext context)

    {

        var pattern = GetString(input, "pattern");

        if (string.IsNullOrWhiteSpace(pattern))

        {

            return Task.FromResult(new ToolResult("Glob requires a pattern", true));

        }



        var root = ResolveSearchPath(input, context);

        if (!Directory.Exists(root))

        {

            if (File.Exists(root))

            {

                return Task.FromResult(new ToolResult(

                    $"Not a directory: {root} is a file. " +

                    "Glob matches files under a directory — pass the directory, or use Read / Grep for a single file.",

                    true));

            }



            return Task.FromResult(new ToolResult($"Path not found: {root}", true));

        }



        try

        {

            var results = new List<string>();

            var limit = GetInt(input, "limit", DefaultLimit);
            if (limit < 1)
            {
                // T-350：0 会让第一次循环就 break，然后回「No files found」—— 目录里明明有文件。
                return Task.FromResult(new ToolResult(
                    $"limit must be at least 1 (got {limit}). Omit it to use the default {DefaultLimit}.",
                    true));
            }

            var excludeDirs = SearchFilter.ParseExcludeDirs(input);

            var totalBytes = 0;
            var truncatedByLimit = false;
            var truncatedByChars = false;



            foreach (var file in EnumerateFiles(root, pattern, excludeDirs))

            {

                if (results.Count >= limit)

                {
                    truncatedByLimit = true;
                    break;

                }



                var relativePath = Path.GetRelativePath(root, file);

                var pathBytes = Encoding.UTF8.GetByteCount(relativePath);

                if (totalBytes + pathBytes > MaxResultBytes)

                {
                    // T-350：与 Grep 同病 —— 默默 break，模型以为就这么多文件。
                    truncatedByChars = true;
                    break;

                }



                results.Add(relativePath);

                totalBytes += pathBytes + 1;

            }



            if (results.Count == 0)

            {

                return Task.FromResult(new ToolResult("No files found matching the pattern."));

            }



            var builder = new StringBuilder();

            foreach (var path in results)

            {

                if (builder.Length > 0)

                {

                    builder.Append('\n');

                }

                builder.Append(path);

            }

            // T-350：截断了就说出来。
            if (truncatedByLimit)
            {
                builder.Append($"\n... (showing first {results.Count} files; there are more — " +
                    "narrow the pattern or pass a deeper path)");
            }
            else if (truncatedByChars)
            {
                builder.Append($"\n... (output truncated at {MaxResultBytes / 1024} KB; there are more files — " +
                    "narrow the pattern)");
            }



            return Task.FromResult(new ToolResult(builder.ToString()));

        }

        catch (Exception ex) when (ex is not OperationCanceledException)

        {

            return Task.FromResult(new ToolResult($"Failed to glob: {ex.Message}", true, ex.Message));

        }

    }



    /// <summary>

    /// Simple recursive glob matching. Supports ** and * wildcards.

    /// </summary>

    private static IEnumerable<string> EnumerateFiles(string root, string pattern, IReadOnlyList<string> excludeDirs)

    {

        // Normalize pattern

        var normalizedPattern = pattern.Replace('\\', '/');



        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))

        {

            // TL-1: skip default dependency/build dirs and caller excludes

            if (SearchFilter.IsExcluded(file, root, excludeDirs))

            {

                continue;

            }



            var relativePath = Path.GetRelativePath(root, file).Replace('\\', '/');

            if (MatchesGlob(relativePath, normalizedPattern))

            {

                yield return file;

            }

        }

    }



    private static bool MatchesGlob(string path, string pattern)

    {

        // Simple glob: ** matches any number of directories, * matches within a segment

        if (pattern.Contains("**"))

        {

            // Convert to regex-like matching

            var parts = pattern.Split("**");

            if (parts.Length == 2)

            {

                var prefix = parts[0].TrimStart('/');

                var suffix = parts[1].TrimStart('/');



                if (!string.IsNullOrEmpty(prefix) && !path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))

                {

                    return false;

                }



                if (!string.IsNullOrEmpty(suffix))

                {

                    if (suffix.Contains('/'))

                    {

                        // Suffix spans directories (e.g. "plans/*.json") - wildcard-match

                        // the full path tail.

                        if (!SimpleWildcardMatch(path, '*' + suffix))

                        {

                            return false;

                        }

                    }

                    else

                    {

                        // Suffix is a filename glob (e.g. "*.json") - match the last

                        // path segment with wildcard support. The old EndsWith literal

                        // comparison made "**/*.json" match nothing, ever.

                        if (!SimpleWildcardMatch(Path.GetFileName(path), suffix))

                        {

                            return false;

                        }

                    }

                }



                return true;

            }

        }



        // Simple * matching within filename

        if (pattern.Contains("*"))

        {

            return SimpleWildcardMatch(path, pattern);

        }



        return path.Equals(pattern, StringComparison.OrdinalIgnoreCase);

    }



    private static bool SimpleWildcardMatch(string text, string pattern)

    {

        var ti = 0;

        var pi = 0;

        var starTi = -1;

        var starPi = 0;



        while (ti < text.Length)

        {

            if (pi < pattern.Length && (pattern[pi] == '?' || char.ToLowerInvariant(pattern[pi]) == char.ToLowerInvariant(text[ti])))

            {

                ti++;

                pi++;

            }

            else if (pi < pattern.Length && pattern[pi] == '*')

            {

                starPi = pi;

                starTi = ti;

                pi++;

            }

            else if (starTi != -1)

            {

                pi = starPi + 1;

                starTi++;

                ti = starTi;

            }

            else

            {

                return false;

            }

        }



        while (pi < pattern.Length && pattern[pi] == '*')

        {

            pi++;

        }



        return pi == pattern.Length;

    }

}

