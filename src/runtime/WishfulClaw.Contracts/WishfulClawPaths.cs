namespace WishfulClaw.Contracts;

public static class WishfulClawPaths
{
    /// <summary>
    /// 正式版（打包版）的数据目录名（T-168）。
    ///
    /// 与 <see cref="DevDataDirName"/> **物理隔离**：两套壳指向同一个目录时，DDL 迁移
    /// 会改写真实会话库，日志、缓存、WAL 也会互相踩。
    /// </summary>
    public const string DataDirName = ".wishful-claw";

    /// <summary>dev / 测试实例的全局数据目录名（T-051）。与 <see cref="DataDirName"/> 物理隔离。</summary>
    public const string DevDataDirName = ".wishful-claw-dev";

    /// <summary>
    /// 数据目录的公共前缀 —— 守卫拿它认定「这是生产库」：
    /// 任何带这个前缀、但**不是 <see cref="DevDataDirName"/>** 的目录，一律不归非 prod 实例用。
    /// 同前缀的邻居可能是别的产品线，也可能是本产品改名前的老目录，里面都是真实会话库。
    /// </summary>
    public const string DataDirNamePrefix = ".wishful-";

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
