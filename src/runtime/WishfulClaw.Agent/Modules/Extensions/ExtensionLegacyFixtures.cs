using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Modules.Extensions;

/// <summary>
/// Partial of ExtensionManifestStore — T-534：清掉 T-297 遗留的验证靶子。
///
/// 从 <c>ExtensionStateStore.cs</c> 拆出来：那文件已经贴着 500 行，而这里的逻辑只跟
/// 「目录里有一个我们当年手装的旧靶子」有关，不碰账目形状、不碰清单解析。
/// </summary>
public static partial class ExtensionManifestStore
{
    /// <summary>
    /// T-534：T-297 那一轮做真机验收时手装的靶子（各自的清单里就写着「真机验证用」「回归用」）。
    /// 它们不在任何市场账上（<c>extensions/package.json</c> 的 dependencies 里没有），
    /// 也不是用户自己装的，却在「设置 → 插件 → 自定义扩展」里躺着 —— 用户看不出这是哪来的，
    /// 而 <c>dsh-todo</c> 那条还开着，会让 agent 看到两套待办工具。
    ///
    /// 白名单只放这四个，**不许按 description 或路径猜** —— 猜错就删了用户自己的插件。
    /// </summary>
    private static readonly HashSet<string> LegacyFixtureIds = new(StringComparer.Ordinal)
    {
        "dsh-fs",
        "dsh-todo",
        "http-legacy",
        "demo-panel"
    };

    /// <summary>
    /// 把旧验证靶子移进 <c>extensions/.trash/&lt;日期&gt;/</c>（不硬删，想捞还能捞）。
    /// 移走后账里的残条由 <see cref="ListExtensionsCore"/> 末尾的 seen 回收自动摘掉。
    /// </summary>
    private static bool TryQuarantineLegacyFixture(string id, string directory)
    {
        if (!LegacyFixtureIds.Contains(id))
        {
            return false;
        }

        try
        {
            var trash = Path.Combine(ExtensionsDirectory(), ".trash", DateTime.UtcNow.ToString("yyyyMMdd"));
            Directory.CreateDirectory(trash);
            var target = Path.Combine(trash, id);
            if (Directory.Exists(target))
            {
                Directory.Delete(target, recursive: true);
            }

            Directory.Move(directory, target);
            WorkerLog.Info($"extension quarantined id={id} 旧验证靶子已移进 .trash（T-534）");
            return true;
        }
        catch (Exception ex)
        {
            // 移不动就照旧返回 —— 用户至少还能在设置里手动关掉它，不能因此整页列不出来。
            WorkerLog.Warn($"extension quarantine failed id={id} error={ex.GetType().Name}: {ex.Message}");
            return false;
        }
    }
}
