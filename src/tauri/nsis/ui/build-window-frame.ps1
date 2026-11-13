# Compiles the installer window-frame helper (window-frame.dll).
#
# The NSIS custom installer UI is painted by this DLL: it strips the native
# title bar, applies DWM rounded corners / shadow, draws the progress track and
# reports extract failures. NSIS is 32-bit, so the DLL must be 32-bit too.
#
# Requires Visual Studio C++ Build Tools with the x86/x64 toolset.
#
#   powershell -ExecutionPolicy Bypass -File src/tauri/nsis/ui/build-window-frame.ps1
#   powershell ... -Force     # rebuild even when the DLL is up to date

[CmdletBinding()]
param(
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$uiRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$source = Join-Path $uiRoot 'window-frame.cpp'
$buildDir = Join-Path $uiRoot 'build'
$library = Join-Path $buildDir 'window-frame.dll'
$object = Join-Path $buildDir 'window-frame.obj'
$import = Join-Path $buildDir 'window-frame.lib'

if (-not (Test-Path -LiteralPath $source)) {
    throw "Missing source: $source"
}

# Skip when the DLL is already newer than its source.
if (-not $Force -and (Test-Path -LiteralPath $library)) {
    $dllTime = (Get-Item -LiteralPath $library).LastWriteTimeUtc
    $srcTime = (Get-Item -LiteralPath $source).LastWriteTimeUtc
    # Any helper header would also invalidate the build.
    $newestHeader = Get-ChildItem -LiteralPath $uiRoot -Filter '*.h' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
    if ($newestHeader -and $newestHeader.LastWriteTimeUtc -gt $dllTime) {
        $srcTime = $newestHeader.LastWriteTimeUtc
    }
    if ($srcTime -le $dllTime) {
        Write-Host "window-frame.dll is up to date: $library"
        Write-Output $library
        return
    }
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) {
    throw 'Visual Studio Installer (vswhere.exe) not found. Install Visual Studio C++ Build Tools.'
}

$visualStudio = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $visualStudio) {
    throw 'Visual Studio C++ Build Tools (x86/x64 toolset) are missing.'
}

$vcvars = Join-Path $visualStudio 'VC/Auxiliary/Build/vcvars32.bat'
if (-not (Test-Path -LiteralPath $vcvars)) {
    throw "vcvars32.bat not found under: $visualStudio"
}

New-Item -ItemType Directory -Force -Path $buildDir | Out-Null

# /MT keeps the helper free of CRT redistributable requirements.
# Order matters: the source file must precede /link, otherwise cl treats it as
# a linker input and reports "missing source filename".
$compile = 'cl /nologo /LD /MT /O1 /W4 /WX /EHsc "{0}" /Fo"{1}" /link /OUT:"{2}" /IMPLIB:"{3}" user32.lib comctl32.lib dwmapi.lib gdiplus.lib ole32.lib shell32.lib uuid.lib advapi32.lib' -f `
    $source, $object, $library, $import

$lines = @(
    '@echo off',
    ('call "{0}" >nul' -f $vcvars),
    'if errorlevel 1 exit /b %errorlevel%',
    $compile
)

$script = Join-Path $buildDir 'compile-window-frame.cmd'
[IO.File]::WriteAllLines($script, $lines, [Text.Encoding]::Default)

& cmd.exe /c $script
if ($LASTEXITCODE -ne 0) {
    throw "window-frame.dll compilation failed with exit code $LASTEXITCODE"
}
if (-not (Test-Path -LiteralPath $library)) {
    throw "Compilation reported success but produced no DLL: $library"
}

$size = (Get-Item -LiteralPath $library).Length
Write-Host "Built window-frame.dll ($size bytes)"
Write-Output $library
