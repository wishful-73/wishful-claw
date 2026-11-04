param(
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$DelaySeconds = 0
)

if ($DelaySeconds -gt 0) { Start-Sleep -Seconds $DelaySeconds }

$p = Get-Process -Name 'tauri-shell-probe' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $p) { Write-Error 'probe process not running'; exit 1 }
Write-Output "pid=$($p.Id) hwnd=$($p.MainWindowHandle)"
& (Join-Path $PSScriptRoot 'shot.ps1') -Hwnd $p.MainWindowHandle -Out $Out
