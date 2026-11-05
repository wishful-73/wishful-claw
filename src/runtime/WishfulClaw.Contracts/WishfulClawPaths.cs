namespace WishfulClaw.Contracts;

public static class WishfulClawPaths
{
    public const string DataDirName = ".wishful-claw";

    /// <summary>dev / 测试实例的全局数据目录名（T-051）。与 <see cref="DataDirName"/> 物理隔离。</summary>
    public const string DevDataDirName = ".wishful-claw-dev";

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
