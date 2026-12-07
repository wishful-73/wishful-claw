using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Text;
using System.Text.Json;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Tools.ShellTools;

/// <summary>
/// T-565：用 shell **读文件 / 搜文件**之前的一道闸。
///
/// <para>
/// 为什么需要一道闸：规则一直在 prompt 里（`PromptBuilder.cs` 的「Reading is done with the
/// file tools, not with Bash」），但 shell 那条路永远可用、永远不报错，于是最省事的路总是赢。
/// 它的错误又不表现为「你错了」，而表现为「输出有点丑」—— 没有行号、带 ANSI 转义、
/// 分页要自己数行，于是模型换一种写法再读一遍，几十轮就耗在这上面。
/// </para>
///
/// <para>
/// 判据形状（需求 §三 方案 A）：**按命令分段，只看每段的首词**。
/// 首词是读文件 / 搜文件的命令 → 同一回合内对**同一目标**第一次放行（记一条 INFO），
/// 第二次起拒绝，并给出可直接粘的文件工具调用。
/// 这样正常开发命令（`npm run …`、`dotnet …`、`git log | Select-String …`）零误伤：
/// 它们的首词不是读文件命令，管道后面的过滤只是在处理命令输出。
/// </para>
///
/// <para>
/// 为什么是硬拒而不是「再提醒一次」：需求 §二 第三层缺口就是「没有重试刹车」。
/// 唯一的放宽条件写在拒绝文案里 —— 换首词（用真正的命令去产生内容）即可。
/// </para>
///
/// <para>
/// 不做的事：不改 <see cref="ShellSelfGuard"/>（那是自杀保护，判据完全不同）；
/// 不给 shell 输出补行号 / 剥 ANSI（需求 §三 方案 C 明确不做 —— 那会让错误的路变舒服）。
/// </para>
/// </summary>
public static class ShellFileReadGuard
{
    /// <summary>读文件内容的命令首词（含 PowerShell 别名与 cmd 内置）。</summary>
    private static readonly string[] ReadVerbs =
    {
        "get-content", "gc", "cat", "type", "more", "head", "tail"
    };

    /// <summary>在文件里搜内容的命令首词。</summary>
    private static readonly string[] SearchVerbs =
    {
        "select-string", "sls", "findstr", "rg", "grep", "ag", "ack"
    };

    /// <summary>列目录命令：只有带 -Recurse / -Include 时才当成「找文件」。</summary>
    private static readonly string[] ListVerbs = { "get-childitem", "gci", "dir", "ls" };

    /// <summary>
    /// 本回合命中计数。key = runKey|kind|target。
    ///
    /// 用 `RunId` 作前缀而不是进程级累加：一个 run 就是一次用户消息，跨 run 不清零会
    /// 把下一轮的正常排障也当成「第二次」。上限只是防泄漏，命中它说明有东西在刷。
    /// </summary>
    private static readonly ConcurrentDictionary<string, int> Hits =
        new(StringComparer.OrdinalIgnoreCase);

    private const int MaxTrackedKeys = 512;

    /// <summary>
    /// 工具调用层入口：非 shell 工具、远端命令、拿不到 command、首词不是读文件 —— 一律放行。
    /// 返回非 null 即拒绝文案。
    /// </summary>
    public static string? RejectionForToolCall(
        string? toolName, JsonElement input, bool remote, string? runKey = null)
    {
        if (remote || !ShellSelfGuard.IsShellTool(toolName))
        {
            return null;
        }

        var command = ToolHelpers.GetString(input, "command");
        if (string.IsNullOrWhiteSpace(command))
        {
            return null;
        }

        var hit = Classify(command);
        if (hit is null)
        {
            return null;
        }

        var key = (string.IsNullOrEmpty(runKey) ? "-" : runKey) + "|" + hit.Kind + "|" + hit.Target;
        var count = Hits.AddOrUpdate(key, 1, static (_, seen) => seen + 1);
        if (Hits.Count > MaxTrackedKeys)
        {
            Hits.Clear();
            Hits[key] = count;
        }

        if (count <= 1)
        {
            // 第一次只记账：拦下来会让「偶尔查一眼」也变成一轮浪费。
            WorkerLog.Info(
                "[file-read-guard] 首次放行（" + hit.Kind + " " + hit.Target + "）：" +
                ShellSelfGuard.ForAudit(command, 200));
            return null;
        }

        WorkerLog.Warn(
            "[file-read-guard] 第 " + count + " 次同目标，拒绝（" + hit.Kind + " " + hit.Target + "）：" +
            ShellSelfGuard.ForAudit(command, 200));
        return BuildRefusal(hit, count, command);
    }

    /// <summary>测试用：清空计数（真实运行不需要）。</summary>
    public static void ResetForTests() => Hits.Clear();

    // ───────────────────────── 判定 ─────────────────────────

    private sealed record SegmentHit(string Kind, string Verb, string Target);

    private static SegmentHit? Classify(string command)
    {
        foreach (var (segment, fromPipe) in SplitSegments(command))
        {
            // 管道后面的段处理的是**上游命令的输出**，不是文件 —— 那正是需求 §五
            // 说不禁止的用法（`git log --oneline | Select-String fix`）。
            if (fromPipe)
            {
                continue;
            }

            var tokens = Tokenize(segment);
            if (tokens.Count == 0)
            {
                continue;
            }

            var verbIndex = FirstCommandToken(tokens);
            if (verbIndex < 0)
            {
                continue;
            }

            var verb = NormalizeVerb(tokens[verbIndex]);
            var target = TargetOf(tokens, verbIndex);

            if (Array.IndexOf(ReadVerbs, verb) >= 0)
            {
                return new SegmentHit("read", verb, target);
            }

            if (Array.IndexOf(SearchVerbs, verb) >= 0)
            {
                return new SegmentHit("search", verb, target);
            }

            if (Array.IndexOf(ListVerbs, verb) >= 0 && WantsRecursive(tokens))
            {
                return new SegmentHit("list", verb, target);
            }
        }

        return null;
    }

    /// <summary>跳过 `&` / `call` / `sudo` 这类前缀，返回真正命令词的下标。</summary>
    private static int FirstCommandToken(IReadOnlyList<string> tokens)
    {
        for (var i = 0; i < tokens.Count; i++)
        {
            var lowered = tokens[i].ToLowerInvariant();
            if (lowered is "&" or "call" or "sudo" or "env" or "cmd" or "powershell" or "pwsh")
            {
                // cmd /c type x —— 跳过解释器本身，继续往后找
                continue;
            }

            return i;
        }

        return -1;
    }

    private static bool WantsRecursive(IReadOnlyList<string> tokens)
    {
        foreach (var token in tokens)
        {
            var lowered = token.ToLowerInvariant();
            if (lowered is "-recurse" or "-r" or "-include" or "-filter")
            {
                return true;
            }

            // 通配路径（`*.ts`）也是在找文件，不是列当前目录
            if (token.Contains('*', StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>目标 = 首词之后第一个不像开关的 token；找不到就记整段（仍能计数）。</summary>
    private static string TargetOf(IReadOnlyList<string> tokens, int verbIndex)
    {
        for (var i = verbIndex + 1; i < tokens.Count; i++)
        {
            var token = tokens[i];
            if (token.Length == 0 || token[0] == '-')
            {
                continue;
            }

            return token.Replace('\\', '/');
        }

        return "(未指定)";
    }

    private static string NormalizeVerb(string token)
    {
        var name = token;
        var slash = name.LastIndexOfAny(new[] { '\\', '/' });
        if (slash >= 0)
        {
            name = name[(slash + 1)..];
        }

        if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            name = name[..^4];
        }

        return name.ToLowerInvariant();
    }

    /// <summary>
    /// 按 `|`、`||`、`;`、`&amp;&amp;`、换行切段，引号里的不算分隔符。
    ///
    /// 第二个返回值表示「这一段是管道下游」：`|` 后是处理上游输出，不归这道闸管；
    /// `||` / `;` / `&amp;&amp;` / 换行后是一条**新命令**，仍要判。
    /// 这个区别就是 `Get-Content x | Select-Object -First 10`（拦，因为上游在读文件）
    /// 与 `git log | Select-String fix`（放，因为上游是 git）的判据。
    /// </summary>
    private static List<(string Text, bool FromPipe)> SplitSegments(string command)
    {
        var result = new List<(string Text, bool FromPipe)>();
        var current = new StringBuilder();
        var inQuote = false;
        var quote = '"';
        var nextIsPipe = false;

        for (var i = 0; i < command.Length; i++)
        {
            var c = command[i];

            if (inQuote)
            {
                if (c == quote)
                {
                    inQuote = false;
                }

                current.Append(c);
                continue;
            }

            if (c is '"' or '\'')
            {
                inQuote = true;
                quote = c;
                current.Append(c);
                continue;
            }

            if (c is '|' or '&' or ';' or '\n' or '\r')
            {
                var doubled = i + 1 < command.Length && command[i + 1] == c;
                if (doubled)
                {
                    i++;
                }

                result.Add((current.ToString(), nextIsPipe));
                current.Clear();
                // 只有单个 `|` 是管道；`||` / `&&` 是「或 / 且」连接的新命令
                nextIsPipe = c == '|' && !doubled;
                continue;
            }

            current.Append(c);
        }

        result.Add((current.ToString(), nextIsPipe));
        return result;
    }

    private static List<string> Tokenize(string segment)
    {
        var tokens = new List<string>();
        var current = new StringBuilder();
        var inQuote = false;
        var quote = '"';

        foreach (var c in segment)
        {
            if (inQuote)
            {
                if (c == quote)
                {
                    inQuote = false;
                }
                else
                {
                    current.Append(c);
                }

                continue;
            }

            if (c is '"' or '\'')
            {
                inQuote = true;
                quote = c;
                continue;
            }

            if (char.IsWhiteSpace(c))
            {
                if (current.Length > 0)
                {
                    tokens.Add(current.ToString());
                    current.Clear();
                }

                continue;
            }

            current.Append(c);
        }

        if (current.Length > 0)
        {
            tokens.Add(current.ToString());
        }

        return tokens;
    }

    // ───────────────────────── 文案 ─────────────────────────

    private static string BuildRefusal(SegmentHit hit, int count, string command)
    {
        var target = hit.Target;
        var readCall = "Read(file_path=\"" + target + "\")";
        var grepCall = "Grep(pattern=\"<你要搜的正则>\", path=\"" + target + "\")";
        var globCall = "Glob(pattern=\"**/*.<扩展名>\")";

        return
            "这条命令被拒绝：本回合第 " + count.ToString(System.Globalization.CultureInfo.InvariantCulture) +
            " 次用 shell " + (hit.Kind == "search" ? "搜文件" : "读文件") +
            "（`" + hit.Verb + "` → " + target + "）。\n" +
            "shell 读文件会稳定丢三样东西：行号、UTF-8 原文（带 ANSI 转义）、稳定分页；" +
            "输出一旦不好读，往往就是「再换一条命令读一遍」，最后绕成死循环。\n" +
            "请直接改用文件工具，一次调用就拿到行号与分页：\n" +
            "  · 看文件：" + readCall + "\n" +
            "  · 搜内容：" + grepCall + "\n" +
            "  · 找文件：" + globCall + "\n" +
            "确实需要执行 shell（构建 / 测试 / git / 脚本 / 处理命令输出的管道）时，" +
            "让命令首词不是读文件的命令即可 —— 例如 `git log --oneline | Select-String fix` 是放行的。\n" +
            "命令原文：" + ShellSelfGuard.ForAudit(command, 300);
    }
}
