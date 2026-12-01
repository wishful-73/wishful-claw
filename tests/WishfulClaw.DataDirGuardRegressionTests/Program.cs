// T-051 回归：非 prod 实例不许解析到生产数据目录。
//
// 这套守卫治的是 2026-11-05 连踩两次的那个洞：
// 从「正在运行的正式版」派生出来的 shell 带着
//   WISHFULCLAW_DATA_DIR=C:\Users\<user>\.wishful-claw
// 任何从这里启动的 worker / 测试 / 探针都会读写 838 MB 的真实会话库。
//
// 三条断言分别钉住三层：
//   ① 源码树构建 ⇒ IsSourceTreeBuild 必须为真（守卫的判据基础）
//   ② 非 prod 身份 + 生产路径 ⇒ 必须被改写到 -dev
//   ③ prod 身份 + 生产路径 ⇒ 必须原样放行（不能误伤打包版）
//
// 注意：本测试**不能**直接调用 Root 去验证 ②，因为守卫靠 Environment.Exit
// 终止进程。所以 ② / ③ 用子进程跑 —— 每个用例一个独立进程，
// 用 WISHFULCLAW_PROBE_* 环境变量把场景传进去。

using System.Diagnostics;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure.Storage;

var failures = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok)
    {
        Console.WriteLine($"  ok   {name}");
    }
    else
    {
        failures++;
        Console.WriteLine($"  FAIL {name}{(detail is null ? "" : $"  <- {detail}")}");
    }
}

// ── ① 源码树判据 ──
Check(
    "源码树构建能被识别（tests/<x>/bin/Debug 上溯到 src/runtime/WishfulClaw.sln）",
    WishfulClawDataDir.IsSourceTreeBuild,
    $"BaseDirectory={AppContext.BaseDirectory}");

// 未声明身份时应视为 prod。
//
// 注意：`run-tests.mjs` 会给所有子进程设 `WISHFULCLAW_INSTANCE_KIND=dev`
// （那是为了隔离继承来的生产路径），所以这里不能断言「当前进程未声明」——
// 必须**显式清空**再读，否则测的是宿主注入的值而不是本类自己的默认行为。
{
    var saved = Environment.GetEnvironmentVariable(WishfulClawDataDir.InstanceKindEnvVar);
    Environment.SetEnvironmentVariable(WishfulClawDataDir.InstanceKindEnvVar, null);
    var undeclared = WishfulClawDataDir.InstanceKind;
    Environment.SetEnvironmentVariable(WishfulClawDataDir.InstanceKindEnvVar, saved);

    Check(
        "未声明身份 ⇒ prod",
        undeclared == WishfulClawDataDir.InstanceKindProd,
        $"实际={undeclared}");
}

// 源码树 + 声明 prod ⇒ 生效身份被纠偏成 dev（继承来的 prod 声明不可信）
Check(
    "源码树构建即使声明 prod，生效身份也纠偏为 dev",
    WishfulClawDataDir.EffectiveInstanceKind == WishfulClawDataDir.InstanceKindDev,
    $"实际={WishfulClawDataDir.EffectiveInstanceKind}");

// ── ② / ③ 用子进程验证改写与放行 ──
// 子进程就是本 exe 自身：带 WISHFULCLAW_PROBE_MODE 时会走探针分支。
static (int ExitCode, string Out, string Err) RunChild(Dictionary<string, string> env)
{
    var startInfo = new ProcessStartInfo
    {
        FileName = Environment.ProcessPath!,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        UseShellExecute = false
    };
    foreach (var (k, v) in env) startInfo.Environment[k] = v;

    // 兜底：本进程若被上游注入了场景无关的身份，未显式覆盖的一律先摘掉，
    // 否则子进程测的是宿主环境而不是用例场景。
    foreach (var key in new[]
             {
                 WishfulClawDataDir.InstanceKindEnvVar,
                 WishfulClawPaths.AllowSharedDataDirEnvVar
             })
    {
        if (!env.ContainsKey(key)) startInfo.Environment.Remove(key);
    }

    using var proc = Process.Start(startInfo)!;
    var stdout = proc.StandardOutput.ReadToEnd();
    var stderr = proc.StandardError.ReadToEnd();
    proc.WaitForExit(30_000);
    return (proc.ExitCode, stdout, stderr);
}

// 子进程分支：打印解析结果就退出，不做断言
var probeMode = Environment.GetEnvironmentVariable("WISHFULCLAW_PROBE_MODE");
if (probeMode == "root")
{
    Console.WriteLine($"ROOT={WishfulClawDataDir.Root}");
    Console.WriteLine($"KIND={WishfulClawDataDir.EffectiveInstanceKind}");
    return 0;
}

// ── 场景 ⑤ 的补充：完全未声明身份时也要被纠偏 ──
// 这是最贴近今天真实事故的一条：环境里只有一个继承来的 WISHFULCLAW_DATA_DIR，
// 没有任何 INSTANCE_KIND。旧代码 / 旧心智下这就是「prod 用生产库」，理所当然地写进去。
{
    var env = new Dictionary<string, string>
    {
        ["WISHFULCLAW_PROBE_MODE"] = "root",
        ["WISHFULCLAW_DATA_DIR"] = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            WishfulClawPaths.DataDirName)
    };
    // 显式清空：子进程会继承本进程环境，宿主的 dev 声明必须摘掉才能测「未声明」
    env["WISHFULCLAW_INSTANCE_KIND"] = "";
    env["WISHFULCLAW_ALLOW_SHARED_DATA_DIR"] = "";

    var (code, stdout, _) = RunChild(env);
    var rootLine = stdout.Split('\n').FirstOrDefault(l => l.StartsWith("ROOT="))?.Substring(5).Trim();

    Check(
        "完全未声明身份 + 继承来的生产路径 ⇒ 仍被纠偏到 -dev（最贴近真实事故的一条）",
        code == 0 &&
        rootLine is not null &&
        rootLine.EndsWith(WishfulClawPaths.DevDataDirName, StringComparison.OrdinalIgnoreCase),
        $"ROOT={rootLine} exit={code}");
}

var fakeProduction = Path.Combine(
    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
    WishfulClawPaths.DataDirName);

// ② dev 身份 + 生产路径 ⇒ 改写到 -dev
{
    var env = new Dictionary<string, string>
    {
        ["WISHFULCLAW_PROBE_MODE"] = "root",
        ["WISHFULCLAW_INSTANCE_KIND"] = "dev",
        ["WISHFULCLAW_DATA_DIR"] = fakeProduction
    };
    // 确保逃生舱没被外部打开
    env["WISHFULCLAW_ALLOW_SHARED_DATA_DIR"] = "";

    var (code, stdout, stderr) = RunChild(env);
    Check("dev 身份解析生产库时能正常退出（未被 Environment.Exit 打死）", code == 0, $"exit={code}");

    var rootLine = stdout.Split('\n').FirstOrDefault(l => l.StartsWith("ROOT="))?.Substring(5).Trim();
    Check(
        "dev 身份 + 本仓生产库 ⇒ 改写为 .wishful-claw-dev",
        rootLine is not null &&
        rootLine.EndsWith(WishfulClawPaths.DevDataDirName, StringComparison.OrdinalIgnoreCase),
        $"ROOT={rootLine}");
    Check("改写时在 stderr 留了说明", stderr.Contains("已改用隔离目录"), stderr.Trim());
}

// ③ prod 身份 + 生产路径 ⇒ 原样放行
{
    var env = new Dictionary<string, string>
    {
        ["WISHFULCLAW_PROBE_MODE"] = "root",
        ["WISHFULCLAW_INSTANCE_KIND"] = "prod",
        ["WISHFULCLAW_DATA_DIR"] = fakeProduction
    };
    env["WISHFULCLAW_ALLOW_SHARED_DATA_DIR"] = "";

    var (code, stdout, _) = RunChild(env);
    var rootLine = stdout.Split('\n').FirstOrDefault(l => l.StartsWith("ROOT="))?.Substring(5).Trim();

    // 子进程仍是源码树构建 ⇒ 生效身份会被纠偏成 dev ⇒ 依然改写。
    // 这是**有意的**：源码树里跑的「prod」不是真 prod。断言点在纠偏结果上。
    Check(
        "源码树里即使声明 prod 也不许写生产库（纠偏后改写为 -dev）",
        code == 0 &&
        rootLine is not null &&
        rootLine.EndsWith(WishfulClawPaths.DevDataDirName, StringComparison.OrdinalIgnoreCase),
        $"ROOT={rootLine} exit={code}");
}

// ②b 旧实现正式库：本仓非 prod 实例同样不许落进去。
//
// 这条是 T-171 的核心 —— 把「本仓默认名」和「旧实现正式库名」拆成两个常量之后，
// 守卫必须**两个都认**，否则改掉默认名就把旧实现整个漏出去了。
{
    var siblingProduct = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        WishfulClawPaths.MainRepoDataDirName);
    var env = new Dictionary<string, string>
    {
        ["WISHFULCLAW_PROBE_MODE"] = "root",
        ["WISHFULCLAW_INSTANCE_KIND"] = "dev",
        ["WISHFULCLAW_DATA_DIR"] = siblingProduct
    };
    env["WISHFULCLAW_ALLOW_SHARED_DATA_DIR"] = "";

    var (code, stdout, _) = RunChild(env);
    var rootLine = stdout.Split('\n').FirstOrDefault(l => l.StartsWith("ROOT="))?.Substring(5).Trim();

    Check(
        "dev 身份 + 旧实现正式库 .wishful-claw ⇒ 必须改写到本仓 dev 目录",
        code == 0 &&
        rootLine is not null &&
        rootLine.EndsWith(WishfulClawPaths.DevDataDirName, StringComparison.OrdinalIgnoreCase),
        $"ROOT={rootLine}");
}

// ④ 逃生舱：显式放行后不再改写
{
    var env = new Dictionary<string, string>
    {
        ["WISHFULCLAW_PROBE_MODE"] = "root",
        ["WISHFULCLAW_INSTANCE_KIND"] = "dev",
        ["WISHFULCLAW_DATA_DIR"] = fakeProduction,
        ["WISHFULCLAW_ALLOW_SHARED_DATA_DIR"] = "1"
    };

    var (code, stdout, _) = RunChild(env);
    var rootLine = stdout.Split('\n').FirstOrDefault(l => l.StartsWith("ROOT="))?.Substring(5).Trim();

    Check(
        "逃生舱 WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1 ⇒ 原样使用生产库",
        code == 0 &&
        rootLine is not null &&
        rootLine.TrimEnd('\\', '/').EndsWith(WishfulClawPaths.DataDirName, StringComparison.OrdinalIgnoreCase) &&
        !rootLine.TrimEnd('\\', '/').EndsWith(WishfulClawPaths.DevDataDirName, StringComparison.OrdinalIgnoreCase),
        $"ROOT={rootLine}");
}

// ⑤ 指向隔离目录时不得画蛇添足
{
    var isolated = Path.Combine(Path.GetTempPath(), "wishful-isolated-probe");
    var env = new Dictionary<string, string>
    {
        ["WISHFULCLAW_PROBE_MODE"] = "root",
        ["WISHFULCLAW_INSTANCE_KIND"] = "dev",
        ["WISHFULCLAW_DATA_DIR"] = isolated
    };
    env["WISHFULCLAW_ALLOW_SHARED_DATA_DIR"] = "";

    var (code, stdout, _) = RunChild(env);
    var rootLine = stdout.Split('\n').FirstOrDefault(l => l.StartsWith("ROOT="))?.Substring(5).Trim();

    Check(
        "已指向隔离目录 ⇒ 原样保留，不被改写也不报错",
        code == 0 &&
        rootLine is not null &&
        rootLine.TrimEnd('\\', '/').EndsWith("wishful-isolated-probe", StringComparison.OrdinalIgnoreCase),
        $"ROOT={rootLine}");
}

Console.WriteLine();
var total = 11;
Console.WriteLine(failures == 0 ? $"passed: {total}, failed: 0" : $"passed: {total - failures}, failed: {failures}");
return failures == 0 ? 0 : 1;
