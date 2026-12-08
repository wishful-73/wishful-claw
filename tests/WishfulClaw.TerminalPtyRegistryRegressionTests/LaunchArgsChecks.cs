using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-607：agent 起的 PowerShell tab 必须关掉 PSReadLine 行内预测，用户自己的 tab 必须不动。
///
/// 守的是两类错，都只需要改一行代码就能犯：
///
///   1. **加在所有 tab 上** —— 用户自己开一个 pwsh，发现上箭头不出灰色预测了，觉得「软件把我终端弄坏了」。
///      这条尤其危险：`getLaunchArgs` 在 TS 侧是同一个函数，只差一个 `owner`。
///   2. **加在非 PowerShell 上** —— 兜底到 `cmd.exe` 时把 PowerShell 的参数递过去，那个 tab 直接起不来。
///
/// 另外两条是「关预测」这件事本身的前提：`-NoExit` 漏了 shell 会立刻退出，
/// `-NoProfile` 加了会让 agent 的 tab 与用户的 tab 环境不一致。
///
/// 断言全在纯函数上，不 spawn 真 shell —— 所以它在没装 ConPTY 的机器上也能跑。
/// 真进程那条路由探针验（`.wishful-work/notes/t607-prediction-probe.mjs`，已跑通）。
/// </summary>
internal static partial class Program
{
    private static class LaunchArgsChecks
    {
        public static void Run()
        {
            AssertAgentPowershellTurnsPredictionOff();
            AssertUserTabsAreUntouched();
            AssertNonPowershellGetsNothing();
            AssertAgentOnlyAppliesToPowerShell();
        }

        /// <summary>agent + PowerShell → 带 `-NoExit -Command <关预测>`。</summary>
        private static void AssertAgentPowershellTurnsPredictionOff()
        {
            foreach (var shell in new[] { "pwsh.exe", "pwsh", "powershell.exe", "POWERSHELL.EXE" })
            {
                var args = PtyLaunchArgs.ForAgentStarted(shell);
                Assert($"an agent-started {shell} turns inline prediction off",
                    args.Count == 3
                    && args[0] == "-NoExit"
                    && args[1] == "-Command"
                    && args[2] == PtyLaunchArgs.DisablePredictionCommand);
            }

            // 绝对路径同样要认（设置里选的那份就是绝对路径）。
            var absolute = @"C:\Program Files\PowerShell\7\pwsh.exe";
            Assert("a full path to pwsh is recognised as PowerShell",
                PtyLaunchArgs.ForAgentStarted(absolute).Count == 3);

            // `-NoExit` 漏了 shell 立刻退出 —— 那是「tab 建好就是死的」，比夹带一条命令严重得多。
            Assert("-NoExit is present so the shell stays interactive",
                PtyLaunchArgs.ForAgentStarted("pwsh.exe").Contains("-NoExit"));

            // `-NoProfile` 会让 agent 的 tab 与用户自己的 tab 环境不一致（terminal-handlers.ts 的既有口径）。
            Assert("-NoProfile is never added",
                !PtyLaunchArgs.ForAgentStarted("pwsh.exe").Contains("-NoProfile"));

            // 那句设置必须包在 try 里：没装 PSReadLine 时裸调用会吐红色异常，而异常本身又进读缓冲。
            Assert("the prediction switch is guarded by try/catch",
                PtyLaunchArgs.DisablePredictionCommand.Contains("try")
                && PtyLaunchArgs.DisablePredictionCommand.Contains("catch"));

            // 关的是「预测」，不是整个历史 —— 关历史会废掉上箭头（单据 §七 明令不做）。
            Assert("history search itself is not disabled",
                !PtyLaunchArgs.DisablePredictionCommand.Contains("HistorySaveStyle")
                && !PtyLaunchArgs.DisablePredictionCommand.Contains("MaximumHistoryCount"));
        }

        /// <summary>用户自己的 tab 一个字不动 —— 这是「与用户手开的 tab 同一个对象」的底线。</summary>
        private static void AssertUserTabsAreUntouched()
        {
            Assert("a user-opened tab gets no launch args", PtyLaunchArgs.ForUserStarted().Count == 0);
        }

        /// <summary>cmd.exe 没有 PSReadLine，递 PowerShell 的参数会让它直接起不来。</summary>
        private static void AssertNonPowershellGetsNothing()
        {
            foreach (var shell in new[] { "cmd.exe", @"C:\Windows\System32\cmd.exe", "/bin/bash", "", null })
            {
                Assert($"'{shell}' is not treated as PowerShell",
                    PtyLaunchArgs.ForAgentStarted(shell).Count == 0);
            }
        }

        /// <summary>
        /// 归属判定本身：只有 `agent` 那一条入口会把参数加上去。
        /// </summary>
        /// <remarks>
        /// `PtyBackend` 里的分支是 `Normalize(owner) == Agent ? ForAgentStarted : ForUserStarted`，
        /// 这里验的是它的两个输入边界 —— 别把「未知归属」误当成 agent（那会让更早版本建的会话
        /// 也突然少掉预测，而用户根本没有要求过）。
        /// </remarks>
        private static void AssertAgentOnlyAppliesToPowerShell()
        {
            Assert("owner 'agent' normalises to agent",
                TerminalOwners.Normalize("agent") == TerminalOwners.Agent);
            Assert("owner 'user' normalises to user",
                TerminalOwners.Normalize("user") == TerminalOwners.User);
            Assert("an absent owner is unknown, not agent",
                TerminalOwners.Normalize(null) == TerminalOwners.Unknown);
            Assert("an unknown owner must not be treated as the agent",
                TerminalOwners.Normalize(null) != TerminalOwners.Agent);
        }
    }
}
