/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Text;
using System.Text.Json.Serialization.Metadata;
using WishfulClaw.Contracts;
using WishfulClaw.Agent;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Worker;

// Configure AOT-safe JSON serialization
WorkerJsonHelper.ConfigureAotResolver(
    JsonTypeInfoResolver.Combine(
        WishfulClawJsonContext.Default,
        AgentRuntimeJsonContext.Default));

Console.OutputEncoding = Encoding.UTF8;

// T-575：账本里的 terminalId 失效过一次而事后无法判定是不是重启导致的。
// 启动时落一行指纹，重启前后一对比就清楚 —— 但只在 WARN 及以上记录不足以定位时才有用，
// 所以挂 Warn（默认档位），不靠用户去调日志等级。
WorkerLog.Warn(
    $"worker 启动：{WorkerStartup.DescribeStartedAt()}｜账本口径的 terminalId 只活在本进程内，" +
    "本进程重启后旧 id 一律 not found（T-575）");

// Register global exception handlers so crashes are logged before the process dies
AppDomain.CurrentDomain.UnhandledException += (_, e) =>
{
    var ex = e.ExceptionObject as Exception;
    try
    {
        WorkerLog.Error($"[FATAL] AppDomain.UnhandledException: {ex?.GetType().Name}: {ex?.Message} | StackTrace: {ex?.StackTrace}");
    }
    catch { /* logging itself failed, nothing more we can do */ }
};

TaskScheduler.UnobservedTaskException += (_, e) =>
{
    try
    {
        WorkerLog.Error($"[FATAL] TaskScheduler.UnobservedTaskException: {e.Exception.GetType().Name}: {e.Exception.Message} | StackTrace: {e.Exception.StackTrace}");
    }
    catch { }
    e.SetObserved(); // prevent process crash
};

try
{
    var endpoint = WorkerEndpoint.Parse(args);

    // T-040（2026-11-05）：会话缓存的后台清扫。
    //
    // 为什么需要独立定时器：`SessionConversationManager.Sweep` 挂在 `GetOrCreate` 里，
    // 而没有新消息进来时就永远不会被调用 —— 用户空闲 2 小时，那条会话照样占着几百 MB。
    // 「挂着不动时把内存还回去」这件事，只能由后台时钟驱动，不能指望下一次请求。
    //
    // 用 `System.Threading.Timer` 而不是把 await 塞进主循环：主循环是 IPC 读循环，
    // 任何阻塞都会拖慢所有工具调用。每 10 分钟扫一次 —— 阈值是 2 小时，粒度 10 分钟
    // 足够，扫描本身只是遍历一个通常个位数的字典。
    //
    // T-138（2026-11-07）：扫描周期跟着阈值走。原先写死 10 分钟，把阈值调到 5 秒后
    // 仍然要等 10 分钟才扫一次 —— 那样就算验出 `reason=idle` 也说明不了阈值本身对不对。
    // 取 `min(10 分钟, 阈值/4)`：默认 2 小时时仍是 10 分钟（行为不变）；
    // 阈值调小时扫描跟着变密，保证一次扫描周期内一定能命中。
    var sweepPeriod = SessionConversationManager.SweepPeriod;
    using var sessionCacheSweeper = new Timer(
        _ =>
        {
            try
            {
                SessionConversationManager.SweepIdle();
            }
            catch (Exception ex)
            {
                WorkerLog.Warn($"session cache sweep failed: {ex.GetType().Name}: {ex.Message}");
            }
        },
        null,
        sweepPeriod,
        sweepPeriod);

    // T-101：spill 落盘目录的保留期清理。
    //
    // SpillStore 只写不删，一次超过内联上限的工具输出就在 spill/session-*/ 留下一个文件，
    // 全仓没有任何回收入口 —— 实测数据目录里 spill/ 已积到 213 MB（整库 1.75 GB 的 12%）。
    // 按 mtime 老化而不是按体积淘汰：体积淘汰会误删活跃会话刚写下的取回目标。
    // 保留期 30 天，放在启动时扫一次：清理只是遍历目录，失败也只记警告，
    // 绝不能让一次 IO 异常挡住 worker 起来。
    try
    {
        var pruned = SpillMaintenance.Prune(TimeSpan.FromDays(30));
        if (!pruned.IsEmpty)
            WorkerLog.Info(pruned.ToString());
    }
    catch (Exception ex)
    {
        WorkerLog.Warn($"spill prune failed: {ex.GetType().Name}: {ex.Message}");
    }

    await WorkerHost.CreateDefault(endpoint).RunAsync();
    return 0;
}
catch (Exception ex)
{
    WorkerLog.Error($"[FATAL] Program.Main uncaught: {ex.GetType().Name}: {ex.Message} | StackTrace: {ex.StackTrace}");
    return 1;
}
