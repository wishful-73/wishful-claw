using WishfulClaw.Agent.Modules.Git;

namespace WishfulClaw.GitLocatorRegressionTests;

/// <summary>
/// T-617 的机器化判据：git **不再**按字面量交给操作系统 PATH 去猜。
///
/// <para>
/// 病根不是「正则写错了」，是**判据的形状**：`FileName = "git"` 在开发机永远成功
/// （git 装了、也在 PATH），只有在别人的干净机器上才炸，而炸出来的是
/// `The system cannot find the file specified` —— agent 只能瞎猜。
/// </para>
///
/// 所以这里钉四条形状：
/// ① 「文件在」不等于「能用」（残骸 / 同名假 exe 必须判死）；
/// ② 候选表必须包含**不在 PATH 的 Git for Windows 安装位**（装完没勾「加入 PATH」就靠它）；
/// ③ 设置里的路径优先于探测，环境变量优先于设置（顺位不能乱）；
/// ④ 找不到时给的是**人话 + 可做的动作**，不是系统错误。
/// </summary>
internal static class Program
{
    private static int _checks;

    public static int Main()
    {
        var savedGit = Environment.GetEnvironmentVariable("WISHFUL_GIT");
        var savedDataDir = Environment.GetEnvironmentVariable("WISHFULCLAW_DATA_DIR");
        try
        {
            MissingFileIsNotUsable();
            FakeExeIsNotUsable();
            CandidatesCoverGitForWindowsInstallDir();
            CandidatesAreDeduplicated();
            EnvVariableWinsOverSettings();
            SettingsProvideConfiguredPath();
            ResolveReturnsConfiguredPath();
            RealGitIsUsableWhenPresent();
            InvalidCwdIsNotReportedAsMissingGit();
            NormalCwdKeepsWorking();
            HintTellsUserWhatToDo();

            Console.WriteLine($"Git locator regression checks passed ({_checks} assertions).");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("FAILED: " + ex.Message);
            return 1;
        }
        finally
        {
            Environment.SetEnvironmentVariable("WISHFUL_GIT", savedGit);
            Environment.SetEnvironmentVariable("WISHFULCLAW_DATA_DIR", savedDataDir);
        }
    }

    /// <summary>不存在的路径：`File.Exists` 就足够判死，不该进入 spawn。</summary>
    private static void MissingFileIsNotUsable()
    {
        var ghost = Path.Combine(Path.GetTempPath(), $"no-such-git-{Guid.NewGuid():N}.exe");
        Check(GitLocator.ProbeVersion(ghost) is null, "不存在的路径 → null");
        Check(!GitLocator.IsUsable(ghost), "不存在的路径 → 不可用");
    }

    /// <summary>文件在、但不是 git（残骸 / 被改名 / 半截下载）：必须判死，不能「看见文件就当能用」。</summary>
    private static void FakeExeIsNotUsable()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"fake-git-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        try
        {
            var fake = Path.Combine(dir, OperatingSystem.IsWindows() ? "git.exe" : "git");
            File.WriteAllText(fake, "not a git binary");
            Check(GitLocator.ProbeVersion(fake) is null, "同名假文件 → null");
            Check(!GitLocator.IsUsable(fake), "同名假文件 → 不可用");
        }
        finally
        {
            try
            {
                Directory.Delete(dir, recursive: true);
            }
            catch
            {
                // best effort
            }
        }
    }

    /// <summary>
    /// 候选表要包含 `%ProgramFiles%\Git\cmd\git.exe`。
    ///
    /// 这条是本次的核心：Git for Windows 装的时候「加入 PATH」默认勾上，但允许不勾；
    /// 不勾的机器 PATH 里没有 git，而它其实好好躺在安装目录里。只读 PATH 的探测在这种
    /// 机器上会把「装了 git」判成「没装」。
    /// </summary>
    private static void CandidatesCoverGitForWindowsInstallDir()
    {
        if (!OperatingSystem.IsWindows())
        {
            Check(
                GitLocator.Candidates().Any((path) => path.EndsWith("/git", StringComparison.Ordinal)),
                "posix 候选表里应有 /usr/bin/git 这类绝对路径");
            return;
        }

        var programFiles = Environment.GetEnvironmentVariable("ProgramFiles");
        if (string.IsNullOrEmpty(programFiles))
        {
            Check(true, "PROGRAMFILES 未设置，跳过（不是代码问题）");
            return;
        }

        var expected = Path.Combine(programFiles, "Git", "cmd", "git.exe");
        Check(
            GitLocator.Candidates().Any((path) => string.Equals(path, expected, StringComparison.OrdinalIgnoreCase)),
            $"候选表应含 {expected}");
    }

    /// <summary>PATH 里常见重复项（如连续两个相同目录）：候选表不该出现两份。</summary>
    private static void CandidatesAreDeduplicated()
    {
        var list = GitLocator.Candidates().ToList();
        var distinct = list.Distinct(StringComparer.OrdinalIgnoreCase).Count();
        Check(list.Count == distinct, $"候选表应去重（{list.Count} 项 / {distinct} 唯一）");
    }

    /// <summary>顺位 ①：环境变量 `WISHFUL_GIT` 压过设置。</summary>
    private static void EnvVariableWinsOverSettings()
    {
        var dataDir = MakeDataDir(new Dictionary<string, string>
        {
            ["gitExecutable"] = @"C:\from-settings\git.exe"
        });
        try
        {
            Environment.SetEnvironmentVariable("WISHFULCLAW_DATA_DIR", dataDir);
            Environment.SetEnvironmentVariable("WISHFUL_GIT", @"C:\from-env\git.exe");
            Check(GitLocator.ConfiguredPath() == @"C:\from-env\git.exe", "环境变量优先于设置");
        }
        finally
        {
            Environment.SetEnvironmentVariable("WISHFUL_GIT", null);
            TryDelete(dataDir);
        }
    }

    /// <summary>顺位 ②：什么都没设时读设置文件里的 `gitExecutable`（worker 读的是同一份 general.json）。</summary>
    private static void SettingsProvideConfiguredPath()
    {
        var dataDir = MakeDataDir(new Dictionary<string, string>
        {
            ["gitExecutable"] = @"  C:\Program Files\Git\cmd\git.exe  "
        });
        try
        {
            Environment.SetEnvironmentVariable("WISHFULCLAW_DATA_DIR", dataDir);
            Check(
                GitLocator.ConfiguredPath() == @"C:\Program Files\Git\cmd\git.exe",
                "设置里的路径应被读到（并去空白）");
        }
        finally
        {
            TryDelete(dataDir);
        }
    }

    /// <summary>设置里填了一份真能跑的 git：必须用填的那份，而不是自己去猜。</summary>
    private static void ResolveReturnsConfiguredPath()
    {
        var real = GitLocator.Candidates().FirstOrDefault(GitLocator.IsUsable);
        if (real is null)
        {
            Check(true, "本机没有 git，跳过「用指定那份」这条（不装 git 的机器本来就该走提示那条）");
            return;
        }

        Environment.SetEnvironmentVariable("WISHFUL_GIT", real);
        Check(GitLocator.Resolve() == real, "指定了可用的 git 就用它");
        Check(GitLocator.IsUsable(real), "真 git 应判为可用");
    }

    /// <summary>本机装了 git 时，Resolve 必须能找到（不能为了「干净机器」把开发机搞坏）。</summary>
    private static void RealGitIsUsableWhenPresent()
    {
        Environment.SetEnvironmentVariable("WISHFUL_GIT", null);
        var resolved = GitLocator.Resolve();
        var onPath = GitLocator.Candidates().Any(GitLocator.IsUsable);
        if (onPath)
        {
            Check(resolved is not null, "本机有可用的 git → Resolve 不能返回 null");
        }
        else
        {
            Check(resolved is null, "本机没有 git → Resolve 返回 null（由调用方给提示）");
        }
    }

    /// <summary>T-646：cwd 无效 ≠ git 没装。两者都招 Win32Exception，旧代码一把套上安装提示。</summary>
    private static void InvalidCwdIsNotReportedAsMissingGit()
    {
        var gone = Path.Combine(Path.GetTempPath(), $"no-such-cwd-{Guid.NewGuid():N}");
        var result = GitExecutor.ExecAsync(new[] { "--version" }, gone).GetAwaiter().GetResult();

        Check(!result.Success, "cwd 不存在 → 失败");
        Check(result.ErrorType == "GIT_CWD_INVALID", "cwd 不存在 → errorType = GIT_CWD_INVALID");
        Check(!result.Stderr.Contains("安装 Git for Windows", StringComparison.Ordinal),
            "cwd 不存在 → 文案不得让人去装 git");
        Check(result.Stderr.Contains("工作目录", StringComparison.Ordinal),
            "cwd 不存在 → 文案要点明工作目录");
    }

    /// <summary>正常 cwd 下行为不变：真 git 在时 `--version` 必须成功（不能为了修归因把主路径弄坏）。</summary>
    private static void NormalCwdKeepsWorking()
    {
        if (GitLocator.Resolve() is null)
        {
            Console.WriteLine("  (normal-cwd check skipped: no usable git on this machine)");
            return;
        }

        var result = GitExecutor.ExecAsync(new[] { "--version" }, Path.GetTempPath()).GetAwaiter().GetResult();
        Check(result.Success, "正常 cwd → git --version 成功");
        Check(result.ExitCode == 0, "正常 cwd → exitCode 0");
    }

    /// <summary>提示必须是「人话 + 怎么改」：至少要说清去哪装、去哪填。
    ///
    /// 这条钉的是以前那个反面：`The system cannot find the file specified` ——
    /// 用户读不出该装东西，agent 读不出该换做法。
    /// </summary>
    private static void HintTellsUserWhatToDo()
    {
        var hint = GitLocator.NotFoundHint;
        Check(hint.Contains("git"), "提示里要提到 git");
        Check(hint.Contains("安装"), "提示里要说「安装」");
        Check(hint.Contains("设置"), "提示里要说去设置里指定路径");
        Check(!hint.Contains("cannot find the file", StringComparison.OrdinalIgnoreCase), "提示不能是系统原文");
    }

    /// <summary>造一个只有 `settings/general.json` 的数据目录，形状与壳侧 persist 一致。</summary>
    private static string MakeDataDir(Dictionary<string, string> settings)
    {
        var root = Path.Combine(Path.GetTempPath(), $"ww-git-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(Path.Combine(root, "settings"));

        var state = string.Join(
            ",",
            settings.Select((pair) => $"\"{pair.Key}\":\"{pair.Value.Replace("\\", "\\\\")}\""));
        var json = $"{{\"wishfulclaw-settings\":{{\"state\":{{{state}}},\"version\":0}}}}";
        File.WriteAllText(Path.Combine(root, "settings", "general.json"), json);
        return root;
    }

    private static void TryDelete(string dir)
    {
        try
        {
            Directory.Delete(dir, recursive: true);
        }
        catch
        {
            // best effort
        }
    }

    private static void Check(bool condition, string description)
    {
        _checks++;
        if (!condition)
        {
            throw new InvalidOperationException(description);
        }
    }
}
