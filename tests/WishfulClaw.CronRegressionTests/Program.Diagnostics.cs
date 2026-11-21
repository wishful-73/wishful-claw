// T-455 诊断点：异常日志不许依赖本地化资源。
//
// 起因是 dev 日志里那两行 —— `DbCronTools.List failed: ObjectDisposed_Generic` 和
// `ObjectDisposed_ObjectName_Name, SQLitePCL.sqlite3`。这不是人话，是资源键：AOT 打包
// 把 CoreLib 的本地化资源裁掉了，ex.Message 就退化成键名。这个套件把「日志里必须有
// 类型名、内部异常链、堆栈」钉住，免得下次又有人只打一个 Message 就当地基。
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.CronRegressionTests;

internal static partial class Program
{
    private static void RunDiagnosticsSuite()
    {
        var originalError = Console.Error;
        var captured = new StringWriter();
        string output;
        try
        {
            Console.SetError(captured);
            WorkerLog.ErrorException(
                "probe failed",
                new InvalidOperationException(
                    "outer",
                    new ObjectDisposedException("SQLitePCL.sqlite3")));
        }
        finally
        {
            Console.SetError(originalError);
            output = captured.ToString();
        }

        Assert(output.Contains("probe failed", StringComparison.Ordinal),
            "exception log keeps the caller-supplied context");
        Assert(output.Contains("type=System.InvalidOperationException", StringComparison.Ordinal),
            "exception log prints the concrete exception type");
        Assert(output.Contains("innerMessage=", StringComparison.Ordinal),
            "exception log walks the inner-exception chain");
        Assert(output.Contains("SQLitePCL.sqlite3", StringComparison.Ordinal),
            "exception log keeps the object name that says which native handle died");
        Assert(output.Contains("stack:", StringComparison.Ordinal),
            "exception log always prints a stack slot, even when the stack trace is missing");

        // 资源键要显式标出来 —— 否则排障时会把它当成人话读。
        // 注意别拿 ObjectDisposedException 来测这一条：dev 进程里资源是完整的，它的
        // Message 是正常英文，只有 AOT 包裁掉资源后才会退化成键。所以这里直接把
        // 「消息本来就是键」这个形态喂进去，测的才是标记逻辑本身。
        var beforeKeyCases = Console.Error;
        var keyCaptured = new StringWriter();
        string keyOutput;
        string sentenceOutput;
        try
        {
            Console.SetError(keyCaptured);
            WorkerLog.ErrorException("probe failed", new InvalidOperationException("ObjectDisposed_Generic"));
        }
        finally
        {
            Console.SetError(beforeKeyCases);
            keyOutput = keyCaptured.ToString();
        }

        Assert(keyOutput.Contains("[resource-key] ObjectDisposed_Generic", StringComparison.Ordinal),
            "exception log flags messages that are really resource keys");

        var beforeSentenceCases = Console.Error;
        var sentenceCaptured = new StringWriter();
        try
        {
            Console.SetError(sentenceCaptured);
            WorkerLog.ErrorException("probe failed", new InvalidOperationException("connection is closed"));
        }
        finally
        {
            Console.SetError(beforeSentenceCases);
            sentenceOutput = sentenceCaptured.ToString();
        }

        Assert(!sentenceOutput.Contains("[resource-key]", StringComparison.Ordinal),
            "exception log leaves ordinary sentences alone");
    }
}
