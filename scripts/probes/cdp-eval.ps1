# CDP 求值小工具：连上渲染进程，执行一段 JS，打印结果。
# 用法: powershell -File cdp-eval.ps1 -Port 9334 -Expression "1+1"
param(
    [int]$Port = 9334,
    [Parameter(Mandatory = $true)][string]$Expression,
    [int]$WaitMs = 3000
)

$ErrorActionPreference = 'Stop'

$targets = Invoke-RestMethod "http://127.0.0.1:$Port/json" -TimeoutSec 10
$page = $targets | Where-Object { $_.type -eq 'page' } | Select-Object -First 1
if (-not $page) { throw "CDP :$Port 上没找到 page 目标" }

$ws = New-Object System.Net.WebSockets.ClientWebSocket
$ct = [System.Threading.CancellationToken]::None
$ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, $ct).Wait(10000) | Out-Null

$payload = @{
    id     = 1
    method = 'Runtime.evaluate'
    params = @{
        expression    = $Expression
        returnByValue = $true
        awaitPromise  = $true
    }
} | ConvertTo-Json -Depth 8 -Compress

$bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
$ws.SendAsync((New-Object System.ArraySegment[byte] -ArgumentList @(,$bytes)), [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $ct).Wait(10000) | Out-Null

# 读到 id=1 的那条回复为止（中间可能夹着别的事件）
$deadline = (Get-Date).AddMilliseconds($WaitMs)
$buffer = New-Object byte[] 262144
$sb = New-Object System.Text.StringBuilder
$result = $null

while ((Get-Date) -lt $deadline) {
    $seg = New-Object System.ArraySegment[byte] -ArgumentList @(,$buffer)
    $task = $ws.ReceiveAsync($seg, $ct)
    if (-not $task.Wait($WaitMs)) { break }
    $count = $task.Result.Count
    if ($count -le 0) { break }
    [void]$sb.Append([System.Text.Encoding]::UTF8.GetString($buffer, 0, $count))

    $text = $sb.ToString()
    # 逐条切 JSON（CDP 消息不会嵌套花括号到无法按行切的程度，这里按完整性尝试）
    foreach ($candidate in ($text -split "(?<=\})\s*(?=\{)")) {
        try {
            $obj = $candidate | ConvertFrom-Json
        } catch { continue }
        if ($obj.id -eq 1) { $result = $obj; break }
    }
    if ($result) { break }
}

$ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait(2000) | Out-Null

if (-not $result) { Write-Host "NO_RESULT"; exit 1 }

if ($result.result.exceptionDetails) {
    Write-Host "EXCEPTION:"
    $result.result.exceptionDetails | ConvertTo-Json -Depth 6
    exit 2
}

$val = $result.result.result.value
if ($null -eq $val) {
    $result.result.result | ConvertTo-Json -Depth 6
} elseif ($val -is [string]) {
    Write-Host $val
} else {
    $val | ConvertTo-Json -Depth 8
}
