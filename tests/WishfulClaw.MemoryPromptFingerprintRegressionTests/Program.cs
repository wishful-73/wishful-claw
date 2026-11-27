// T-142（旧实现 S-314）+ T-142 补完（旧实现 S-313 §6.6）回归：热记忆改了必须读得到。
//
// 病根在 SystemPromptCache.ComputeKey —— 注释早就写着「MEMORY.md mtime rides along
// so memory hot-writes rebuild on the next session too」，但 key 里从来没有它。
// 那句话从来没成立过：改完 MEMORY.md，下一轮仍然命中旧缓存，系统提示里是过期快照。
//
// 这里钉五件事：
//   ① ResolveScope 三个分支逐字正确（拼提示和算 key 共用同一份判定）
//   ② 全文模式下 MEMORY.md 内容/时间戳变了 ⇒ cacheKey 必须变（原缺陷的正面判据）
//   ③ 记忆没变 ⇒ cacheKey 必须稳定（不能为了 ② 把命中率搞没）
//   ④ 不同 scope 不许互相污染
//   ⑤ 指针模式：提示里只有一行恒定路径 ⇒ mtime **不该**进 key，但两种模式必须各成键
//
// ⑤ 是 T-142 补完之后才成立的形态：默认改成指针注入，全文注入退为
// `memoryFullInjection: true` 的回退口子。上面 ②③ 的判据只在全文模式下有意义，
// 所以显式传参，不再依赖默认值 —— 否则开关一翻，测试会静默地验错模式。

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

    // ── ② / ③ MEMORY.md mtime 进 key（全文注入模式）──
    // 显式传 memoryFullInjection: true：这两条判据的前提是「提示里带记忆正文」。
    // 不传就落到默认的指针模式，mtime 按设计不进 key，测试会静默验错对象。
    const bool FULL = true;
    const string workingFolder = @"C:\t142-project";
    var scope = MemoryPathResolver.ResolveScope(null, null, workingFolder);
    var memoryPath = MemoryPathResolver.GetMemoryFilePath(scope);
    Directory.CreateDirectory(Path.GetDirectoryName(memoryPath)!);

    File.WriteAllText(memoryPath, "# 记忆\n\n第一条。\n", new UTF8Encoding(false));
    var keyBefore = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null,
        memoryFullInjection: FULL);

    // ③ 内容与时间戳都没变 ⇒ key 必须稳定
    var keyAgain = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null,
        memoryFullInjection: FULL);
    Check("记忆未变时 cacheKey 稳定（命中率不被破坏）", keyBefore == keyAgain, $"{keyBefore} vs {keyAgain}");

    // ② 改内容 + 推进时间戳 ⇒ key 必须变
    File.WriteAllText(memoryPath, "# 记忆\n\n第二条（改过了）。\n", new UTF8Encoding(false));
    File.SetLastWriteTimeUtc(memoryPath, DateTime.UtcNow.AddMinutes(5));
    var keyAfter = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null,
        memoryFullInjection: FULL);
    Check("改了 MEMORY.md 后 cacheKey 必须变（本条缺陷的正面判据）", keyBefore != keyAfter, $"前后相同：{keyBefore}");

    // ② 反向：只动时间戳、内容不变，key 也要变（mtime 确实进了 key）
    File.SetLastWriteTimeUtc(memoryPath, DateTime.UtcNow.AddMinutes(10));
    var keyAfterTouch = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null,
        memoryFullInjection: FULL);
    Check("仅 mtime 变化也进 key（证明指纹不是靠内容猜的）", keyAfter != keyAfterTouch);

    // ── ⑤ 指针模式：mtime 不进 key，但两种模式各成键 ──
    var ptrBefore = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null,
        memoryFullInjection: false);
    File.SetLastWriteTimeUtc(memoryPath, DateTime.UtcNow.AddMinutes(20));
    var ptrAfterTouch = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null,
        memoryFullInjection: false);
    Check(
        "指针模式下 mtime 不进 key（提示里没有记忆正文，重建前缀是纯亏）",
        ptrBefore == ptrAfterTouch,
        $"{ptrBefore} vs {ptrAfterTouch}");

    Check(
        "两种注入模式必须各成键（切开关后不许命中另一种模式的旧提示）",
        ptrBefore != keyAfterTouch,
        $"memptr 与 memfull 撞键：{ptrBefore}");
    // ── ⑤ 提示文本本身：指针模式绝不能把记忆正文带进去 ──
    // key 分叉只是「两种模式互不命中」，还要证明内容真的不同 ——
    // 否则两边各成键却塞同样的正文，等于花了两次缓存、省下 0 字节。
    var buildMemory = typeof(WishfulClaw.Persona.PromptBuilder)
        .GetMethod("BuildMemoryContext", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)!;

    string Render(bool full)
    {
        using var doc = System.Text.Json.JsonDocument.Parse(
            $$"""{"workingFolder":{{System.Text.Json.JsonSerializer.Serialize(workingFolder)}},"memoryFullInjection":{{(full ? "true" : "false")}}}""");
        return (string)buildMemory.Invoke(null, [doc.RootElement])!;
    }

    File.WriteAllText(memoryPath, "# 记忆\n\nMEMORY-SENTINEL-8823\n", new UTF8Encoding(false));

    var ptrPrompt = Render(false);
    var fullPrompt = Render(true);

    Check("指针模式的提示不含记忆正文", !ptrPrompt.Contains("MEMORY-SENTINEL-8823"), ptrPrompt.Trim());
    Check("指针模式给出记忆文件路径（agent 得能自己读）", ptrPrompt.Contains(memoryPath), ptrPrompt.Trim());
    Check("全文模式的提示确实带上了正文（回退口子真的可用）", fullPrompt.Contains("MEMORY-SENTINEL-8823"), fullPrompt.Trim());

    // 指针不是无条件的胜利：它有约 250 字节固定开销（4 行说明 + 路径）。
    // 记忆短到这个量级以下时，指针反而比全文长 —— 这条钉住边界，
    // 免得以后有人看到「指针更短」的断言就以为任何情况下都成立。
    Check(
        "短记忆下指针反而更长（约 250 字节固定开销的真实边界）",
        ptrPrompt.Length > fullPrompt.Length,
        $"ptr={ptrPrompt.Length} full={fullPrompt.Length}");

    // 真实 MEMORY.md 是几 KB 级，这才是指针化真正省的地方。
    var longMemory = "# 记忆\n\n" + string.Concat(Enumerable.Repeat("MEMORY-SENTINEL-8823 长记忆正文填充。\n", 120));
    File.WriteAllText(memoryPath, longMemory, new UTF8Encoding(false));
    var ptrLong = Render(false);
    var fullLong = Render(true);
    Check(
        "长记忆下指针显著更短（这才是默认改成指针的收益）",
        ptrLong.Length * 3 < fullLong.Length,
        $"ptr={ptrLong.Length} full={fullLong.Length}");

    // 截断预算不变：全文模式仍卡 6000 字符
    Check(
        "全文模式仍受 6000 字符预算约束（升级不能顺手把上限放开）",
        fullLong.Length <= 6000 + 400,
        $"full={fullLong.Length}");

    // ── ④ 不同 scope 不互相污染 ──
    var otherFolder = @"C:\t142-other";
    var otherScope = MemoryPathResolver.ResolveScope(null, null, otherFolder);
    var otherMemory = MemoryPathResolver.GetMemoryFilePath(otherScope);
    Directory.CreateDirectory(Path.GetDirectoryName(otherMemory)!);
    File.WriteAllText(otherMemory, "另一份记忆。\n", new UTF8Encoding(false));

    var keyOther = SystemPromptCache.ComputeKey(
        "persona-1", otherFolder, "zh", "rules", null, null,
        memoryFullInjection: FULL);
    Check("不同 workingFolder 的 key 不同（scope 参与指纹）", keyAfterTouch != keyOther);

    // ── 回归：GetOrBuild 真的会重建成新内容 ──
    var builtKey = SystemPromptCache.ComputeKey(
        "persona-1", workingFolder, "zh", "rules", null, null,
        memoryFullInjection: FULL);
    SystemPromptCache.Invalidate(builtKey);
    var built = SystemPromptCache.GetOrBuild(builtKey, () => File.ReadAllText(memoryPath));
    Check("重建后的提示带上的是最新记忆内容", built.Contains("MEMORY-SENTINEL-8823"), built.Trim());
}
finally
{
    try { Directory.Delete(sandboxRoot, recursive: true); } catch { /* 清理失败不影响结论 */ }
}

Console.WriteLine(failures == 0 ? "\nT-142 全部通过" : $"\nT-142 失败 {failures} 项");
return failures == 0 ? 0 : 1;
