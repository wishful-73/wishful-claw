# Generates the installer brand artwork used by the custom NSIS UI.
#
# The custom pages (src/tauri/nsis/ui/pages.nsh) paint a 600x56 brand strip and
# load it from $PLUGINSDIR\brand.bmp or brand-dark.bmp, with the -2x variants used
# when the system DPI exceeds 96. NSD_SetStretchedImage only accepts bitmaps, so the
# output here is BMP rather than PNG.
#
# The strip holds the product mark ONLY. The wordmark and tagline used to be drawn
# into these bitmaps and always came out soft: a bitmap has one pixel grid, so at
# 125/150/175% Windows resamples the baked-in glyphs. Text now lives in real static
# labels (ui-pages.nsh) and is rasterised by GDI at the live DPI, which is sharp at
# every scale.
#
# Pure ASCII on purpose: Windows PowerShell 5.1 reads a BOM-less UTF-8 script as GBK,
# which corrupts CJK literals and breaks quote pairing.
#
# Usage (from repo root):
#   powershell -ExecutionPolicy Bypass -File src/tauri/nsis/ui/make-ui-assets.ps1
#
# Output: src/tauri/nsis/ui/assets/{brand,brand-2x,brand-dark,brand-dark-2x}.bmp

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

Add-Type -Namespace Win32 -Name Dpi -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
'@
[void][Win32.Dpi]::SetProcessDPIAware()

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$assets = Join-Path $here 'assets'
# The real product mark, not a drawn stand-in: the 256px frame of the app icon.
$logoPath = Join-Path $here '..\..\..\host\assets\icon-256.png'

if (-not (Test-Path -LiteralPath $logoPath)) {
    throw "Missing product logo: $logoPath"
}
New-Item -ItemType Directory -Force -Path $assets | Out-Null

# Drawing the same Image four times keeps one decoded copy for the whole run.
$script:logo = [System.Drawing.Image]::FromFile((Resolve-Path -LiteralPath $logoPath).Path)

# Light theme canvas matches the window background painted by InstallerControlColors.
$LightBg = [System.Drawing.Color]::White
$DarkBg = [System.Drawing.Color]::FromArgb(21, 21, 23)

function New-Canvas([int]$width, [int]$height) {
    # 24bpp has no alpha channel: makensis and NsDialogs both reject 32bpp bitmaps.
    return New-Object System.Drawing.Bitmap $width, $height, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
}

function Get-Graphics([System.Drawing.Bitmap]$bitmap) {
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    # The mark is downscaled from 256px; without bicubic the gradient edges get jagged.
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    return $g
}

# Draws the product mark at the requested size. The mark is the app icon: a rounded
# gradient square, so it must not be re-drawn as a letter inside a coloured block.
function Add-BrandMark(
    [System.Drawing.Graphics]$g,
    [single]$x,
    [single]$y,
    [single]$size
) {
    $box = New-Object System.Drawing.RectangleF $x, $y, $size, $size
    $g.DrawImage($script:logo, $box)
}

# Draws the centreed brand strip: the mark only, no baked-in text.
function Save-Brand(
    [string]$fileName,
    [single]$scale,
    [bool]$dark
) {
    $w = [int](600 * $scale)
    $mark = 56 * $scale
    $h = [int]$mark
    $bitmap = New-Canvas $w $h
    $g = Get-Graphics $bitmap
    $g.Clear($(if ($dark) { $DarkBg } else { $LightBg }))

    Add-BrandMark $g (($w - $mark) / 2) 0 $mark

    $g.Dispose()
    $out = Join-Path $assets $fileName
    $bitmap.Save($out, [System.Drawing.Imaging.ImageFormat]::Bmp)
    $bitmap.Dispose()
    Write-Host ("  {0}  {1}x{2}" -f $fileName, $w, $h)
    return $out
}

Write-Host 'Generating installer brand bitmaps:'
[void](Save-Brand 'brand.bmp' 1 $false)
[void](Save-Brand 'brand-2x.bmp' 2 $false)
[void](Save-Brand 'brand-dark.bmp' 1 $true)
[void](Save-Brand 'brand-dark-2x.bmp' 2 $true)
$script:logo.Dispose()
Write-Host ("Done: " + $assets)
