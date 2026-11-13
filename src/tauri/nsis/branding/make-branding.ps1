# Generates the installer branding bitmaps (T-310, redrawn in T-314).
#
# Why PowerShell instead of node: NSIS only accepts 24-bit uncompressed BMP, and we need
# Chinese text drawn with anti-aliasing. Hand-writing a BMP in node can only do flat colour
# blocks. System.Drawing ships with Windows, so this needs zero npm dependencies.
#
# Why the copy lives in branding-text.json: Windows PowerShell 5.1 reads a BOM-less UTF-8
# script as GBK, which mangles every CJK character and breaks quote pairing. This file stays
# pure ASCII; all Chinese text is loaded from JSON with an explicit -Encoding UTF8.
#
# Usage (from repo root):
#   powershell -ExecutionPolicy Bypass -File src/tauri/nsis/branding/make-branding.ps1
#
# Output: header.bmp (150x57, MUI_HEADERIMAGE_BITMAP), sidebar.bmp (164x314, finish page).
#
# Sizes are MUI2 hard requirements: header 150x57, welcome/finish 164x314.
# Colours: brand #EA580C, ink #1B1E24, muted #6B7280, border #E4E7EC.
#
# T-314 lessons (why the first pass looked fuzzy):
#   1. A DPI-unaware host lets System.Drawing scale glyphs by the system factor while the
#      canvas stays 150x57, so text landed at fractional offsets and every edge blurred.
#      Declare DPI awareness first, then draw in whole physical pixels.
#   2. AntiAliasGridFit is an 8-bit hinting mode - it snaps CJK strokes to a coarse grid and
#      reads as "printout of a fax". Plain AntiAlias keeps the real glyph outline.
#      ClearType is wrong here despite being sharper on a live screen: it encodes RGB subpixel
#      fringes into the pixels, so once the bitmap is scaled by DPI or opened in a viewer the
#      text picks up blue/orange halos. Bitmaps need grey-scale antialiasing.
#   3. Text-only bitmaps read as placeholder art. A brand block gives the eye an anchor.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

Add-Type -Namespace Win32 -Name Dpi -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
'@
[void][Win32.Dpi]::SetProcessDPIAware()

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$text = Get-Content (Join-Path $here 'branding-text.json') -Encoding UTF8 -Raw | ConvertFrom-Json

$Brand  = [System.Drawing.Color]::FromArgb(234, 88, 12)
$Ink    = [System.Drawing.Color]::FromArgb(27, 30, 36)
$Muted  = [System.Drawing.Color]::FromArgb(107, 114, 128)
$Border = [System.Drawing.Color]::FromArgb(228, 231, 236)
$White  = [System.Drawing.Color]::White

function New-Canvas([int]$width, [int]$height) {
    # Format24bppRgb is mandatory: a 32bpp BMP with alpha is rejected by makensis.
    return New-Object System.Drawing.Bitmap $width, $height, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
}

function Get-Graphics([System.Drawing.Bitmap]$bitmap) {
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode     = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode   = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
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

# Draws the orange brand block with a white monogram, centred inside the given box.
function Add-BrandBlock(
    [System.Drawing.Graphics]$g,
    [single]$x,
    [single]$y,
    [single]$size,
    [single]$fontSize
) {
    $radius = [Math]::Round($size * 0.26, 0)
    $path = New-RoundedPath $x $y $size $size $radius
    $g.FillPath((New-Brush $Brand), $path)
    $path.Dispose()

    $font = New-Font 'Segoe UI' $fontSize $true
    $format = New-Object System.Drawing.StringFormat
    $format.Alignment = [System.Drawing.StringAlignment]::Center
    $format.LineAlignment = [System.Drawing.StringAlignment]::Center
    $box = New-Object System.Drawing.RectangleF $x, $y, $size, $size
    # Nudge up by a pixel: the cap-height of "W" sits visually low in its em box.
    $box.Y = $y - 1
    $g.DrawString('W', $font, (New-Brush $White), $box, $format)
    $format.Dispose()
    $font.Dispose()
}

# ---- header.bmp: the strip along the top of every page (150x57) ----
# One line only. A subtitle here has to fit in 8px of physical height, and CJK glyphs at
# that size dissolve into grey mush no matter which font or hinting mode is used - it reads
# worse than leaving the space empty.
$header = New-Canvas 150 57
$g = Get-Graphics $header
$g.Clear($White)

Add-BrandBlock $g 10 12 34 20

$g.DrawString($text.headerTitle, (New-Font 'Microsoft YaHei UI' 13 $true), (New-Brush $Ink), 52, 18)

$g.Dispose()
$header.Save((Join-Path $here 'header.bmp'), [System.Drawing.Imaging.ImageFormat]::Bmp)
$header.Dispose()

# ---- sidebar.bmp: large image on the finish page (164x314) ----
# T-301 removed the welcome page, so this image only ever appears when the install is done.
# The block below is centred vertically: total artwork height is ~199px inside 314px.
$sidebar = New-Canvas 164 314
$g = Get-Graphics $sidebar
$g.Clear($White)

$g.FillRectangle((New-Brush $Brand), 0, 0, 164, 5)

Add-BrandBlock $g 24 57 44 26

$g.DrawString($text.sidebarTitle1, (New-Font 'Microsoft YaHei UI' 22 $true), (New-Brush $Ink), 24, 121)
$g.DrawString($text.sidebarTitle2, (New-Font 'Microsoft YaHei UI' 22 $true), (New-Brush $Brand), 24, 151)
$g.DrawString($text.sidebarSubtitle, (New-Font 'Microsoft YaHei UI' 11 $false), (New-Brush $Muted), 25, 196)

$g.FillRectangle((New-Brush $Border), 24, 229, 116, 1)
$g.DrawString($text.sidebarFooter, (New-Font 'Microsoft YaHei UI' 10 $false), (New-Brush $Muted), 25, 240)

$g.Dispose()
$sidebar.Save((Join-Path $here 'sidebar.bmp'), [System.Drawing.Imaging.ImageFormat]::Bmp)
$sidebar.Dispose()

Write-Host ("Generated: " + (Join-Path $here 'header.bmp') + " / sidebar.bmp")
