using System.Diagnostics;
using System.Text.Json;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Modules.Git;

/// <summary>
/// 「git 到底在哪一份」—— T-617。
///
/// 病根：<see cref="GitExecutor"/> 以前把 `"git"` 字面量交给操作系统 PATH 去猜。
/// 没装 Git、或 Git 只在 Git for Windows 的私有目录里（不在 PATH）的机器上，
/// 20 个 git 工具一次都跑不通，而且失败是一句
/// `The system cannot find the file specified` 原样回给 agent —— 它只能瞎猜。
///
/// 顺位（与 T-564 的 node 探测同一套口径，只是 C# 侧）：
///   ① 环境变量 `WISHFUL_GIT`（诊断 / 离线手动指定）
///   ② 设置 → 运行与性能 → 「Git 可执行文件」写的那个绝对路径（`gitExecutable`）
///   ③ 本机候选：PATH 每一项解成绝对路径 → Git for Windows 常见安装位 → scoop / chocolatey
///
/// 每条都**真跑一次** `git --version`：「文件在」不等于「能用」（残骸、被杀软挂起的进程）。
/// 全落空返回 null，由调用方给出人话，不把系统错误丢给 agent。
/// </summary>
public static class GitLocator
{
    /// <summary>两路都落空时给用户的说法。调用方直接把它当错误信息返回。</summary>
    public const string NotFoundHint =
        "没找到可用的 git：请安装 Git for Windows，或在「设置 → 运行与性能 → Git」里指定 git.exe 的路径。";

    private static readonly object Gate = new();

    /// <summary>解析用的「输入指纹」：环境变量 + 设置值。变了就重解析（设置改完立刻生效）。</summary>
    private static string? _cacheKey;

    /// <summary>上一次的结论；null 表示确实没有。</summary>
    private static string? _cachePath;

    private static DateTime _probedAt;

    /// <summary>
    /// 「没有」这个结论只缓存一小会儿：用户可能正装着 Git，下一次调用就该看见它。
    /// 找到了就长期记住（一份可用解释器的路径不会自己变）。
    /// </summary>
    private static readonly TimeSpan MissTtl = TimeSpan.FromSeconds(30);

    /// <summary>可用的 git 绝对路径；没有返回 null。</summary>
    public static string? Resolve()
    {
        var configured = ConfiguredPath();
        lock (Gate)
        {
            if (_cacheKey == configured)
            {
                if (_cachePath is not null)
                {
                    return _cachePath;
                }
                if (DateTime.UtcNow - _probedAt < MissTtl)
                {
                    return null;
                }
            }

            var resolved = Probe(configured);
            _cacheKey = configured;
            _cachePath = resolved;
            _probedAt = DateTime.UtcNow;
            return resolved;
        }
    }

    /// <summary>只读「用户指定了什么」（不查盘、不试跑）：环境变量优先，其次设置。</summary>
    public static string? ConfiguredPath()
    {
        var fromEnv = Environment.GetEnvironmentVariable("WISHFUL_GIT")?.Trim();
        if (!string.IsNullOrEmpty(fromEnv))
        {
            return fromEnv;
        }
        return ReadSetting("gitExecutable");
    }

    private static string? Probe(string? configured)
    {
        if (!string.IsNullOrEmpty(configured))
        {
            var version = ProbeVersion(configured);
            if (version is not null)
            {
                WorkerLog.Info($"[git] 用设置里指定的：{configured}（{version}）");
                return configured;
            }
            // 指定的那份不能用：**不静默吞掉**，说一句再去试候选。
            // 用户填错路径时，日志里得能看见「你填的那个不行」。
            WorkerLog.Warn($"[git] 设置里指定的 git 用不了，回落到自动探测：{configured}");
        }

        foreach (var candidate in Candidates())
        {
            var version = ProbeVersion(candidate);
            if (version is not null)
            {
                WorkerLog.Info($"[git] 用这一份：{candidate}（{version}）");
                return candidate;
            }
        }

        WorkerLog.Warn($"[git] 自动探测没找到可用的 git（{NotFoundHint}）");
        return null;
    }

    /// <summary>本机候选的绝对路径，越前越优先。</summary>
    public static IEnumerable<string> Candidates()
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var exe = OperatingSystem.IsWindows() ? "git.exe" : "git";

        // ① PATH：**当作候选清单**，自己解出绝对路径 —— 不是把 "git" 扔给系统去猜。
        var path = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        foreach (var dir in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            string joined;
            try
            {
                joined = Path.Combine(dir.Trim('"'), exe);
            }
            catch (ArgumentException)
            {
                continue; // PATH 里混进非法字符的目录不算错，跳过
            }
            if (seen.Add(joined))
            {
                yield return joined;
            }
        }

        if (!OperatingSystem.IsWindows())
        {
            foreach (var dir in new[] { "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin" })
            {
                var candidate = Path.Combine(dir, exe);
                if (seen.Add(candidate))
                {
                    yield return candidate;
                }
            }
            yield break;
        }

        // ② Git for Windows 的固定安装位（装完不勾「加入 PATH」时只有这里能找到）
        foreach (var root in new[] { "ProgramFiles", "ProgramFiles(x86)" })
        {
            var baseDir = Environment.GetEnvironmentVariable(root);
            if (string.IsNullOrEmpty(baseDir))
            {
                continue;
            }
            foreach (var sub in new[] { Path.Combine("Git", "cmd"), Path.Combine("Git", "bin") })
            {
                var candidate = Path.Combine(baseDir, sub, exe);
                if (seen.Add(candidate))
                {
                    yield return candidate;
                }
            }
        }

        var localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        if (!string.IsNullOrEmpty(localAppData))
        {
            var candidate = Path.Combine(localAppData, "Programs", "Git", "cmd", exe);
            if (seen.Add(candidate))
            {
                yield return candidate;
            }
        }

        // ③ 包管理器：scoop 的 shim、chocolatey 的 shim
        var home = Environment.GetEnvironmentVariable("USERPROFILE");
        var scoop = Environment.GetEnvironmentVariable("SCOOP");
        if (string.IsNullOrEmpty(scoop) && !string.IsNullOrEmpty(home))
        {
            scoop = Path.Combine(home, "scoop");
        }
        if (!string.IsNullOrEmpty(scoop))
        {
            var shim = Path.Combine(scoop, "shims", exe);
            if (seen.Add(shim))
            {
                yield return shim;
            }
            var app = Path.Combine(scoop, "apps", "git", "current", "cmd", exe);
            if (seen.Add(app))
            {
                yield return app;
            }
        }

        var programData = Environment.GetEnvironmentVariable("ProgramData") ?? @"C:\ProgramData";
        var choco = Path.Combine(programData, "chocolatey", "bin", exe);
        if (seen.Add(choco))
        {
            yield return choco;
        }
    }

    /// <summary>文件在 **且** 真能跑（`git --version` 退出码 0、输出认得出）。</summary>
    public static bool IsUsable(string path) => ProbeVersion(path) is not null;

    /// <summary>
    /// 真跑一次 `git --version`：能跑返回那行 `git version 2.43.0.windows.1`，不能跑返回 null。
    ///
    /// 「文件在」不等于「能用」：残骸、杀软挂起的进程、被改名成 git.exe 的其它东西都有。
    /// 且这一步顺便把版本拿到手 —— 日志里能写清「用的是哪一份、哪一版」，
    /// 与 T-625 的 node / pwsh 同一个形态。
    /// </summary>
    public static string? ProbeVersion(string path)
    {
        if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
        {
            return null;
        }

        try
        {
            using var process = new Process
            {
                StartInfo = new ProcessStartInfo
                {
                    FileName = path,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    CreateNoWindow = true
                }
            };
            process.StartInfo.ArgumentList.Add("--version");
            process.Start();
            var output = process.StandardOutput.ReadToEnd();
            if (!process.WaitForExit(3_000))
            {
                try
                {
                    process.Kill(entireProcessTree: true);
                }
                catch
                {
                    // best effort
                }
                return null;
            }
            if (process.ExitCode != 0 || !output.Contains("git version", StringComparison.OrdinalIgnoreCase))
            {
                return null;
            }
            return output.Trim();
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// 读设置里的字符串项。
    ///
    /// 直接读 `<数据目录>/settings/general.json`，而不是让壳在 spawn 时注入环境变量：
    /// 注入只在拉起 worker 那一刻生效，用户改完设置得重启才认 —— 与「选过路径立刻可用」冲突。
    /// 与 `pwsh_shell.rs` 的 `resolve_shell_from_settings` 同一份文件、同一个键风格。
    /// </summary>
    private static string? ReadSetting(string key)
    {
        var dataDir = Environment.GetEnvironmentVariable("WISHFULCLAW_DATA_DIR")?.Trim();
        if (string.IsNullOrEmpty(dataDir))
        {
            return null;
        }

        try
        {
            var file = Path.Combine(dataDir, "settings", "general.json");
            if (!File.Exists(file))
            {
                return null;
            }
            using var document = JsonDocument.Parse(File.ReadAllText(file));
            if (!document.RootElement.TryGetProperty("wishfulclaw-settings", out var store) ||
                !store.TryGetProperty("state", out var state) ||
                !state.TryGetProperty(key, out var value) ||
                value.ValueKind != JsonValueKind.String)
            {
                return null;
            }
            var text = value.GetString()?.Trim();
            return string.IsNullOrEmpty(text) ? null : text;
        }
        catch (Exception error)
        {
            // 设置文件坏掉不该让 git 工具整体阵亡：回落自动探测，并在日志里留一句。
            WorkerLog.Warn($"[git] 读设置失败（{key}）：{error.Message}");
            return null;
        }
    }
}
