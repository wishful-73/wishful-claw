# Generates the installer brand artwork used by the custom NSIS UI.
#
# The custom pages (src/tauri/nsis/ui/pages.nsh) paint a 600x196 brand strip and
# load it from $PLUGINSDIR\brand.bmp or brand-dark.bmp, with the -2x variants used
# when the system DPI exceeds 96. NSD_SetStretchedImage only accepts bitmaps, so the
# output here is BMP rather than PNG.
#
# Pure ASCII on purpose: Windows PowerShell 5.1 reads a BOM-less UTF-8 script as GBK,
# which corrupts CJK literals and breaks quote pairing. All Chinese copy is loaded
# from branding-text.json with an explicit -Encoding UTF8.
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
$textPath = Join-Path $here '..\branding\branding-text.json'
# The real product mark, not a drawn stand-in: the 256px frame of the app icon.
$logoPath = Join-Path $here '..\..\..\host\assets\icon-256.png'

if (-not (Test-Path -LiteralPath $textPath)) {
    throw "Missing branding copy: $textPath"
}
if (-not (Test-Path -LiteralPath $logoPath)) {
    throw "Missing product logo: $logoPath"
}
$text = Get-Content $textPath -Encoding UTF8 -Raw | ConvertFrom-Json
New-Item -ItemType Directory -Force -Path $assets | Out-Null

# Drawing the same Image four times keeps one decoded copy for the whole run.
$script:logo = [System.Drawing.Image]::FromFile((Resolve-Path -LiteralPath $logoPath).Path)

$White = [System.Drawing.Color]::White
# Light theme canvas matches the window background painted by InstallerControlColors.
$LightBg = [System.Drawing.Color]::White
$DarkBg = [System.Drawing.Color]::FromArgb(21, 21, 23)
$Ink = [System.Drawing.Color]::FromArgb(27, 30, 36)
$Muted = [System.Drawing.Color]::FromArgb(107, 114, 128)
$MutedDark = [System.Drawing.Color]::FromArgb(154, 160, 171)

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
    # AntiAlias (not ClearType): greyscale coverage survives DPI scaling, ClearType bakes
    # RGB subpixel fringes into the pixels and the text gains blue/orange halos.
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias
    return $g
}

function New-Font([string]$name, [single]$size, [bool]$bold) {
    $style = if ($bold) { [System.Drawing.FontStyle]::Bold } else { [System.Drawing.FontStyle]::Regular }
    return New-Object System.Drawing.Font $name, $size, $style, ([System.Drawing.GraphicsUnit]::Pixel)
}

function New-Brush([System.Drawing.Color]$color) {
    return New-Object System.Drawing.SolidBrush $color
}

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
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

# Draws the centreed brand lockup: orange block, product name, tagline.
function Save-Brand(
    [string]$fileName,
    [single]$scale,
    [bool]$dark
) {
    $w = [int](600 * $scale)
    $h = [int](196 * $scale)
    $bitmap = New-Canvas $w $h
    $g = Get-Graphics $bitmap
    $g.Clear($(if ($dark) { $DarkBg } else { $LightBg }))

    $iconSize = 48 * $scale
    $iconX = ($w - $iconSize) / 2
    $iconY = 34 * $scale
    Add-BrandMark $g $iconX $iconY $iconSize

    $titleFont = New-Font 'Microsoft YaHei UI' (30 * $scale) $true
    $titleBrush = New-Brush $(if ($dark) { $White } else { $Ink })
    $titleBox = New-Object System.Drawing.RectangleF 0, (98 * $scale), $w, (40 * $scale)
    $center = New-Object System.Drawing.StringFormat
    $center.Alignment = [System.Drawing.StringAlignment]::Center
    $center.LineAlignment = [System.Drawing.StringAlignment]::Center
    $g.DrawString($text.headerTitle, $titleFont, $titleBrush, $titleBox, $center)

    $subFont = New-Font 'Microsoft YaHei UI' (13 * $scale) $false
    $subBrush = New-Brush $(if ($dark) { $MutedDark } else { $Muted })
    $subBox = New-Object System.Drawing.RectangleF 0, (142 * $scale), $w, (24 * $scale)
    $g.DrawString($text.sidebarSubtitle, $subFont, $subBrush, $subBox, $center)

    $center.Dispose()
    $titleFont.Dispose()
    $titleBrush.Dispose()
    $subFont.Dispose()
    $subBrush.Dispose()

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
