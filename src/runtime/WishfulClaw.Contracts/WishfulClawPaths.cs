namespace WishfulClaw.Contracts;

public static class WishfulClawPaths
{
    /// <summary>
    /// 本仓（wishful-work）正式版的数据目录名（T-168）。
    ///
    /// 与主仓 <c>.wishful-claw</c> **物理隔离**：两套壳指向同一个目录时，本仓的 DDL 迁移
    /// 会改写主仓那份真实会话库。日志、缓存、WAL 也会互相踩。
    /// </summary>
    public const string DataDirName = ".wishful-work";

    /// <summary>dev / 测试实例的全局数据目录名（T-051）。与 <see cref="DataDirName"/> 物理隔离。</summary>
    public const string DevDataDirName = ".wishful-work-dev";

    /// <summary>
    /// 主仓（wishful-claw）正式版的数据目录名。
    ///
    /// **它不归本仓管，只是要认出来并拒绝写入**：非 prod 实例解析到这里时必须被改写，
    /// prod 实例也不该由本仓创建 —— 那是主仓的库。
    ///
    /// 为什么必须单独一个常量：<see cref="DataDirName"/> 改成本仓名字之后，
    /// 守卫若还拿它比对，主仓正式库就整条漏网了。
    /// </summary>
    public const string MainRepoDataDirName = ".wishful-claw";

    public const string DataDirEnvVar = "WISHFULCLAW_DATA_DIR";

    /// <summary>
    /// 项目级数据目录名的覆盖变量（S-223）。主进程算一次 dev/prod 判定后注入 worker，
    /// 使三端（main / worker / renderer）拿到同一个目录名。
    /// </summary>
    public const string ProjectDirEnvVar = "WISHFULCLAW_PROJECT_DIR";

    /// <summary>
    /// 共享数据目录的逃生舱（与 Electron 侧 S-293 同名同义）：设 <c>1</c> 时
    /// 「源码树内构建却指向生产库」由硬失败降级为放行，供**有意**拿生产库调试时使用。
    ///
    /// 不给这个开关，唯一的选择就是临时改代码 —— 那比显式放行更难查。
    /// </summary>
    public const string AllowSharedDataDirEnvVar = "WISHFULCLAW_ALLOW_SHARED_DATA_DIR";
}
