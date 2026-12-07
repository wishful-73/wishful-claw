using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-567：壳侧注入的 <c>WISHFUL_SHELL</c> 必须能补上「没指定 shell」的坑。
///
/// 守住的是一类**换后端就复发**的错：agent 的 <c>terminal:start</c> 不带 <c>shell</c>，
/// 候选链首项随之落空、第二项 <c>powershell.exe</c> 直接命中 —— 设置里选了 7，起来的却是 5.1。
///
/// 断言不读真环境（注入值当参数传），所以在装着 pwsh 7 的机器上也不会飘；
/// 这正是 <see cref="TerminalShellPreference"/> 被写成纯函数的原因。
///
/// 单独一刀是因为 <c>Program.cs</c> 已贴到 500 行门禁线上：这里按「测的是哪一条规则」切，
/// 不按行数切 —— 同一个 partial class，调用点仍在 <c>Program.Main</c>。
/// </summary>
internal static partial class Program
{
    private static class ShellPreferenceChecks
    {
        private const string Injected = @"C:\Users\someone\.wishful-claw\runtime\pwsh\7.7.0\pwsh.exe";

        public static void Run()
        {
            AssertUnspecifiedFallsBackToInjected();
            AssertBarePwshBecomesTheInjectedPath();
            AssertExplicitPathsAreLeftAlone();
            AssertOtherShellsAreNotHijacked();
            AssertNoInjectionMatchesTheOldBehaviour();
            AssertAgentStartPathIsCovered();
        }

        /// <summary>
        /// 守的是**测错入口**这一类错（老大 2026-12-03 11:37 纠正）。
        ///
        /// 当初我把验收写成「底栗新开一个标签鼎 `$PSVersionTable`」—— 那一页一直是 7。
        /// 因为渲染层 `terminal-store.ts:getRuntimePwshExe()` 会把绝对路径显式传下来，从来不靠补位。
        /// 坏的是 agent 那条路：`terminal:start` 的入参里根本没有 `shell` 字段（dev 日志已证），
        /// `spec.Shell` 才能恒空。所以断言必须以「空 shell」为起点 —— 那才是真实入参形状。
        ///
        /// 这里锁两件事：
        /// 1. agent 的入参形状（没有 shell）→ 拿到注入值；
        /// 2. 渲染层的入参形状（已带绝对路径）→ 原样不动，不能说「顺手统一成注入值」。
        /// </summary>
        private static void AssertAgentStartPathIsCovered()
        {
            // agent：terminal:start 的真实参数集（command/cwd/projectId/sessionId/title），shell 不存在。
            Assert("an agent terminal:start (no shell field) gets the injected absolute path",
                TerminalShellPreference.Resolve(null, Injected) == Injected);

            // 渲染层：新开 tab 会显式传绝对路径，不能被改写（否则「新开标签一直对」这条会被改坏）。
            const string rendererPath = @"C:\Users\someone\.wishful-claw-dev\runtime\pwsh\7.7.0\pwsh.exe";
            Assert("a renderer terminal:create (absolute path) is left untouched",
                TerminalShellPreference.Resolve(rendererPath, Injected) == rendererPath);
        }

        /// <summary>主症：没人指定 shell（<c>terminal:start</c> 的常态）→ 用注入的那份。</summary>
        private static void AssertUnspecifiedFallsBackToInjected()
        {
            Assert("an unspecified shell falls back to the injected one",
                TerminalShellPreference.Resolve(null, Injected) == Injected);
            Assert("a blank shell falls back to the injected one",
                TerminalShellPreference.Resolve("   ", Injected) == Injected);
        }

        /// <summary>裸名 <c>pwsh</c> 要靠 PATH 才解析得动，正是要躲开的东西 —— 换成注入的绝对路径。</summary>
        private static void AssertBarePwshBecomesTheInjectedPath()
        {
            Assert("a bare pwsh is replaced by the injected absolute path",
                TerminalShellPreference.Resolve("pwsh.exe", Injected) == Injected);
            Assert("a bare pwsh without .exe is replaced too",
                TerminalShellPreference.Resolve("pwsh", Injected) == Injected);
        }

        /// <summary>显式路径说了算：那是渲染层已经翻译过、或用户自己填的，不改写。</summary>
        private static void AssertExplicitPathsAreLeftAlone()
        {
            const string explicitPwsh = @"D:\custom\pwsh.exe";
            Assert("an explicit path is left alone",
                TerminalShellPreference.Resolve(explicitPwsh, Injected) == explicitPwsh);
            Assert("an explicit unix-style path is left alone",
                TerminalShellPreference.Resolve("/usr/bin/pwsh", Injected) == "/usr/bin/pwsh");
        }

        /// <summary>用户/agent 明确要的另一个 shell，不能被偷偷换成 pwsh。</summary>
        private static void AssertOtherShellsAreNotHijacked()
        {
            Assert("a bare powershell.exe is not swapped for pwsh",
                TerminalShellPreference.Resolve("powershell.exe", Injected) == "powershell.exe");
            Assert("a bare cmd.exe is not swapped for pwsh",
                TerminalShellPreference.Resolve("cmd.exe", Injected) == "cmd.exe");
            Assert("an injected non-pwsh shell does not hijack a bare pwsh",
                TerminalShellPreference.Resolve("pwsh.exe", @"C:\Windows\System32\cmd.exe") == "pwsh.exe");
            Assert("an injected non-pwsh shell still fills an unspecified request",
                TerminalShellPreference.Resolve(null, @"C:\Windows\System32\cmd.exe")
                    == @"C:\Windows\System32\cmd.exe");
        }

        /// <summary>没注入（用户没选 / 选了自动）：与 T-567 之前逐项一致，不许悄悄改默认。</summary>
        private static void AssertNoInjectionMatchesTheOldBehaviour()
        {
            Assert("no injection and no request means an empty shell (same as before)",
                TerminalShellPreference.Resolve(null, null) == string.Empty);
            Assert("no injection keeps a bare pwsh as written",
                TerminalShellPreference.Resolve("pwsh.exe", null) == "pwsh.exe");
        }
    }
}
