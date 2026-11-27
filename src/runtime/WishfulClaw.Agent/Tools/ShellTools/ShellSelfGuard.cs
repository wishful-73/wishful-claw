using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Tools.ShellTools;

/// <summary>
/// T-397 刀 A：命令交给 shell 之前过的一道 gate —— agent 可以查看进程表，但不能把自己的壳杀掉。
///
/// <para>
/// 为什么是机器判据而不是再加一条禁令：禁令已经有一条（AGENTS.md:249），第三次照样犯。
/// 每一轮都是从上下文里重新读出那条禁令，然后在某一条具体命令里把它漏掉。
/// 所以判据必须落在「这条命令根本执行不了」上。
/// </para>
///
/// <para>
/// 判据的形状（需求 §四）：**只读一律放行，带终止语义且目标命中禁杀集的，一律拒绝。**
/// 禁杀集是运行时算的（当前 pid、当前 exe、以及 exe 目录向上若干层里的
/// <c>wishful-claw*.exe</c>）—— 不硬编码名字，因为 dev 壳与正式包同名不同路径，
/// 这正是 <c>scripts/check-exe-lock.mjs</c> 已经踩过的坑。
/// </para>
///
/// <para>
/// 不拦的东西（需求 §六）：不做进程自我保护（用户态拦不住同权限 TerminateProcess，
/// 只会给自己假的安全感），也不把这个 gate 做成插件（核心工具走内置）。
/// </para>
/// </summary>
public static partial class ShellSelfGuard
{
    /// <summary>会执行命令字符串的工具。非这几个工具上的 `command` 字段不归这道 gate 管。</summary>
    private static readonly string[] ShellToolNames = { "Bash", "Shell", "ShellExec", "PowerShell", "Terminal" };

    private static readonly Lazy<SelfFacts> Current = new(BuildCurrentFacts, isThreadSafe: true);

    public static SelfFacts CurrentFacts => Current.Value;

    /// <summary>
    /// 工具调用层入口：非 shell 工具、跑在远端、拿不到 command —— 一律放行。
    /// <paramref name="facts"/> 只为测试可复现（真实路径每次不同）。
    /// </summary>
    public static string? RejectionForToolCall(
        string? toolName, JsonElement input, bool remote, SelfFacts? facts = null)
    {
        if (remote || !IsShellTool(toolName))
        {
            return null;
        }

        var command = ToolHelpers.GetString(input, "command");
        if (string.IsNullOrWhiteSpace(command))
        {
            return null;
        }

        // T-397 刀 B：命令原文留痕（INFO）。正式包默认级别是 warn 落不了这一条，
        // 所以命中自身的那条另在 Rejection 里用 warn 再记一次 —— 出事时必然看得见。
        WorkerLog.Info(
            "[tool-audit] " + toolName + " cwd=" + (ToolHelpers.GetString(input, "cwd") ?? "-") +
            " cmd=" + ForAudit(command));

        return Rejection(command, facts ?? CurrentFacts);
    }

    public static bool IsShellTool(string? toolName)
    {
        if (string.IsNullOrEmpty(toolName))
        {
            return false;
        }

        foreach (var candidate in ShellToolNames)
        {
            if (string.Equals(candidate, toolName, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>返回拒绝文案；放行返回 null。</summary>
    public static string? Rejection(string? command) => Rejection(command, CurrentFacts);

    /// <summary>同上，禁杀集由调用方给（测试用，也让真实入参可复现）。</summary>
    public static string? Rejection(string? command, SelfFacts facts)
    {
        ArgumentNullException.ThrowIfNull(facts);

        if (string.IsNullOrWhiteSpace(command) || !MentionsTerminator(command))
        {
            return null;
        }

        var hit = FindSelfTarget(command, facts);
        if (hit is null)
        {
            // 带终止语义但目标不是自己（也可能是条读进程表的命令）：放行，记一条，事后能查。
            WorkerLog.Info($"[shell-guard] 放行（含终止语义，未命中自身）：{Truncate(command, 400)}");
            return null;
        }

        WorkerLog.Warn($"[shell-guard] 拒绝：命中 {hit}；命令：{Truncate(command, 400)}");
        return BuildRefusal(hit, command, facts);
    }

    /// <summary>审计用：把一条命令原文压成一行，长度够看又不至于把日志撑爆。</summary>
    public static string ForAudit(string? command, int maxChars = 2000) => Truncate(command, maxChars);

    private static bool MentionsTerminator(string command)
    {
        return Contains(command, "Stop-Process") ||
            Contains(command, "taskkill") ||
            Contains(command, "pkill") ||
            Contains(command, "killall") ||
            Contains(command, "TerminateProcess") ||
            KillWord().IsMatch(command);
    }

    private static string? FindSelfTarget(string command, SelfFacts facts)
    {
        // ① Stop-Process：-Id（可逗号列举）、-Name、以及管道喂入
        if (Contains(command, "Stop-Process"))
        {
            foreach (Match match in StopProcessId().Matches(command))
            {
                foreach (var token in match.Groups[1].Value.Split(
                    new[] { ',', ' ', '\'', '"' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    if (int.TryParse(token, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pid) &&
                        facts.Pids.Contains(pid))
                    {
                        return $"pid {pid}（Stop-Process -Id）";
                    }
                }
            }

            // Stop-Process -Id $PID —— 数字找不到，但 $PID 在这个上下文里就是我
            if (Contains(command, "$pid"))
            {
                return $"$PID（= {facts.Pid}，Stop-Process）";
            }

            foreach (Match match in StopProcessName().Matches(command))
            {
                var matched = MatchSelfName(match.Groups[1].Value, facts);
                if (matched is not null)
                {
                    return $"{matched}.exe（Stop-Process -Name {match.Groups[1].Value}）";
                }
            }

            foreach (Match match in GetProcessPipe().Matches(command))
            {
                var target = match.Groups[1].Value;
                if (target.Length == 0)
                {
                    // Get-Process 无过滤 | Stop-Process = 杀全部，必然包括我自己
                    return "全部进程（Get-Process 无过滤 + Stop-Process）";
                }

                var matched = MatchSelfName(target, facts);
                if (matched is not null)
                {
                    return $"{matched}.exe（{target} | Stop-Process）";
                }
            }

            // 兜底：命令里出现自身进程名（含 .exe / 带路径的写法），且整条命令带终止语义
            foreach (var name in facts.Names)
            {
                if (CommandMentionsName(command, name))
                {
                    return $"{name}.exe（命令里出现自身进程名）";
                }
            }
        }

        // ② taskkill：/PID 与 /IM（/IM 支持尾随通配）
        if (Contains(command, "taskkill"))
        {
            foreach (Match match in TaskKillPid().Matches(command))
            {
                if (int.TryParse(match.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pid) &&
                    facts.Pids.Contains(pid))
                {
                    return $"pid {pid}（taskkill /PID）";
                }
            }

            foreach (Match match in TaskKillImage().Matches(command))
            {
                var matched = MatchSelfName(match.Groups[1].Value, facts);
                if (matched is not null)
                {
                    return $"{matched}.exe（taskkill /IM {match.Groups[1].Value}）";
                }
            }

            foreach (var name in facts.Names)
            {
                if (CommandMentionsName(command, name))
                {
                    return $"{name}.exe（命令里出现自身进程名）";
                }
            }
        }

        // ③ kill / pkill / killall（POSIX 侧；Windows 上 git-bash 也会用）
        foreach (Match match in KillPid().Matches(command))
        {
            if (int.TryParse(match.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pid) &&
                facts.Pids.Contains(pid))
            {
                return $"pid {pid}（kill）";
            }
        }

        foreach (Match match in PkillName().Matches(command))
        {
            var matched = MatchSelfName(match.Groups[1].Value, facts);
            if (matched is not null)
            {
                return $"{matched}.exe（{match.Groups[1].Value}）";
            }
        }

        return null;
    }

    /// <summary>命令里写的进程名 → 命中的自身进程名；不命中返回 null。支持尾随 <c>*</c> 通配。</summary>
    private static string? MatchSelfName(string raw, SelfFacts facts)
    {
        var name = raw.Trim().Trim('\'', '"');
        if (name.Length == 0)
        {
            return null;
        }

        var wildcard = name.EndsWith('*');
        name = name.TrimEnd('*');
        if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            name = name[..^4];
        }

        if (name.Length == 0)
        {
            return null;
        }

        foreach (var candidate in facts.Names)
        {
            var hit = wildcard
                ? candidate.StartsWith(name, StringComparison.OrdinalIgnoreCase)
                : string.Equals(candidate, name, StringComparison.OrdinalIgnoreCase);
            if (hit)
            {
                return candidate;
            }
        }

        return null;
    }

    private static bool CommandMentionsName(string command, string name)
    {
        var index = command.IndexOf(name, StringComparison.OrdinalIgnoreCase);
        while (index >= 0)
        {
            var before = index == 0 ? ' ' : command[index - 1];
            var afterIndex = index + name.Length;
            var after = afterIndex >= command.Length ? ' ' : command[afterIndex];
            if (!IsNameChar(before) && !IsNameChar(after))
            {
                return true;
            }

            index = command.IndexOf(name, index + 1, StringComparison.OrdinalIgnoreCase);
        }

        return false;
    }

    // 名字里的连字符要算「还在名字里」，点号不算 —— 这样 `wishful-claw.exe` 里的
    // wishful-claw 算一次命中，而 `wishful-claw-worker` 不会被误当成 `wishful-claw`。
    private static bool IsNameChar(char value) => char.IsLetterOrDigit(value) || value == '_' || value == '-';

    private static string BuildRefusal(string hit, string command, SelfFacts facts)
    {
        return
            "命令被拒绝执行：它指向当前正在运行的 Wishful Claw 进程（" + hit + "）。\n" +
            "当前进程：pid " + facts.Pid.ToString(CultureInfo.InvariantCulture) + " / " + facts.ExePath + "\n" +
            "杀它等于把正在对话的这一轮一起终止（2026-11-18 22:02 的那次事故就是这么来的）。" +
            "要关闭或重启实例，请由用户在界面上操作；若只是想看进程，去掉终止语义（例如只留 Get-Process）再试。\n" +
            "命令原文：" + Truncate(command, 300);
    }

    private static SelfFacts BuildCurrentFacts()
    {
        var pid = Environment.ProcessId;
        var pids = new HashSet<int> { pid };
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var exePath = Environment.ProcessPath ?? "(unknown)";

        if (!string.IsNullOrEmpty(exePath))
        {
            var ownName = Path.GetFileNameWithoutExtension(exePath);
            if (!string.IsNullOrEmpty(ownName))
            {
                names.Add(ownName);
            }

            // worker 在 <壳目录>\worker\ 下，所以往上走几层就能把壳自己捞进来。
            var dir = Path.GetDirectoryName(exePath);
            for (var depth = 0; depth < 4 && !string.IsNullOrEmpty(dir); depth++)
            {
                HarvestExecutables(dir, names);
                dir = Path.GetDirectoryName(dir);
            }
        }

        foreach (var variable in PidEnvironmentVariables)
        {
            var raw = Environment.GetEnvironmentVariable(variable);
            if (int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var value) && value > 0)
            {
                pids.Add(value);
            }
        }

        return new SelfFacts(pid, pids, names, exePath);
    }

    private static readonly string[] PidEnvironmentVariables =
    {
        "WISHFUL_CLAW_SHELL_PID",
        "WISHFUL_SHELL_PID",
        "WISHFUL_CLAW_WORKER_PID",
    };

    private static void HarvestExecutables(string directory, HashSet<string> names)
    {
        try
        {
            if (!Directory.Exists(directory))
            {
                return;
            }

            foreach (var file in Directory.EnumerateFiles(directory, "wishful-claw*.exe"))
            {
                var name = Path.GetFileNameWithoutExtension(file);
                if (!string.IsNullOrEmpty(name))
                {
                    names.Add(name);
                }
            }
        }
        catch (IOException)
        {
            // 目录刚好在扫描时被删 / 被锁：拿不到名字顶多让 gate 少一个判据，不该挡住用户的命令。
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    private static bool Contains(string haystack, string needle) =>
        haystack.Contains(needle, StringComparison.OrdinalIgnoreCase);

    private static string Truncate(string? text, int maxChars)
    {
        if (string.IsNullOrEmpty(text))
        {
            return string.Empty;
        }

        var single = text.Replace("\r", " ", StringComparison.Ordinal)
            .Replace("\n", " ", StringComparison.Ordinal);
        return single.Length <= maxChars ? single : single[..maxChars] + "…";
    }

    // ---- 命令解析用的正则（source-generated，AOT 下不用反射建树）----

    [GeneratedRegex(@"(?<![A-Za-z0-9_\-])kill(?![A-Za-z0-9_\-])", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex KillWord();

    [GeneratedRegex(@"-Id\s+([0-9][0-9,\s]*)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex StopProcessId();

    [GeneratedRegex(@"-Name\s+['""]?([A-Za-z0-9_.*\-]+)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex StopProcessName();

    [GeneratedRegex(
        @"Get-Process\s*(?:-\w+\s+)*['""]?([A-Za-z0-9_.*\-]*)['""]?[^\r\n]*?\|\s*Stop-Process",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex GetProcessPipe();

    [GeneratedRegex(@"taskkill\b[^\r\n]*?/PID\s+(\d+)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex TaskKillPid();

    [GeneratedRegex(@"taskkill\b[^\r\n]*?/IM\s+['""]?([A-Za-z0-9_.*\-]+)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex TaskKillImage();

    [GeneratedRegex(@"(?<![A-Za-z0-9_\-])kill\s+(?:-{1,2}[A-Za-z0-9]+\s+)*(\d+)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex KillPid();

    [GeneratedRegex(
        @"(?:pkill|killall)\s+(?:-{1,2}[A-Za-z0-9]+\s+)*['""]?([A-Za-z0-9_.*\-]+)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex PkillName();

    /// <summary>
    /// 运行时算出来的「禁杀集」：谁是「我」。
    /// 构造出来是为了让测试能给一份固定的（真实入参每次都不一样，但判据必须可复现）。
    /// </summary>
    public sealed class SelfFacts
    {
        public SelfFacts(int pid, IReadOnlyCollection<int> pids, IReadOnlyCollection<string> names, string exePath)
        {
            ArgumentNullException.ThrowIfNull(pids);
            ArgumentNullException.ThrowIfNull(names);

            Pid = pid;
            Pids = pids;
            Names = names;
            ExePath = exePath;
        }

        /// <summary>当前进程（worker）pid。</summary>
        public int Pid { get; }

        /// <summary>不许杀的 pid 集合：worker 自身 + 环境变量里声明的壳/侧车 pid。</summary>
        public IReadOnlyCollection<int> Pids { get; }

        /// <summary>不许杀的进程名（不含扩展名）：worker、壳，以及 exe 目录向上几层里捞到的同类。</summary>
        public IReadOnlyCollection<string> Names { get; }

        public string ExePath { get; }
    }
}
