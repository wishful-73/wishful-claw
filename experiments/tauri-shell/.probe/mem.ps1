param(
  [Parameter(Mandatory = $true)][int]$RootPid,
  [string]$Label = ''
)

# 按进程树（父 -> 子）统计 RSS，覆盖 WebView2 的 browser/GPU/renderer/utility 进程
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize
$byParent = @{}
foreach ($p in $all) {
  if (-not $byParent.ContainsKey([int]$p.ParentProcessId)) { $byParent[[int]$p.ParentProcessId] = @() }
  $byParent[[int]$p.ParentProcessId] += $p
}

$tree = New-Object System.Collections.ArrayList
$queue = New-Object System.Collections.Queue
$queue.Enqueue($RootPid)
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  foreach ($p in $all) {
    if ([int]$p.ProcessId -eq $cur) { [void]$tree.Add($p) }
  }
  if ($byParent.ContainsKey($cur)) {
    foreach ($c in $byParent[$cur]) { $queue.Enqueue([int]$c.ProcessId) }
  }
}

$sum = ($tree | Measure-Object -Property WorkingSetSize -Sum).Sum
$priv = 0
foreach ($t in $tree) {
  $pp = Get-Process -Id $t.ProcessId -ErrorAction SilentlyContinue
  if ($pp) { $priv += $pp.PrivateMemorySize64 }
}

Write-Output "== $Label =="
$tree | Sort-Object Name | ForEach-Object {
  "{0,-22} pid={1,-6} rss={2,8:N1} MB" -f $_.Name, $_.ProcessId, ($_.WorkingSetSize / 1MB)
}
Write-Output ("TOTAL RSS = {0:N1} MB over {1} processes; PRIVATE = {2:N1} MB" -f ($sum / 1MB), $tree.Count, ($priv / 1MB))
