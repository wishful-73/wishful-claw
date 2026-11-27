using WishfulClaw.Contracts;

namespace WishfulClaw.Infrastructure.Storage;

public static class WishfulClawDataDir
{
    /// <summary>
    /// 实例种类：<c>prod</c> / <c>dev</c> / <c>test</c>（T-051）。
    ///
    /// 为什么需要它 —— 这个进程<b>分不清自己是谁</b>。它只看得见环境变量，
    /// 而从「正在运行的正式版」派生出来的终端会原样继承
    /// <c>WISHFULCLAW_DATA_DIR=C:\Users\&lt;user&gt;\.wishful-claw</c>，
    /// 于是 dev 壳 / 回归测试 / 一次性探针全部读写同一个 838 MB 的真实库。
    /// 2026-11-05 就是这么连续踩了两次：Rust 壳侧 T-044 加过守卫，但 C# 侧
    /// 和测试入口都是裸的，环境变量一继承就穿。
    ///
    /// 所以由<b>启动方</b>显式声明身份，C# 侧据此拒绝越界，不再依赖任何人记得。
    /// 未设置即视为 <c>prod</c> —— 打包版不会平白多出一个变量。
    /// </summary>
    public const string InstanceKindEnvVar = "WISHFULCLAW_INSTANCE_KIND";

    public const string InstanceKindProd = "prod";
    public const string InstanceKindDev = "dev";
    public const string InstanceKindTest = "test";

    /// <summary>本进程的实例种类（小写）；未设置或空 ⇒ <c>prod</c>。</summary>
    public static string InstanceKind =>
        Environment.GetEnvironmentVariable(InstanceKindEnvVar)?.Trim().ToLowerInvariant() is { Length: > 0 } kind
            ? kind
            : InstanceKindProd;

    /// <summary>
    /// 本进程是不是**从源码树跑起来的**（T-051）。
    ///
    /// 判据：程序集所在目录向上若干层内能找到 <c>src/runtime/WishfulClaw.sln</c>。
    /// 这是仓库的锚点文件 —— 只有源码树里有，安装包 / AOT 发布目录里没有。
    ///
    /// 为什么用这个而不是 <c>Debug</c> / <c>Release</c> 字样：配置名可以被改，
    /// 但仓库布局不会。也不能用 <c>.git</c>：某些分发拷贝不带 git 元数据。
    ///
    /// 用途：**源码树构建一律按非 prod 对待**。因为「从源码树跑起来的进程」不可能是
    /// 真正的发布版，它却可能继承到正式版的环境变量 —— 这正是 2026-11-05 连踩两次的
    /// 场景（直接 <c>dotnet run</c> 一个测试工程，或临时写个探针，就写进了 838 MB 的真库）。
    /// 有了这条，「有没有走标准入口」不再决定安全，**从哪里跑**才决定。
    /// </summary>
    public static bool IsSourceTreeBuild { get; } = DetectSourceTreeBuild();

    private static bool DetectSourceTreeBuild()
    {
        try
        {
            var dir = new DirectoryInfo(AppContext.BaseDirectory);
            // 12 层足够覆盖 tests/<name>/bin/Debug/net11.0 与 .wishful-claw/notes/<probe>/bin/Debug/net11.0
            for (var depth = 0; dir is not null && depth < 12; depth++, dir = dir.Parent)
            {
                if (File.Exists(Path.Combine(dir.FullName, "src", "runtime", "WishfulClaw.sln")))
                {
                    return true;
                }
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }

        return false;
    }

    /// <summary>
    /// 生效的身份：<see cref="InstanceKind"/>，但**源码树构建强制不是 prod**。
    ///
    /// 声明成 prod 却从源码树跑起来，说明这个声明是继承来的、不是本意 ——
    /// 按 <c>dev</c> 处理，静默纠偏而不是报错：报错会挡住「本地跑一下看看」这种正当需求，
    /// 而纠偏成 dev 正好落在隔离目录上，行为正确且不打扰。
    /// </summary>
    public static string EffectiveInstanceKind =>
        InstanceKind == InstanceKindProd && IsSourceTreeBuild ? InstanceKindDev : InstanceKind;

    public static string Root
    {
        get
        {
            var configured = Environment.GetEnvironmentVariable(WishfulClawPaths.DataDirEnvVar);
            if (!string.IsNullOrWhiteSpace(configured))
            {
                var resolved = Path.GetFullPath(configured);
                var safe = RedirectIfProductionDataDir(resolved);
                GuardAgainstProductionDataDir(safe);
                return safe;
            }

            var fallback = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                WishfulClawPaths.DataDirName);
            var fallbackSafe = RedirectIfProductionDataDir(fallback);
            GuardAgainstProductionDataDir(fallbackSafe);
            return fallbackSafe;
        }
    }

    /// <summary>
    /// 非 prod 实例解析到生产库时，**改写**成同级的 <c>-dev</c> 目录（T-051）。
    ///
    /// 为什么「改写」比「报错」更合适：坏输入是继承来的，不是用户本意。报错会挡住
    /// 「我就在本地跑一下这个测试」这种完全正当的需求，而改写正好落在隔离目录上 ——
    /// 行为正确、不打断、还会在 stderr 留一行说明。
    ///
    /// 只有 <c>WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1</c> 时才「真的」用生产库，
    /// 那是明确表态。
    ///
    /// 改写结果只影响本次进程，不回写环境变量 —— 环境变量是调用方的，不该被下游改。
    /// </summary>
    /// <summary>
    /// 这个目录名是不是「生产库」—— 非 prod 实例一律不许落进去。
    ///
    /// 判据是前缀而不是逐个列名字：任何 <c>.wishful-*</c>、但**不是** dev 目录的邻居，
    /// 一律按生产库对待（可能是别的产品线，也可能是本产品改名前的老目录）。
    /// 唯一放过的是自己的 dev 目录，否则开发实例连自己都起不来。
    /// </summary>
    private static bool IsProtectedDataDirName(string leaf)
    {
        if (string.Equals(leaf, WishfulClawPaths.DevDataDirName, StringComparison.OrdinalIgnoreCase))
            return false;
        return leaf.StartsWith(WishfulClawPaths.DataDirNamePrefix, StringComparison.OrdinalIgnoreCase);
    }

    private static string RedirectIfProductionDataDir(string resolved)
    {
        if (EffectiveInstanceKind == InstanceKindProd) return resolved;
        if (IsAllowedSharedDataDir()) return resolved;

        var trimmed = resolved.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (!IsProtectedDataDirName(Path.GetFileName(trimmed)))
            return resolved;

        var parent = Path.GetDirectoryName(trimmed);
        var redirected = string.IsNullOrEmpty(parent)
            ? WishfulClawPaths.DevDataDirName
            : Path.Combine(parent, WishfulClawPaths.DevDataDirName);

        Console.Error.WriteLine(
            $"[WARN] 实例身份 '{EffectiveInstanceKind}' 解析到生产数据目录「{resolved}」——" +
            $"已改用隔离目录「{redirected}」。（源码树构建 = {IsSourceTreeBuild}）");

        return redirected;
    }

    /// <summary>
    /// 非 <c>prod</c> 实例解析到<b>生产库</b>时直接终止进程（T-051）。
    ///
    /// 判据只看一件事：路径末段是不是生产目录名（见 <see cref="IsProtectedDataDirName"/>，
    /// 即任何 <c>.wishful-*</c> 但不是 dev 目录）。
    /// 不做「文件里有没有 index.db」之类的探盘 —— 那种判据在库还没建时不生效，
    /// 而第一次写入恰恰是建库、破坏已经开始。末段比对是纯字符串判断，永远生效。
    ///
    /// 逃生舱与 Electron 侧 S-293 同名：<c>WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1</c>。
    /// </summary>
    private static void GuardAgainstProductionDataDir(string resolved)
    {
        if (EffectiveInstanceKind == InstanceKindProd) return;
        if (IsAllowedSharedDataDir()) return;

        // 末段比对要容忍尾部分隔符（`...\.wishful-claw\`）
        var trimmed = resolved.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var leaf = Path.GetFileName(trimmed);
        if (!IsProtectedDataDirName(leaf))
            return;

        Console.Error.WriteLine(
            $"[FATAL] 拒绝启动：实例身份是 '{EffectiveInstanceKind}'，却解析到生产数据目录「{resolved}」。\n" +
            $"        这会按开发版 DDL 改写真实会话库。\n" +
            $"        要让 dev/test 指向隔离目录，设 " +
            $"{WishfulClawPaths.DataDirEnvVar}=<隔离路径>（例如 ~/{WishfulClawPaths.DevDataDirName}）。\n" +
            $"        确需共用生产库时设 {WishfulClawPaths.AllowSharedDataDirEnvVar}=1。");

        Environment.Exit(78); // EX_CONFIG
    }

    private static bool IsAllowedSharedDataDir()
    {
        var flag = Environment.GetEnvironmentVariable(WishfulClawPaths.AllowSharedDataDirEnvVar)?.Trim();
        return flag is "1" or "true" or "TRUE" or "True";
    }

    public static string Resolve(params string[] segments)
    {
        var path = Root;
        foreach (var segment in segments)
            path = Path.Combine(path, segment);
        return path;
    }

    /// <summary>
    /// 项目级数据目录名（S-223）。打包版是 <c>.wishful-claw</c>，dev 实例是 <c>.wishful-claw-dev</c>，
    /// 由主进程算好后经环境变量注入，避免 worker 自己判 <c>app.isPackaged</c>（它看不到）。
    /// 与全局的 <see cref="Root"/> 无关 —— 那个永远带 <c>-dev</c> 后缀的是用户目录，不是这里。
    /// </summary>
    public static string ProjectDirName
    {
        get
        {
            var configured = Environment.GetEnvironmentVariable(WishfulClawPaths.ProjectDirEnvVar)?.Trim();
            return string.IsNullOrEmpty(configured) ? WishfulClawPaths.DataDirName : configured;
        }
    }

    /// <summary>项目级数据目录的完整路径：<c>{workingFolder}/{ProjectDirName}</c>。</summary>
    public static string ProjectRoot(string workingFolder) =>
        Path.Combine(workingFolder, ProjectDirName);

    /// <summary>
    /// The project-local data directory — <c>{workingFolder}/{ProjectDirName}</c> — created on first use
    /// and hidden on Windows. Returns the directory so callers can combine their own subfolder onto it.
    ///
    /// 打包版是 <c>.wishful-claw</c>，dev 实例是 <c>.wishful-claw-dev</c>（见 <see cref="ProjectDirName"/>），
    /// 这样开发时跑出来的状态不会写进用户正式项目的那份目录。
    ///
    /// Hidden matters because this directory sits inside the user's own repository: a visible
    /// <c>.wishful-claw</c> among their sources reads as clutter, and what the agent keeps in it
    /// (plans, notes, status, goals) is working state rather than project content. Unix hides it for
    /// free via the leading dot; Windows needs the attribute set explicitly.
    ///
    /// Idempotent, and deliberately not a one-shot hook: a directory created before this existed is
    /// already visible, so every call re-checks the attribute instead of assuming the first creation
    /// got it right. That is also what makes it safe to call from more than one entry point.
    /// </summary>
    public static string EnsureProjectRoot(string workingFolder)
    {
        var root = ProjectRoot(workingFolder);
        Directory.CreateDirectory(root);
        HideOnWindows(root);
        return root;
    }

    /// <summary>
    /// Sets the hidden attribute on Windows; a no-op elsewhere, where a dot-prefixed name is already
    /// hidden. Failures are swallowed on purpose — the callers are about to write into this directory,
    /// and a directory the user can see is a cosmetic problem, not a reason to fail their work.
    /// </summary>
    public static void HideOnWindows(string directory)
    {
        if (!OperatingSystem.IsWindows()) return;

        try
        {
            var info = new DirectoryInfo(directory);
            if ((info.Attributes & FileAttributes.Hidden) == 0)
            {
                info.Attributes |= FileAttributes.Hidden;
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
