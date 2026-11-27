# Generates the installer brand artwork used by the custom NSIS UI.
#
# T-322: layout and artwork follow deepseek-harness (apps/desktop/installer/assets/brand.png)
# -- one 600x196 block holding the mark, the wordmark and the tagline, instead of a 600x56
# strip of just the mark. The taller block is what gives the page its vertical rhythm.
#
# Sharpness: the wordmark IS baked into these bitmaps, but every draw is done on the 2x canvas
# and NSD_SetStretchedImage always consumes brand-2x.bmp, so Windows only ever downscales
# (1200 -> 900 at 150%). Downscaling a 2x raster stays crisp; upscaling a 1x raster is what
# used to look soft (T-318).
#
# Pure ASCII on purpose: Windows PowerShell 5.1 reads a BOM-less UTF-8 script as GBK,
# which corrupts CJK literals and breaks quote pairing. The copy comes from branding-text.json.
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
$textPath = Join-Path $here '..\branding\branding-text.json'

if (-not (Test-Path -LiteralPath $logoPath)) {
    throw "Missing product logo: $logoPath"
}
if (-not (Test-Path -LiteralPath $textPath)) {
    throw "Missing branding copy: $textPath"
}
New-Item -ItemType Directory -Force -Path $assets | Out-Null

# The JSON carries the CJK copy so this script can stay ASCII.
$copy = Get-Content -LiteralPath $textPath -Raw -Encoding UTF8 | ConvertFrom-Json
$wordmark = [string]$copy.headerTitle
# T-325: the tagline is NOT baked in any more. Every installer page carries its own line
# (ui-strings.nsh INSTALLER_TAGLINE_*), drawn by GDI as a real label, so welcome / progress /
# finish stop reading as three copies of the same screen. The block height stays 196 because
# the tagline label sits in the space the bitmap used to paint.

# Drawing the same Image four times keeps one decoded copy for the whole run.
$script:logo = [System.Drawing.Image]::FromFile((Resolve-Path -LiteralPath $logoPath).Path)

# Logical geometry of the 600x158 block, before the 2x multiplier.
# T-325: the block stops at the wordmark. Anything drawn under it would be invisible: the
# bitmap is handed to a stock SS_BITMAP static that covers the whole rect, and a sibling
# label placed inside that rect is painted but never seen (proven by moving the label at
# runtime). So the per-page tagline lives in a label BELOW the block, not inside it.
$BlockWidth = 600
$BlockHeight = 158
$MarkSize = 88
$MarkTop = 26
$TitleTop = 124
$TitleHeight = 30
$TitlePx = 22

$LightBg = [System.Drawing.Color]::White
$DarkBg = [System.Drawing.Color]::FromArgb(21, 21, 23)
$LightInk = [System.Drawing.Color]::FromArgb(27, 30, 36)
$DarkInk = [System.Drawing.Color]::FromArgb(245, 246, 247)
$LightMuted = [System.Drawing.Color]::FromArgb(107, 114, 128)
$DarkMuted = [System.Drawing.Color]::FromArgb(161, 161, 170)

function New-Canvas([int]$width, [int]$height) {
    # 24bpp has no alpha channel: makensis and NsDialogs both reject 32bpp bitmaps.
    return New-Object System.Drawing.Bitmap $width, $height, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
}

function Get-Graphics([System.Drawing.Bitmap]$bitmap) {
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    # Grayscale antialiasing, not ClearType: subpixel edges survive the later downscale as
    # coloured fringes.
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    # The mark is downscaled from 256px; without bicubic the gradient edges get jagged.
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    return $g
}

function Add-CenteredText(
    [System.Drawing.Graphics]$g,
    [string]$text,
    [single]$scale,
    [single]$top,
    [single]$height,
    [single]$px,
    [System.Drawing.FontStyle]$style,
    [System.Drawing.Color]$colour
) {
    $font = New-Object System.Drawing.Font 'Microsoft YaHei UI', ($px * $scale), $style, ([System.Drawing.GraphicsUnit]::Pixel)
    $brush = New-Object System.Drawing.SolidBrush $colour
    $format = New-Object System.Drawing.StringFormat
    $format.Alignment = [System.Drawing.StringAlignment]::Center
    $format.LineAlignment = [System.Drawing.StringAlignment]::Center
    $rect = New-Object System.Drawing.RectangleF 0, ($top * $scale), ($BlockWidth * $scale), ($height * $scale)
    $g.DrawString($text, $font, $brush, $rect, $format)
    $brush.Dispose()
    $font.Dispose()
    $format.Dispose()
}

function Save-Brand(
    [string]$fileName,
    [single]$scale,
    [bool]$dark
) {
    $bitmap = New-Canvas ([int]($BlockWidth * $scale)) ([int]($BlockHeight * $scale))
    $g = Get-Graphics $bitmap
    $g.Clear($(if ($dark) { $DarkBg } else { $LightBg }))

    $mark = $MarkSize * $scale
    $box = New-Object System.Drawing.RectangleF (($BlockWidth * $scale - $mark) / 2), ($MarkTop * $scale), $mark, $mark
    $g.DrawImage($script:logo, $box)

    Add-CenteredText $g $wordmark $scale $TitleTop $TitleHeight $TitlePx ([System.Drawing.FontStyle]::Bold) `
        $(if ($dark) { $DarkInk } else { $LightInk })

    $g.Dispose()
    $out = Join-Path $assets $fileName
    $width = $bitmap.Width
    $height = $bitmap.Height
    $bitmap.Save($out, [System.Drawing.Imaging.ImageFormat]::Bmp)
    $bitmap.Dispose()
    Write-Host ("  {0}  {1}x{2}" -f $fileName, $width, $height)
    return $out
}

Write-Host 'Generating installer brand bitmaps:'
[void](Save-Brand 'brand.bmp' 1 $false)
[void](Save-Brand 'brand-2x.bmp' 2 $false)
[void](Save-Brand 'brand-dark.bmp' 1 $true)
[void](Save-Brand 'brand-dark-2x.bmp' 2 $true)
$script:logo.Dispose()
Write-Host ("Done: " + $assets)
