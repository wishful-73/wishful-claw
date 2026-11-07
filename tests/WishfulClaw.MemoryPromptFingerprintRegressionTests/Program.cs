// T-142（主仓 S-314）回归：热记忆改了必须读得到。
//
// 病根在 SystemPromptCache.ComputeKey —— 注释早就写着「MEMORY.md mtime rides along
// so memory hot-writes rebuild on the next session too」，但 key 里从来没有它。
// 那句话从来没成立过：改完 MEMORY.md，下一轮仍然命中旧缓存，系统提示里是过期快照。
//
// 这里钉四件事：
//   ① ResolveScope 三个分支逐字正确（拼提示和算 key 共用同一份判定）
//   ② MEMORY.md 内容/时间戳变了 ⇒ cacheKey 必须变（本次缺陷的正面判据）
//   ③ 记忆没变 ⇒ cacheKey 必须稳定（不能为了 ② 把命中率搞没）
//   ④ 不同 scope 不许互相污染
//
// 注意：这里**不**验证「指针模式」。本仓仍是全文注入，指针化是主仓 S-313 §6.6 的形态，
// 属于另一个决策，不在本条范围内。

using System.Text;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure.Storage;
using WishfulClaw.Workspace.Memory;

var failures = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok) Console.WriteLine($"  ok   {name}");
    else
    {
        failures++;
        Console.WriteLine($"  FAIL {name}{(detail is null ? "" : $"  <- {detail}")}");
    }
}

// 全程用一个临时数据目录，绝不碰真实库（T-051 口径）。
var sandboxRoot = Path.Combine(Path.GetTempPath(), $"t142-{Guid.NewGuid():N}");
Environment.SetEnvironmentVariable("WISHFULCLAW_DATA_DIR", sandboxRoot);
Environment.SetEnvironmentVariable("WISHFULCLAW_INSTANCE_KIND", "test");

try
{
    // ── ① ResolveScope 三分支 ──
    Check(
        "ResolveScope: SSH 优先，且 projectId 胜过 sshConnectionId",
        MemoryPathResolver.ResolveScope("ssh-1", "proj-9", @"C:\work") == "project:ssh:proj-9");

    Check(
        "ResolveScope: SSH 无 projectId 时回落到 sshConnectionId",
        MemoryPathResolver.ResolveScope("ssh-1", null, @"C:\work") == "project:ssh:ssh-1");

    Check(
        "ResolveScope: 本地项目用 workingFolder",
        MemoryPathResolver.ResolveScope(null, null, @"C:\work") == @"project:C:\work");

    Check(
        "ResolveScope: 都没有时是 global",
        MemoryPathResolver.ResolveScope(null, null, null) == "global");

    Check(
        "ResolveScope: 空白字符串视同未提供",
        MemoryPathResolver.ResolveScope("  ", "  ", "  ") == "global");

    // ── ② / ③ MEMORY.md mtime 进 key ──
    const string workingFolder = @"C:\t142-project";
    var scope = MemoryPathResolver.ResolveScope(null, null, workingFolder);
    var memoryPath = MemoryPathResolver.GetMemoryFilePath(scope);
    Directory.CreateDirectory(Path.GetDirectoryName(memoryPath)!);

    File.WriteAllText(memoryPath, "# 记忆\n\n第一条。\n", new UTF8Encoding(false));
    var keyBefore = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null);

    // ③ 内容与时间戳都没变 ⇒ key 必须稳定
    var keyAgain = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null);
    Check("记忆未变时 cacheKey 稳定（命中率不被破坏）", keyBefore == keyAgain, $"{keyBefore} vs {keyAgain}");

    // ② 改内容 + 推进时间戳 ⇒ key 必须变
    File.WriteAllText(memoryPath, "# 记忆\n\n第二条（改过了）。\n", new UTF8Encoding(false));
    File.SetLastWriteTimeUtc(memoryPath, DateTime.UtcNow.AddMinutes(5));
    var keyAfter = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null);
    Check("改了 MEMORY.md 后 cacheKey 必须变（本条缺陷的正面判据）", keyBefore != keyAfter, $"前后相同：{keyBefore}");

    // ② 反向：只动时间戳、内容不变，key 也要变（mtime 确实进了 key）
    File.SetLastWriteTimeUtc(memoryPath, DateTime.UtcNow.AddMinutes(10));
    var keyAfterTouch = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null);
    Check("仅 mtime 变化也进 key（证明指纹不是靠内容猜的）", keyAfter != keyAfterTouch);

    // ── ④ 不同 scope 不互相污染 ──
    var otherFolder = @"C:\t142-other";
    var otherScope = MemoryPathResolver.ResolveScope(null, null, otherFolder);
    var otherMemory = MemoryPathResolver.GetMemoryFilePath(otherScope);
    Directory.CreateDirectory(Path.GetDirectoryName(otherMemory)!);
    File.WriteAllText(otherMemory, "另一份记忆。\n", new UTF8Encoding(false));

    var keyOther = SystemPromptCache.ComputeKey(
        "persona-1", otherFolder, "zh", "rules", null, null);
    Check("不同 workingFolder 的 key 不同（scope 参与指纹）", keyAfterTouch != keyOther);

    // ── 回归：GetOrBuild 真的会重建成新内容 ──
    var builtKey = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null);
    SystemPromptCache.Invalidate(builtKey);
    var built = SystemPromptCache.GetOrBuild(builtKey, () => File.ReadAllText(memoryPath));
    Check("重建后的提示带上的是最新记忆内容", built.Contains("第二条"), built.Trim());
}
finally
{
    try { Directory.Delete(sandboxRoot, recursive: true); } catch { /* 清理失败不影响结论 */ }
}

Console.WriteLine(failures == 0 ? "\nT-142 全部通过" : $"\nT-142 失败 {failures} 项");
return failures == 0 ? 0 : 1;
